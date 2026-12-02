'use strict';
// Testa o espelho na nuvem e o login pela nuvem contra um "Supabase de mentira" (servidor HTTP local).
// Não usa internet nem dados reais.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { createServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friogest-sync-'));
let falhas = 0, total = 0;
const t = async (nome, fn) => { total++; try { await fn(); console.log('  ok   ' + nome); } catch (e) { falhas++; console.log('  FALHOU ' + nome + '\n       ' + e.message); } };
const espera = ms => new Promise(r => setTimeout(r, ms));

// ---------- Supabase de mentira ----------
const CHAVE = 'chave-publica-teste';
const contas = { 'dono@loja.com': 'Senha-Boa-1', 'intruso@fora.com': 'Outra-Senha-2' };   // existem na nuvem
const donos = new Set(['dono@loja.com']);                                                  // só estes são donos
const tokens = new Map();      // access token -> email
const refreshes = new Map();   // refresh token -> email
const nuvem = new Map();       // "tabela|id" -> dados
let derrubado = false, expirarTudo = false, n = 0;
const srv = http.createServer((req, res) => {
  if (derrubado) { req.socket.destroy(); return; }
  let corpo = ''; req.on('data', c => corpo += c);
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const json = (st, obj) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.apikey !== CHAVE) return json(401, {});
    if (u.pathname === '/auth/v1/token') {
      const b = JSON.parse(corpo || '{}'), g = u.searchParams.get('grant_type');
      let email = null;
      if (g === 'password' && contas[b.email] === b.password) email = b.email;
      if (g === 'refresh_token' && refreshes.has(b.refresh_token)) { email = refreshes.get(b.refresh_token); refreshes.delete(b.refresh_token); }
      if (!email) return json(400, { error_description: 'Invalid login credentials' });
      const at = 'at' + (++n), rt = 'rt' + n; tokens.set(at, email); refreshes.set(rt, email);
      return json(200, { access_token: at, refresh_token: rt, expires_in: 3600, user: { email } });
    }
    const email = tokens.get(String(req.headers.authorization || '').replace('Bearer ', ''));
    if (!email || expirarTudo) return json(401, { message: 'JWT expired' });
    if (u.pathname === '/rest/v1/rpc/eh_dono') return json(200, donos.has(email));
    if (u.pathname === '/rest/v1/espelho') {
      if (!donos.has(email)) return json(403, {});
      if (req.method === 'POST') for (const l of JSON.parse(corpo)) nuvem.set(l.tabela + '|' + l.id, l.dados);
      if (req.method === 'DELETE') {
        const tab = u.searchParams.get('tabela').replace('eq.', ''), ids = u.searchParams.get('id').replace(/^in\.\(|\)$/g, '').split(',');
        for (const id of ids) nuvem.delete(tab + '|' + id);
      }
      return json(201, {});
    }
    json(404, {});
  });
});

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port;
  const publicDir = path.join(__dirname, '..', 'public');
  const server = createServer({ dataDir: path.join(dir, 'dados'), backupDir: path.join(dir, 'bk'), version: 'teste', publicDir,
    readNet: () => ({ lan: false, port: 0 }), writeNet: () => {}, nuvem: { url, key: CHAVE } });
  const { port } = await server.listen(40000 + Math.floor(Math.random() * 20000), '127.0.0.1');
  const db = server.db;
  const base = `http://127.0.0.1:${port}/api`;
  const post = async (p, body, cookie) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'friogest', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
    return { st: r.status, j: await r.json().catch(() => ({})), ck: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  const get = async (p, cookie) => { const r = await fetch(base + p, { headers: { Cookie: cookie } }); return { st: r.status, j: await r.json().catch(() => ({})) }; };
  const fila = () => db.prepare('SELECT COUNT(*) FROM sync_outbox').pluck().get();
  const esperaFila = async () => { for (let i = 0; i < 30 && (fila() > 0 || server.sync.status().enviando); i++) await espera(200); };
  const apagado = () => db.prepare("SELECT value FROM settings WHERE key='sync_on'").pluck().get();

  await t('nasce desligado e sem vínculo; nada entra na fila', () => {
    assert.strictEqual(server.sync.status().ligado, false);
    assert.strictEqual(server.sync.status().vinculado, false);
    db.prepare("INSERT INTO clientes(nome) VALUES('Antes de ligar')").run();
    assert.strictEqual(fila(), 0);
  });

  await t('e-mail que não é dono (mesmo existindo na nuvem) não entra', async () => {
    const r = await post('/login', { username: 'intruso@fora.com', password: 'Outra-Senha-2' });
    assert.strictEqual(r.st, 401);
    assert.strictEqual(db.prepare("SELECT COUNT(*) FROM users WHERE username='intruso@fora.com'").pluck().get(), 0);
  });

  await t('senha errada de e-mail de dono não entra', async () => {
    const r = await post('/login', { username: 'dono@loja.com', password: 'errada' });
    assert.strictEqual(r.st, 401);
  });

  let ck;
  await t('login com e-mail e senha da nuvem: cria o master local, liga e envia tudo', async () => {
    const r = await post('/login', { username: 'dono@loja.com', password: 'Senha-Boa-1' });
    assert.strictEqual(r.st, 200, JSON.stringify(r.j));
    assert.strictEqual(r.j.user.role, 'master');
    ck = r.ck;
    assert.strictEqual(server.sync.status().ligado, true);
    assert.strictEqual(server.sync.status().email, 'dono@loja.com');
    await esperaFila();
    assert.strictEqual(fila(), 0, 'fila deveria esvaziar');
    assert.ok([...nuvem.keys()].some(k => k.startsWith('clientes|')), 'cliente antigo deveria ter subido');
  });

  await t('o usuário inicial (master/master123) é desativado e a senha nunca vai para o arquivo nem para a nuvem', () => {
    assert.strictEqual(db.prepare("SELECT ativo FROM users WHERE username='master'").pluck().get(), 0);
    const arq = fs.readFileSync(path.join(dir, 'dados', 'nuvem.json'), 'utf8');
    assert.ok(!arq.includes('Senha-Boa-1'), 'a senha não pode ser guardada');
    for (const [k, d] of nuvem) if (k.startsWith('usuarios|')) assert.ok(!('pass_hash' in d) && !('username' in d), 'login/senha não sobem');
  });

  await t('depois disso o login local funciona sem internet', async () => {
    derrubado = true;
    const r = await post('/login', { username: 'dono@loja.com', password: 'Senha-Boa-1' });
    derrubado = false;
    assert.strictEqual(r.st, 200);
    ck = r.ck;
  });

  await t('novo cliente, alteração e exclusão chegam na nuvem', async () => {
    const id = db.prepare("INSERT INTO clientes(nome) VALUES('Maria')").run().lastInsertRowid;
    await esperaFila(); server.sync.agora(); await esperaFila();
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Maria');
    db.prepare("UPDATE clientes SET nome='Maria Silva' WHERE id=?").run(id);
    server.sync.agora(); await esperaFila();
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Maria Silva');
    db.prepare('DELETE FROM clientes WHERE id=?').run(id);
    server.sync.agora(); await esperaFila();
    assert.ok(!nuvem.has('clientes|' + id));
  });

  await t('sem internet: a loja segue gravando, a fila espera e nada se perde', async () => {
    derrubado = true;
    const id = db.prepare("INSERT INTO clientes(nome) VALUES('Offline')").run().lastInsertRowid;
    server.sync.agora(); await espera(700);
    assert.ok(fila() > 0, 'fila deveria guardar');
    assert.ok(/internet|conex/i.test(server.sync.status().ultimoErro || ''), 'status deveria avisar a falta de internet: ' + server.sync.status().ultimoErro);
    assert.ok(!nuvem.has('clientes|' + id));
    derrubado = false;
    server.sync.agora(); await esperaFila();
    assert.strictEqual(fila(), 0);
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Offline');
    assert.strictEqual(server.sync.status().ultimoErro, null);
  });

  await t('token vencido: renova sozinho com o refresh token e continua enviando', async () => {
    tokens.clear();                         // a nuvem "esqueceu" o access token
    const id = db.prepare("INSERT INTO clientes(nome) VALUES('Token novo')").run().lastInsertRowid;
    server.sync.agora(); await esperaFila();
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Token novo');
  });

  await t('sessão revogada: avisa para entrar de novo e a fila é mantida; entrar de novo religa', async () => {
    tokens.clear(); refreshes.clear();
    db.prepare("INSERT INTO clientes(nome) VALUES('Sessao morta')").run();
    server.sync.agora(); await espera(700);
    assert.ok(/sess[ãa]o/i.test(server.sync.status().ultimoErro || ''), server.sync.status().ultimoErro);
    assert.ok(fila() > 0);
    const r = await post('/login', { username: 'dono@loja.com', password: 'Senha-Boa-1' });   // senha local ok -> religa em segundo plano
    assert.strictEqual(r.st, 200);
    await espera(600); server.sync.agora(); await esperaFila();
    assert.strictEqual(fila(), 0, 'fila deveria esvaziar após religar');
    assert.strictEqual(server.sync.status().ultimoErro, null);
  });

  await t('assinatura da OS não sobe', async () => {
    const cid = db.prepare("INSERT INTO clientes(nome) VALUES('Cli OS')").run().lastInsertRowid;
    const oid = db.prepare("INSERT INTO os(numero,cliente_id,assinatura) VALUES(9001,?,'data:image/png;base64,AAAA')").run(cid).lastInsertRowid;
    server.sync.agora(); await esperaFila();
    const d = nuvem.get('os|' + oid);
    assert.ok(d && d.numero === 9001 && !('assinatura' in d));
  });

  await t('tela de configuração: status e desligar limpam a fila e param de anotar', async () => {
    const s = await get('/nuvem', ck);
    assert.strictEqual(s.j.vinculado, true);
    const off = await fetch(base + '/nuvem', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'friogest', Cookie: ck }, body: JSON.stringify({ ligado: false }) });
    assert.strictEqual(off.status, 200);
    db.prepare("INSERT INTO clientes(nome) VALUES('Depois de desligar')").run();
    assert.strictEqual(fila(), 0);
    assert.strictEqual(apagado(), '0');
  });

  server.close(); srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nSync: ${total - falhas}/${total} testes passaram`);
  process.exit(falhas ? 1 : 0);
})();
