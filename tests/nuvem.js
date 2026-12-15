'use strict';
// Prova que o FrioGest "modo nuvem" (navegador + sql.js) responde IGUAL ao servidor real com os mesmos dados.
// Sobe um servidor com dados de exemplo, copia as tabelas como o espelho faria, carrega docs/nuvem/*.js num
// "navegador de mentira" e compara as respostas GET das duas versões. Não usa internet.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { createServer } = require('../server');
const { seed } = require('../scripts/seed');
const { TABELAS } = require('../server/sync');

const raiz = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friogest-nuvem-'));
let falhas = 0, total = 0;
const t = async (nome, fn) => { total++; try { await fn(); console.log('  ok   ' + nome); } catch (e) { falhas++; console.log('  FALHOU ' + nome + '\n       ' + String(e.message).slice(0, 600)); } };

(async () => {
  const b = spawnSync(process.execPath, [path.join(raiz, 'scripts', 'build-nuvem.js')], { encoding: 'utf8' });
  assert.strictEqual(b.status, 0, 'build-nuvem falhou: ' + b.stderr);

  // ---------- servidor real com dados de exemplo ----------
  const srv = createServer({ dataDir: path.join(dir, 'dados'), backupDir: path.join(dir, 'bk'), version: 'teste', publicDir: path.join(raiz, 'public'), readNet: () => ({ lan: false, port: 0 }), writeNet: () => {} });
  const { port } = await srv.listen(40000 + Math.floor(Math.random() * 20000), '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const nativo = globalThis.fetch;
  // o master inicial exige trocar a senha; o seed cuida do resto depois
  let ck = '';
  const chamar = async (m, p, body) => { const r = await nativo(base + '/api' + p, { method: m, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'friogest', Cookie: ck }, body: body ? JSON.stringify(body) : undefined }); const s = r.headers.get('set-cookie'); if (s) ck = s.split(';')[0]; return { st: r.status, j: await r.json().catch(() => null) }; };
  let r = await chamar('POST', '/login', { username: 'master', password: 'master123' });
  assert.strictEqual(r.st, 200, 'login do master');
  r = await chamar('POST', '/me/senha', { atual: 'master123', nova: 'Master#teste1' });
  assert.strictEqual(r.st, 200, 'troca de senha');
  await seed({ base, user: 'master', pass: 'Master#teste1', quiet: true });
  ck = ''; r = await chamar('POST', '/login', { username: 'master', password: 'Master#teste1' });
  assert.strictEqual(r.st, 200, 'login depois do seed');

  // ---------- "Supabase" de mentira com as tabelas copiadas como o espelho faz ----------
  const NOME = { users: 'usuarios' }, SO = { users: ['id', 'nome', 'role', 'ativo', 'comissao_pct'] }, SEM = { os: ['assinatura'] };
  const espelho = [];
  for (const tb of TABELAS) {
    const cols = srv.db.prepare(`PRAGMA table_info(${tb})`).all().map(c => c.name).filter(n => !(SEM[tb] || []).includes(n) && (!SO[tb] || SO[tb].includes(n)));
    for (const linha of srv.db.prepare(`SELECT ${cols.join(',')} FROM ${tb}`).all()) espelho.push({ tabela: NOME[tb] || tb, id: linha.id, dados: linha, atualizado: new Date().toISOString() });
  }
  espelho.push({ tabela: '_status', id: 1, dados: { loja_em: new Date().toISOString() }, atualizado: new Date().toISOString() });
  let donoOk = true;
  const mock = async (input, init) => {
    const u = new URL(typeof input === 'string' ? input : input.url, 'http://local/');
    if (u.hostname !== 'gplwkunfigjwtblszqiz.supabase.co') return nativo(input, init);
    const json = (st, o) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname === '/auth/v1/token') {
      const c = JSON.parse(init.body);
      if (u.searchParams.get('grant_type') === 'password' && c.password !== 'senha-do-dono') return json(400, { error_code: 'invalid_credentials' });
      return json(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: { email: c.email || 'dono@loja.com' } });
    }
    if (u.pathname === '/rest/v1/rpc/eh_dono') return json(200, donoOk);
    if (u.pathname === '/rest/v1/espelho') {
      const tab = u.searchParams.get('tabela').replace('eq.', '');
      const [de, ate] = String(init.headers.Range).split('-').map(Number);
      return json(200, espelho.filter(e => e.tabela === tab).sort((a, b) => a.id - b.id).slice(de, ate + 1).map(e => ({ id: e.id, dados: e.dados, atualizado: e.atualizado })));
    }
    return json(404, {});
  };

  // ---------- "navegador" de mentira ----------
  const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
  globalThis.window = globalThis;
  globalThis.localStorage = mem(); globalThis.sessionStorage = mem();
  globalThis.location = { href: 'http://local/', reload() {} };
  const el = () => ({ style: {}, appendChild() {}, set onclick(f) {} });
  globalThis.document = { getElementById: () => null, createElement: el, head: { appendChild() {} }, body: { appendChild() {} }, visibilityState: 'visible' };
  globalThis.fetch = mock;
  const sqljs = require('sql.js');
  globalThis.initSqlJs = o => sqljs({ locateFile: f => path.join(raiz, 'node_modules', 'sql.js', 'dist', f) });
  const carregar = f => (0, eval)(fs.readFileSync(path.join(raiz, 'docs', 'nuvem', f), 'utf8'));
  carregar('servidor.js'); carregar('nuvem.js');
  const nuvem = async (m, p, body) => { const x = await globalThis.fetch('/api' + p, { method: m, body: body ? JSON.stringify(body) : undefined }); return { st: x.status, j: await x.json().catch(() => null) }; };

  await t('sem login: a interface recebe 401 (cai na tela de entrada)', async () => { assert.strictEqual((await nuvem('GET', '/me')).st, 401); });
  await t('senha errada é recusada', async () => { assert.strictEqual((await nuvem('POST', '/login', { username: 'dono@loja.com', password: 'x' })).st, 401); });
  await t('e-mail que não é dono é recusado', async () => { donoOk = false; const x = await nuvem('POST', '/login', { username: 'outro@fora.com', password: 'senha-do-dono' }); donoOk = true; assert.strictEqual(x.st, 403); });
  await t('login do dono carrega a cópia e entra', async () => {
    const x = await nuvem('POST', '/login', { username: 'dono@loja.com', password: 'senha-do-dono' });
    assert.strictEqual(x.st, 200, JSON.stringify(x.j));
    assert.strictEqual(x.j.user.role, 'master');
    assert.ok(!['usuarios', 'config', 'backup', 'auditoria'].some(p => x.j.user.perms.includes(p)), 'sem menus de administração');
  });
  await t('alterações são recusadas (somente leitura)', async () => {
    for (const [m, p] of [['POST', '/vendas'], ['PUT', '/produtos/1'], ['DELETE', '/clientes/1'], ['POST', '/lancamentos']]) assert.strictEqual((await nuvem(m, p, {})).st, 403, m + ' ' + p);
  });

  // ---------- mesmas respostas do servidor real ----------
  const norm = o => JSON.parse(JSON.stringify(o));
  const hoje = new Date().toISOString().slice(0, 10), ini = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  const caminhos = ['/painel', '/vendas', '/vendas/1', '/produtos', '/produtos?q=gas', '/clientes', '/clientes/1', '/orcamentos', '/orcamentos/1', '/os', '/os/1',
    '/lancamentos', '/cilindros', '/movimentacoes', '/manutencoes/vencendo', '/recorrencias', `/relatorios/vendedores?de=${ini}&ate=${hoje}`, `/relatorios/lucro?de=${ini}&ate=${hoje}`, '/relatorios/estoque', '/equipe'];
  for (const p of caminhos) {
    await t('igual ao servidor: GET ' + p, async () => {
      const a = await chamar('GET', p), c = await nuvem('GET', p);
      assert.strictEqual(c.st, a.st, `status ${c.st} (esperado ${a.st}): ${JSON.stringify(c.j).slice(0, 200)}`);
      assert.deepStrictEqual(norm(c.j), norm(a.j));
      if (['/vendas', '/produtos', '/clientes', '/os', '/lancamentos', '/orcamentos', '/cilindros'].includes(p)) assert.ok(Array.isArray(a.j) && a.j.length > 3, 'o teste precisa de dados de verdade (' + p + ')');
      if (p === '/painel') assert.ok(JSON.stringify(a.j).length > 200, 'painel vazio');
    });
  }

  srv.close(); fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nNuvem: ${total - falhas}/${total} testes passaram`);
  process.exit(falhas ? 1 : 0);
})().catch(e => { console.error('ERRO no teste:', e); process.exit(1); });
