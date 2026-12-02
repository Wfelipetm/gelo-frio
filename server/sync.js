'use strict';
/**
 * Espelho na nuvem (Supabase) — só a loja escreve, o dono consulta.
 *
 * O banco local (SQLite) continua sendo a fonte da verdade e funciona sem internet.
 * Gatilhos no banco anotam cada alteração na tabela `sync_outbox`; um laço em segundo plano
 * manda essas alterações para a tabela `espelho` do Supabase quando há internet e só então
 * as tira da fila. Se a conexão cair, a fila espera e nada se perde.
 *
 * SEM CHAVE SECRETA: a loja entra no Supabase com o e-mail e a senha do próprio dono/master
 * (digitados na tela de login do FrioGest). Só o "token de sessão" (refresh) fica guardado em
 * <dados>/nuvem.json — nunca a senha. A URL e a chave pública (publishable) são públicas por desenho:
 * quem manda é a regra do banco (RLS): só e-mails da tabela "donos" leem e escrevem.
 */
const fs = require('fs');
const path = require('path');

const URL_PADRAO = 'https://gplwkunfigjwtblszqiz.supabase.co';
const CHAVE_PUBLICA = 'sb_publishable_n7lDYaS3a7JtJTtU31DI2A_SZGR5xZ8';

// tabelas espelhadas. Senhas, sessões, auditoria, fotos e assinaturas NUNCA sobem.
const TABELAS = ['clientes', 'equipamentos', 'produtos', 'movimentacoes', 'entradas', 'cilindros', 'gas_usos', 'vendas', 'venda_itens',
  'orcamentos', 'orcamento_itens', 'os', 'os_itens', 'lancamentos', 'recorrencias', 'users'];
const NOME_NA_NUVEM = { users: 'usuarios' };
const SO_COLUNAS = { users: ['id', 'nome', 'role', 'ativo', 'comissao_pct'] };   // do usuário sobe só isto
const SEM_COLUNAS = { os: ['assinatura'] };                                       // imagem pesada fica de fora

const LOTE = 500;
const INTERVALO_MS = 30 * 1000;
const BATIMENTO_MS = 30 * 60 * 1000;   // mesmo sem mudanças, avisa a nuvem de tempos em tempos (evita a pausa do plano Free)
const MSG_SESSAO = 'A sessão da nuvem expirou. Saia e entre de novo no FrioGest com seu e-mail e senha para religar.';

/** Cria a fila e os gatilhos. Os gatilhos só anotam quando a nuvem está ligada (settings.sync_on = 1). */
function instalar(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, tabela TEXT NOT NULL, row_id INTEGER NOT NULL, op TEXT NOT NULL)`);
  const quando = `WHEN (SELECT value FROM settings WHERE key='sync_on')='1'`;
  for (const t of TABELAS) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS sync_${t}_i AFTER INSERT ON ${t} ${quando} BEGIN INSERT INTO sync_outbox(tabela,row_id,op) VALUES('${t}',NEW.id,'u'); END;
      CREATE TRIGGER IF NOT EXISTS sync_${t}_u AFTER UPDATE ON ${t} ${quando} BEGIN INSERT INTO sync_outbox(tabela,row_id,op) VALUES('${t}',NEW.id,'u'); END;
      CREATE TRIGGER IF NOT EXISTS sync_${t}_d AFTER DELETE ON ${t} ${quando} BEGIN INSERT INTO sync_outbox(tabela,row_id,op) VALUES('${t}',OLD.id,'d'); END;`);
  }
}

class SemInternet extends Error { constructor() { super('Sem conexão com a internet (vai tentar de novo sozinho).'); this.name = 'SemInternet'; } }
const ehRede = e => e.name === 'TimeoutError' || e.name === 'AbortError' || /fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|network/i.test(String(e.message) + String(e.cause?.code || ''));

function makeSync(db, opts) {
  const URL = String(opts.nuvem?.url || URL_PADRAO).replace(/\/+$/, '');
  const CHAVE = opts.nuvem?.key || CHAVE_PUBLICA;
  const arq = path.join(opts.dataDir, 'nuvem.json');
  const est = { enviando: false, ultimoOk: null, ultimoErro: null, ultimoBatimento: 0, timer: null, sessao: null };

  const lerCfg = () => { try { const c = JSON.parse(fs.readFileSync(arq, 'utf8')); return { refresh: String(c.refresh || ''), email: String(c.email || '') }; } catch { return { refresh: '', email: '' }; } };
  const gravarCfg = c => fs.writeFileSync(arq, JSON.stringify(c), { mode: 0o600 });
  const ligado = () => db.prepare("SELECT value FROM settings WHERE key='sync_on'").pluck().get() === '1';
  const setLigado = on => db.prepare("INSERT INTO settings(key,value) VALUES('sync_on',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(on ? '1' : '0');
  const pendentes = () => db.prepare('SELECT COUNT(*) FROM sync_outbox').pluck().get();

  // colunas que podem subir de cada tabela
  const colunas = {};
  const colsDe = t => colunas[t] || (colunas[t] = db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name)
    .filter(n => !(SEM_COLUNAS[t] || []).includes(n) && (!SO_COLUNAS[t] || SO_COLUNAS[t].includes(n))));

  // ---------- login no Supabase (e-mail + senha do dono) ----------
  async function postAuth(grant, corpo) {
    let r;
    try { r = await fetch(`${URL}/auth/v1/token?grant_type=${grant}`, { method: 'POST', headers: { apikey: CHAVE, 'Content-Type': 'application/json' }, body: JSON.stringify(corpo), signal: AbortSignal.timeout(15000) }); }
    catch (e) { if (ehRede(e)) throw new SemInternet(); throw e; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return null;                         // e-mail ou senha incorretos / token inválido
    return { token: j.access_token, refresh: j.refresh_token, exp: Date.now() + Math.max(60, (j.expires_in || 3600) - 60) * 1000, email: j.user?.email || corpo.email || '' };
  }
  const guardarSessao = (s, email) => { est.sessao = { token: s.token, exp: s.exp }; gravarCfg({ refresh: s.refresh, email: email || s.email }); };

  /** Access token válido (renova com o refresh token guardado). */
  async function tokenValido(forcar) {
    if (!forcar && est.sessao && Date.now() < est.sessao.exp) return est.sessao.token;
    const c = lerCfg();
    if (!c.refresh) throw new Error(MSG_SESSAO);
    const s = await postAuth('refresh_token', { refresh_token: c.refresh });
    if (!s) { est.sessao = null; gravarCfg({ refresh: '', email: c.email }); throw new Error(MSG_SESSAO); }
    guardarSessao(s, c.email);
    return s.token;
  }

  async function rest(metodo, caminho, corpo, extra, jaTentou) {
    const tk = await tokenValido(!!jaTentou);
    let r;
    try {
      r = await fetch(`${URL}/rest/v1/${caminho}`, {
        method: metodo,
        headers: { apikey: CHAVE, Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json', ...(extra || {}) },
        body: corpo === undefined ? undefined : JSON.stringify(corpo),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) { if (ehRede(e)) throw new SemInternet(); throw e; }
    if (r.status === 401 && !jaTentou) return rest(metodo, caminho, corpo, extra, true);
    if (!r.ok) {
      const txt = (await r.text()).slice(0, 200);
      if (r.status === 404 || /PGRST205|does not exist/.test(txt)) throw new Error('A tabela "espelho" não existe no Supabase (rode o SQL de preparação).');
      if (r.status === 401) throw new Error(MSG_SESSAO);
      if (r.status === 403) throw new Error('Este e-mail não tem permissão na nuvem (precisa estar na lista de donos).');
      throw new Error(`Supabase respondeu ${r.status}: ${txt}`);
    }
    return r;
  }

  const upsert = linhas => rest('POST', 'espelho?on_conflict=tabela,id', linhas, { Prefer: 'resolution=merge-duplicates,return=minimal' });

  /** Manda um lote da fila. Devolve quantas alterações foram enviadas (0 = fila vazia). */
  async function lote() {
    const fila = db.prepare('SELECT id,tabela,row_id,op FROM sync_outbox ORDER BY id LIMIT ?').all(LOTE);
    if (!fila.length) return 0;
    const ultimo = {};   // só a última operação de cada linha vale
    for (const f of fila) ultimo[`${f.tabela}|${f.row_id}`] = f;
    const agora = new Date().toISOString();
    const sobe = [], apaga = {};
    for (const f of Object.values(ultimo)) {
      const nome = NOME_NA_NUVEM[f.tabela] || f.tabela;
      const linha = f.op === 'u' ? db.prepare(`SELECT ${colsDe(f.tabela).join(',')} FROM ${f.tabela} WHERE id=?`).get(f.row_id) : null;
      if (linha) sobe.push({ tabela: nome, id: f.row_id, dados: linha, atualizado: agora });
      else (apaga[nome] = apaga[nome] || []).push(f.row_id);
    }
    if (sobe.length) await upsert(sobe);
    for (const [nome, ids] of Object.entries(apaga)) await rest('DELETE', `espelho?tabela=eq.${nome}&id=in.(${ids.join(',')})`);
    db.prepare('DELETE FROM sync_outbox WHERE id<=?').run(fila[fila.length - 1].id);
    return fila.length;
  }

  async function ciclo() {
    if (est.enviando || !ligado() || !lerCfg().refresh) return;
    est.enviando = true;
    try {
      for (let i = 0; i < 40; i++) if (!(await lote())) break;
      if (Date.now() - est.ultimoBatimento > BATIMENTO_MS) {
        await upsert([{ tabela: '_status', id: 1, dados: { loja_em: new Date().toISOString() }, atualizado: new Date().toISOString() }]);
        est.ultimoBatimento = Date.now();
      }
      est.ultimoOk = new Date().toISOString(); est.ultimoErro = null;
    } catch (e) {
      est.ultimoErro = e.message;
    } finally { est.enviando = false; }
  }

  /** Recoloca TODAS as linhas na fila (primeira subida ou "enviar tudo de novo"). */
  function enfileirarTudo() {
    db.transaction(() => {
      db.prepare('DELETE FROM sync_outbox').run();
      for (const t of TABELAS) db.prepare(`INSERT INTO sync_outbox(tabela,row_id,op) SELECT ?, id, 'u' FROM ${t}`).run(t);
    })();
  }

  function ligarAgora() { const jaEstava = ligado(); setLigado(true); if (!jaEstava) enfileirarTudo(); setTimeout(ciclo, 200).unref(); }

  return {
    iniciar() { if (!est.timer) { est.timer = setInterval(ciclo, INTERVALO_MS); est.timer.unref(); setTimeout(ciclo, 3000).unref(); } },
    parar() { clearInterval(est.timer); est.timer = null; },
    status() {
      const c = lerCfg();
      return { ligado: ligado(), vinculado: !!c.refresh, email: c.email, pendentes: pendentes(), enviando: est.enviando, ultimoOk: est.ultimoOk, ultimoErro: est.ultimoErro };
    },

    /**
     * Login pela nuvem: confere e-mail e senha no Supabase e confirma que o e-mail é de um dono.
     * Se valer: cria/atualiza o usuário master local (mesma senha), guarda a sessão e liga a cópia na nuvem.
     * Devolve { email } ou null (credenciais erradas / não é dono). Lança SemInternet se não deu para conferir.
     */
    async loginNuvem(email, senha) {
      email = String(email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !senha) return null;
      const s = await postAuth('password', { email, password: String(senha) });
      if (!s) return null;
      let dono;
      try {
        const r = await fetch(`${URL}/rest/v1/rpc/eh_dono`, { method: 'POST', headers: { apikey: CHAVE, Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000) });
        dono = r.ok && (await r.json()) === true;
      } catch (e) { if (ehRede(e)) throw new SemInternet(); throw e; }
      if (!dono) return null;
      const { hashPassword } = require('./db');
      const { salt, hash } = hashPassword(senha);
      const u = db.prepare('SELECT id FROM users WHERE username=? COLLATE NOCASE').get(email);
      if (u) db.prepare("UPDATE users SET pass_hash=?, pass_salt=?, ativo=1, role='master', must_change=0 WHERE id=?").run(hash, salt, u.id);
      else db.prepare("INSERT INTO users(username,nome,role,pass_hash,pass_salt,must_change) VALUES(?,?,'master',?,?,0)").run(email, email.split('@')[0], hash, salt);
      // o usuário inicial (master / master123) deixa de existir na prática quando entra o primeiro e-mail de dono
      db.prepare("UPDATE users SET ativo=0 WHERE id=1 AND username='master' AND must_change=1").run();
      guardarSessao(s, email);
      est.ultimoErro = null;
      ligarAgora();
      return { email };
    },

    /** Usuário e-mail que entrou pela senha local, mas a nuvem está sem sessão: tenta religar em segundo plano. */
    async religar(email, senha) {
      const c = lerCfg();
      if (c.refresh && c.email.toLowerCase() === String(email).toLowerCase() && !est.ultimoErro) return;
      try { await this.loginNuvem(email, senha); } catch { /* sem internet: tenta no próximo login */ }
    },

    desligar() { setLigado(false); db.prepare('DELETE FROM sync_outbox').run(); },
    ligar() { if (!lerCfg().refresh) throw new Error('Entre no FrioGest com o seu e-mail e senha da nuvem para ligar a cópia.'); ligarAgora(); },
    enviarTudo() { if (!ligado()) throw new Error('Ligue a cópia na nuvem primeiro.'); enfileirarTudo(); setTimeout(ciclo, 200).unref(); },
    agora() { setTimeout(ciclo, 100).unref(); },
  };
}

module.exports = { instalar, makeSync, TABELAS, SemInternet };
