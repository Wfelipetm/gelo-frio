'use strict';
/**
 * Espelho na nuvem (Supabase) — só a loja escreve, o dono consulta.
 *
 * O banco local (SQLite) continua sendo a fonte da verdade e funciona sem internet.
 * Gatilhos no banco anotam cada alteração na tabela `sync_outbox`; um laço em segundo plano
 * manda essas alterações para a tabela `espelho` do Supabase quando há internet e só então
 * as tira da fila. Se a conexão cair, a fila espera e nada se perde.
 *
 * A URL e a chave ficam em <dados>/nuvem.json (fora do banco, para não irem nos backups).
 */
const fs = require('fs');
const path = require('path');

// tabelas espelhadas. Senhas, sessões, auditoria, fotos e assinaturas NUNCA sobem.
const TABELAS = ['clientes', 'equipamentos', 'produtos', 'movimentacoes', 'entradas', 'cilindros', 'gas_usos', 'vendas', 'venda_itens',
  'orcamentos', 'orcamento_itens', 'os', 'os_itens', 'lancamentos', 'recorrencias', 'users'];
const NOME_NA_NUVEM = { users: 'usuarios' };
const SO_COLUNAS = { users: ['id', 'nome', 'role', 'ativo', 'comissao_pct'] };   // do usuário sobe só isto
const SEM_COLUNAS = { os: ['assinatura'] };                                       // imagem pesada fica de fora

const LOTE = 500;
const INTERVALO_MS = 30 * 1000;
const BATIMENTO_MS = 30 * 60 * 1000;   // mesmo sem mudanças, avisa a nuvem de tempos em tempos (evita a pausa do plano Free)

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

function makeSync(db, opts) {
  const arq = path.join(opts.dataDir, 'nuvem.json');
  const est = { enviando: false, ultimoOk: null, ultimoErro: null, ultimoBatimento: 0, timer: null };

  const lerCfg = () => { try { const c = JSON.parse(fs.readFileSync(arq, 'utf8')); return { url: String(c.url || '').replace(/\/+$/, ''), key: String(c.key || '') }; } catch { return { url: '', key: '' }; } };
  const gravarCfg = c => fs.writeFileSync(arq, JSON.stringify(c), { mode: 0o600 });
  const ligado = () => db.prepare("SELECT value FROM settings WHERE key='sync_on'").pluck().get() === '1';
  const setLigado = on => db.prepare("INSERT INTO settings(key,value) VALUES('sync_on',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(on ? '1' : '0');
  const pendentes = () => db.prepare('SELECT COUNT(*) FROM sync_outbox').pluck().get();

  // colunas que podem subir de cada tabela
  const colunas = {};
  const colsDe = t => colunas[t] || (colunas[t] = db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name)
    .filter(n => !(SEM_COLUNAS[t] || []).includes(n) && (!SO_COLUNAS[t] || SO_COLUNAS[t].includes(n))));

  async function rest(cfg, metodo, caminho, corpo, extra) {
    const r = await fetch(`${cfg.url}/rest/v1/${caminho}`, {
      method: metodo,
      headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', ...(extra || {}) },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) {
      const txt = (await r.text()).slice(0, 200);
      if (r.status === 404 || /PGRST205|does not exist/.test(txt)) throw new Error('A tabela "espelho" não existe no Supabase (rode o SQL de preparação).');
      if (r.status === 401 || r.status === 403) throw new Error('A chave do Supabase foi recusada. Confira a URL e a chave secreta.');
      throw new Error(`Supabase respondeu ${r.status}: ${txt}`);
    }
  }

  const upsert = (cfg, linhas) => rest(cfg, 'POST', 'espelho?on_conflict=tabela,id', linhas, { Prefer: 'resolution=merge-duplicates,return=minimal' });

  /** Manda um lote da fila. Devolve quantas alterações foram enviadas (0 = fila vazia). */
  async function lote(cfg) {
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
    if (sobe.length) await upsert(cfg, sobe);
    for (const [nome, ids] of Object.entries(apaga)) await rest(cfg, 'DELETE', `espelho?tabela=eq.${nome}&id=in.(${ids.join(',')})`);
    db.prepare('DELETE FROM sync_outbox WHERE id<=?').run(fila[fila.length - 1].id);
    return fila.length;
  }

  async function ciclo() {
    const cfg = lerCfg();
    if (est.enviando || !ligado() || !cfg.url || !cfg.key) return;
    est.enviando = true;
    try {
      for (let i = 0; i < 40; i++) if (!(await lote(cfg))) break;
      if (Date.now() - est.ultimoBatimento > BATIMENTO_MS) {
        await upsert(cfg, [{ tabela: '_status', id: 1, dados: { loja_em: new Date().toISOString() }, atualizado: new Date().toISOString() }]);
        est.ultimoBatimento = Date.now();
      }
      est.ultimoOk = new Date().toISOString(); est.ultimoErro = null;
    } catch (e) {
      est.ultimoErro = (e.name === 'TimeoutError' || /fetch failed|ENOTFOUND|ECONN|network/i.test(e.message)) ? 'Sem conexão com a internet (vai tentar de novo sozinho).' : e.message;
    } finally { est.enviando = false; }
  }

  /** Recoloca TODAS as linhas na fila (primeira subida ou "enviar tudo de novo"). */
  function enfileirarTudo() {
    db.transaction(() => {
      db.prepare('DELETE FROM sync_outbox').run();
      for (const t of TABELAS) db.prepare(`INSERT INTO sync_outbox(tabela,row_id,op) SELECT ?, id, 'u' FROM ${t}`).run(t);
    })();
  }

  return {
    iniciar() { if (!est.timer) { est.timer = setInterval(ciclo, INTERVALO_MS); est.timer.unref(); setTimeout(ciclo, 3000).unref(); } },
    parar() { clearInterval(est.timer); est.timer = null; },
    status() {
      const c = lerCfg();
      return { ligado: ligado(), url: c.url, tem_chave: !!c.key, pendentes: pendentes(), enviando: est.enviando, ultimoOk: est.ultimoOk, ultimoErro: est.ultimoErro };
    },
    /** body: { url?, key? (vazio = mantém a atual), ligado } */
    salvar(body) {
      const atual = lerCfg();
      const url = body.url !== undefined ? String(body.url).trim().replace(/\/+$/, '') : atual.url;
      if (body.url !== undefined && url && !/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) throw new Error('A URL deve ser do tipo https://xxxx.supabase.co');
      const key = body.key ? String(body.key).trim() : atual.key;
      gravarCfg({ url, key });
      const quer = !!body.ligado;
      if (quer && (!url || !key)) throw new Error('Informe a URL e a chave do Supabase antes de ligar.');
      const jaEstava = ligado();
      setLigado(quer);
      if (quer && !jaEstava) enfileirarTudo();
      if (!quer) db.prepare('DELETE FROM sync_outbox').run();
      if (quer) setTimeout(ciclo, 200).unref();
    },
    enviarTudo() { if (!ligado()) throw new Error('Ligue o espelho na nuvem primeiro.'); enfileirarTudo(); setTimeout(ciclo, 200).unref(); },
    agora() { setTimeout(ciclo, 100).unref(); },
  };
}

module.exports = { instalar, makeSync, TABELAS };
