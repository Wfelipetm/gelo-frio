'use strict';
/**
 * Modo NUVEM do FrioGest: a MESMA interface (public/), mas sem servidor.
 * Este arquivo faz o papel do servidor dentro do navegador:
 *   1. entra no Supabase com e-mail e senha do dono (só quem está na lista "donos" passa);
 *   2. baixa a cópia da loja (tabela "espelho") e monta um SQLite em memória (sql.js);
 *   3. responde às chamadas GET /api/... com as MESMAS rotas de leitura do servidor da loja;
 *   4. qualquer alteração (POST/PUT/DELETE) é recusada: aqui é só consulta.
 */
(() => {
  const SUPA = 'https://gplwkunfigjwtblszqiz.supabase.co';
  const CHAVE = 'sb_publishable_n7lDYaS3a7JtJTtU31DI2A_SZGR5xZ8';
  const MSG_LEITURA = 'Esta é a cópia de consulta da loja. Para lançar ou alterar, use o FrioGest no computador da loja.';
  const TABELAS = ['clientes', 'equipamentos', 'produtos', 'movimentacoes', 'entradas', 'cilindros', 'gas_usos', 'vendas', 'venda_itens',
    'orcamentos', 'orcamento_itens', 'os', 'os_itens', 'lancamentos', 'recorrencias', 'usuarios', '_status'];
  const NS = window.__nuvemServidor;
  const services = NS.load('services');
  const realFetch = window.fetch.bind(window);

  const guarda = {
    get: k => { try { return localStorage.getItem(k) || sessionStorage.getItem(k); } catch { return null; } },
    set: (k, v, perene) => { try { (perene ? localStorage : sessionStorage).setItem(k, v); } catch { /* sem armazenamento */ } },
    del: k => { try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch { /* ignora */ } },
  };

  // ---------- Supabase ----------
  let sessao = null;   // { token, exp, email }
  async function postAuth(grant, corpo) {
    let r;
    try { r = await realFetch(`${SUPA}/auth/v1/token?grant_type=${grant}`, { method: 'POST', headers: { apikey: CHAVE, 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) }); }
    catch { const e = new Error('Sem conexão com a internet.'); e.rede = true; throw e; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(/not.?confirmed/i.test(j.error_code || '') ? 'Este e-mail ainda não foi confirmado.' : 'E-mail ou senha incorretos.'); e.credencial = true; throw e; }
    guarda.set('fg_refresh', j.refresh_token, !!guarda.get('fg_perene'));
    sessao = { token: j.access_token, exp: Date.now() + Math.max(60, (j.expires_in || 3600) - 60) * 1000, email: j.user?.email || corpo.email };
    return sessao;
  }
  async function token() {
    if (sessao && Date.now() < sessao.exp) return sessao.token;
    const rf = guarda.get('fg_refresh');
    if (!rf) throw Object.assign(new Error('sessão'), { semSessao: true });
    try { await postAuth('refresh_token', { refresh_token: rf }); } catch (e) { if (e.credencial) { guarda.del('fg_refresh'); throw Object.assign(new Error('sessão'), { semSessao: true }); } throw e; }
    return sessao.token;
  }
  async function ehDono(tk) {
    const r = await realFetch(`${SUPA}/rest/v1/rpc/eh_dono`, { method: 'POST', headers: { apikey: CHAVE, Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' }, body: '{}' });
    return r.ok && (await r.json()) === true;
  }
  async function lerTabela(tabela) {
    const tk = await token(), out = [];
    for (let de = 0; ; de += 1000) {
      const r = await realFetch(`${SUPA}/rest/v1/espelho?tabela=eq.${tabela}&select=id,dados,atualizado&order=id.asc`, { headers: { apikey: CHAVE, Authorization: 'Bearer ' + tk, Range: `${de}-${de + 999}`, 'Range-Unit': 'items' } });
      if (!r.ok) throw new Error('Não consegui ler os dados da nuvem (' + r.status + ').');
      const lote = await r.json();
      for (const x of lote) out.push({ ...x.dados, __id: x.id, __atual: x.atualizado });
      if (lote.length < 1000) break;
    }
    return out;
  }

  // ---------- SQLite no navegador, com a mesma interface do better-sqlite3 usada pelo servidor ----------
  function adaptador(raw) {
    const v = x => (x === undefined ? null : typeof x === 'boolean' ? (x ? 1 : 0) : x);
    const params = a => {
      if (a.length === 1 && Array.isArray(a[0])) a = a[0];
      if (a.length === 1 && a[0] && typeof a[0] === 'object' && !Array.isArray(a[0])) {
        const o = {}; for (const [k, x] of Object.entries(a[0])) { o['@' + k] = v(x); o[':' + k] = v(x); o['$' + k] = v(x); } return o;
      }
      return a.map(v);
    };
    const prepare = sql => {
      let primeira = false;
      const st = {
        pluck() { primeira = true; return st; },
        get(...a) { const s = raw.prepare(sql); try { s.bind(params(a)); if (!s.step()) return undefined; const o = s.getAsObject(); return primeira ? o[Object.keys(o)[0]] : o; } finally { s.free(); } },
        all(...a) { const s = raw.prepare(sql), out = []; try { s.bind(params(a)); while (s.step()) { const o = s.getAsObject(); out.push(primeira ? o[Object.keys(o)[0]] : o); } return out; } finally { s.free(); } },
        run(...a) { const s = raw.prepare(sql); try { s.run(params(a)); } finally { s.free(); } return { changes: raw.getRowsModified(), lastInsertRowid: raw.exec('SELECT last_insert_rowid()')[0].values[0][0] }; },
      };
      return st;
    };
    return {
      prepare,
      exec: sql => { raw.exec(sql); },
      pragma: (s, o) => { const r = raw.exec('PRAGMA ' + s); const val = r[0]?.values; return o?.simple ? val?.[0]?.[0] : (val || []); },
      transaction: fn => (...a) => { raw.run('BEGIN'); try { const r = fn(...a); raw.run('COMMIT'); return r; } catch (e) { raw.run('ROLLBACK'); throw e; } },
      close: () => raw.close(),
    };
  }

  // ---------- roteador mínimo (o suficiente para as rotas de leitura do servidor) ----------
  function roteador(lista) {
    const r = {};
    for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
      r[m] = (caminho, ...handlers) => {
        if (typeof caminho !== 'string') return;
        const chaves = [];
        const re = new RegExp('^' + caminho.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:([A-Za-z0-9_]+)/g, (_, k) => { chaves.push(k); return '([^/]+)'; }) + '/?$');
        lista.push({ m: m.toUpperCase(), re, chaves, handlers });
      };
    }
    return r;
  }
  function executar(rota, req) {
    return new Promise(resolve => {
      const res = {
        statusCode: 200, headersSent: false,
        status(c) { this.statusCode = c; return this; }, setHeader() {}, set() {}, append() {}, type() { return this; },
        json(o) { this.headersSent = true; resolve({ status: this.statusCode, body: o }); },
        send(o) { this.headersSent = true; resolve({ status: this.statusCode, body: o }); },
        end() { this.headersSent = true; resolve({ status: this.statusCode, body: null }); },
      };
      let i = 0;
      const next = err => {
        if (err) return resolve({ status: err.status || 500, body: { erro: err.status ? err.message : 'Erro interno: ' + (err.message || err) } });
        const h = rota.handlers[i++];
        if (!h) return resolve({ status: 404, body: { erro: 'Recurso não encontrado' } });
        try { h(req, res, next); } catch (e) { next(e); }
      };
      next();
    });
  }

  // ---------- monta o banco a partir da cópia da nuvem ----------
  let SQLP = null, nucleo = null, lojaEm = null, montadoEm = 0, montando = null;
  const q = s => '"' + s + '"';

  async function montar() {
    const SQL = await (SQLP || (SQLP = window.initSqlJs({ locateFile: f => 'nuvem/' + f })));
    const dados = {};
    await Promise.all(TABELAS.map(async t => { dados[t] = await lerTabela(t); }));
    const raw = new SQL.Database();
    raw.exec('PRAGMA foreign_keys = OFF');
    raw.exec(NS.SCHEMA);
    // migrações do servidor que não estão no SCHEMA inicial (v2: folha de serviço da OS; v3: contas fixas)
    for (const c of ['atend_endereco', 'atend_bairro', 'atend_complemento', 'atend_referencia', 'atend_contato', 'atend_telefone', 'instrucoes']) { try { raw.exec(`ALTER TABLE os ADD COLUMN ${c} TEXT`); } catch { /* já existe */ } }
    try { raw.exec("ALTER TABLE os ADD COLUMN prioridade TEXT NOT NULL DEFAULT 'normal'"); } catch { /* já existe */ }
    raw.exec(`CREATE TABLE IF NOT EXISTS recorrencias(id INTEGER PRIMARY KEY, tipo TEXT NOT NULL DEFAULT 'pagar', descricao TEXT NOT NULL, valor REAL NOT NULL, dia INTEGER NOT NULL DEFAULT 5,
      pessoa TEXT, ativo INTEGER NOT NULL DEFAULT 1, ultimo_mes TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))`);

    for (const [nome, linhas] of Object.entries(dados)) {
      if (nome === '_status') { lojaEm = linhas[0]?.loja_em || linhas[0]?.__atual || null; continue; }
      if (!linhas.length) continue;
      const tabela = nome === 'usuarios' ? 'users' : nome;
      const base = linhas.map(l => { const { __id, __atual, ...resto } = l; return nome === 'usuarios' ? { ...resto, username: 'u' + resto.id, pass_hash: '', pass_salt: '' } : resto; });
      const cols = Object.keys(base[0]);
      const existentes = new Set((raw.exec(`PRAGMA table_info(${tabela})`)[0]?.values || []).map(x => x[1]));
      for (const c of cols) if (!existentes.has(c)) raw.exec(`ALTER TABLE ${tabela} ADD COLUMN ${q(c)}`);   // tabela ganhou coluna nova na loja
      const st = raw.prepare(`INSERT OR REPLACE INTO ${tabela}(${cols.map(q).join(',')}) VALUES(${cols.map(() => '?').join(',')})`);
      raw.run('BEGIN');
      for (const l of base) st.run(cols.map(c => (l[c] === undefined ? null : l[c])));
      raw.run('COMMIT'); st.free();
    }

    const db = adaptador(raw);
    const S = services.makeServices(db);
    const lista = [], r = roteador(lista);
    const need = () => (req, res, next) => next();   // quem chegou aqui já é dono: só leitura de qualquer forma
    const wrap = fn => (req, res, next) => { try { const out = fn(req, res); if (out !== undefined && !res.headersSent) res.json(out); } catch (e) { next(e); } };
    const ctx = { db, S, opts: { version: 'nuvem' }, state: { port: 0, host: '' }, wrap, bad: services.bad, need };
    for (const m of ['cadastros', 'estoque', 'os', 'vendas', 'financeiro']) NS.load('routes/' + m)(r, ctx);
    nucleo = { db, lista };
    montadoEm = Date.now();
    pintarFaixa();
  }
  function remontar() { return montando || (montando = montar().finally(() => { montando = null; })); }

  // ---------- usuário e respostas fixas ----------
  const perms = () => services.ROLE_PERMS.supervisor.filter(p => p !== 'backup');   // sem Usuários, Configurações e Auditoria
  const usuario = () => ({ id: 0, username: sessao.email, nome: String(sessao.email).split('@')[0], role: 'master', must_change: false, perms: perms() });
  const resp = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  async function garantir() {
    if (nucleo && sessao) return true;
    try { await token(); if (!(await ehDono(sessao.token))) { guarda.del('fg_refresh'); return false; } await remontar(); return true; }
    catch (e) { if (e.semSessao) return false; throw e; }
  }

  async function atender(metodo, url, corpo) {
    const caminho = url.pathname;
    if (caminho === '/api/info') return resp(200, { app: 'FrioGest', versao: 'consulta', demo: false, primeiro_acesso: false, nuvem: true });
    if (caminho === '/api/login' && metodo === 'POST') {
      const b = corpo || {};
      try {
        guarda.del('fg_perene'); if (b.lembrar) guarda.set('fg_perene', '1', true);
        await postAuth('password', { email: String(b.username || '').trim().toLowerCase(), password: String(b.password || '') });
        if (!(await ehDono(sessao.token))) { sessao = null; guarda.del('fg_refresh'); return resp(403, { erro: 'Este e-mail não tem permissão para ver os dados da loja.' }); }
        await remontar();
        return resp(200, { user: usuario() });
      } catch (e) { sessao = null; return resp(e.credencial ? 401 : 503, { erro: e.message }); }
    }
    if (caminho === '/api/logout') { sessao = null; nucleo = null; guarda.del('fg_refresh'); return resp(200, { ok: true }); }
    let ok;
    try { ok = await garantir(); } catch (e) { return resp(503, { erro: e.message }); }
    if (!ok) return resp(401, { erro: 'Faça login para continuar' });
    if (caminho === '/api/me') return resp(200, { user: usuario(), config: { loja_nome: 'FrioGest', loja_cnpj: '', loja_tel: '' } });
    if (caminho === '/api/config') return resp(200, { loja_nome: 'FrioGest' });
    if (caminho === '/api/equipe') return resp(200, nucleo.db.prepare('SELECT id,nome,role FROM users WHERE ativo=1 ORDER BY nome').all());
    if (metodo !== 'GET') return resp(403, { erro: MSG_LEITURA });
    const nome = caminho.slice(4);   // tira "/api"
    for (const rota of nucleo.lista) {
      if (rota.m !== 'GET') continue;
      const m = rota.re.exec(nome);
      if (!m) continue;
      const params = {}; rota.chaves.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      const query = {}; url.searchParams.forEach((val, k) => { query[k] = val; });
      const { status, body } = await executar(rota, { method: 'GET', path: nome, params, query, body: {}, user: { id: 0, username: sessao.email, role: 'master' }, ip: '', get: () => '' });
      return resp(status, body);
    }
    return resp(404, { erro: 'Esta tela só existe no computador da loja.' });
  }

  window.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (!url.pathname.startsWith('/api/')) return realFetch(input, init);
    let corpo = null; try { corpo = init?.body ? JSON.parse(init.body) : null; } catch { /* sem corpo */ }
    return atender((init?.method || 'GET').toUpperCase(), url, corpo);
  };

  // ---------- faixa "cópia da loja" ----------
  function pintarFaixa() {
    return;   // a faixa "cópia de consulta" foi retirada a pedido (a tela só mostra os dados)
    let f = document.getElementById('nuvem-faixa');
    if (!f) { f = document.createElement('div'); f.id = 'nuvem-faixa'; f.onclick = () => location.reload(); document.body.appendChild(f); }
    const min = lojaEm ? Math.round((Date.now() - new Date(lojaEm)) / 60000) : null;
    const quando = min == null ? 'sem envio da loja ainda' : min < 1 ? 'agora' : min < 60 ? `há ${min} min` : min < 1440 ? `há ${Math.round(min / 60)} h` : `há ${Math.round(min / 1440)} dia(s)`;
    f.className = min != null && min > 180 ? 'velho' : '';
    f.textContent = `Cópia de consulta da loja · enviada ${quando} · somente leitura · clique para atualizar`;
  }
  const css = document.createElement('style');
  css.textContent = '#nuvem-faixa{position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:9999;background:#0f2744;color:#e7eef8;border:1px solid #ffffff33;border-radius:999px;padding:6px 14px;font:12px/1.4 Inter,system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px #0004;max-width:92vw;text-align:center}#nuvem-faixa.velho{background:#8a4b00}.splash{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;font-family:Inter,system-ui,sans-serif;color:#55667E;background:#f4f6fa}.splash b{font-size:22px;color:#0a2540;letter-spacing:-.5px;margin-top:14px}.splash span{font-size:14px}.splash-logo{position:relative;width:132px;height:132px;display:grid;place-items:center}.splash-logo svg{border-radius:22px;box-shadow:0 8px 24px #0b5cab55}.splash-anel{position:absolute;inset:0;border-radius:50%;border:4px solid #d5e3f7;border-top-color:#1a5fd0;animation:splash-gira 1s linear infinite}@keyframes splash-gira{to{transform:rotate(360deg)}}';
  document.head.appendChild(css);
  // somente leitura: nenhum botão de criar/alterar aparece (Nova venda, Novo orçamento, Nova OS, Novo produto, Novo cilindro, Novo cliente, Novo lançamento…)
  const ro = document.createElement('style');
  ro.textContent = '#actions,#neq{display:none!important}';
  document.head.appendChild(ro);
  setInterval(() => { if (nucleo && document.visibilityState === 'visible') { if (Date.now() - montadoEm > 5 * 60 * 1000) remontar().catch(() => {}); pintarFaixa(); } }, 60 * 1000);
  try { if (typeof navigator !== 'undefined' && navigator.serviceWorker && (location.protocol === 'https:' || location.hostname === '127.0.0.1')) navigator.serviceWorker.register('sw.js').catch(() => {}); } catch { /* sem service worker */ }
  const aviso = document.getElementById('root');
  if (aviso) aviso.innerHTML = '<div class="splash"><div class="splash-logo"><i class="splash-anel"></i><svg viewBox="0 0 96 96" width="84" height="84"><rect width="96" height="96" rx="22" fill="#0b5cab"/><g transform="translate(18 18) scale(2.5)" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m10 20-1.25-2.5L6 18"/><path d="M10 4 8.75 6.5 6 6"/><path d="m14 20 1.25-2.5L18 18"/><path d="m14 4 1.25 2.5L18 6"/><path d="m17 21-3-6h-4"/><path d="m17 3-3 6 1.5 3"/><path d="M2 12h6.5L10 9"/><path d="m20 10-1.5 2 1.5 2"/><path d="M22 12h-6.5L14 15"/><path d="m4 10 1.5 2L4 14"/><path d="m7 21 3-6-1.5-3"/><path d="m7 3 3 6h4"/></g></svg></div><b>FrioGest</b><span>Carregando os dados da loja…</span></div>';
})();
