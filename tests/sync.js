'use strict';
// Testa o espelho na nuvem contra um "Supabase de mentira" (servidor HTTP local). Não usa internet nem dados reais.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { open } = require('../server/db');
const { makeSync } = require('../server/sync');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friogest-sync-'));
const { db } = open(dir);
let falhas = 0, total = 0;
const t = async (nome, fn) => { total++; try { await fn(); console.log('  ok   ' + nome); } catch (e) { falhas++; console.log('  FALHOU ' + nome + '\n       ' + e.message); } };
const espera = ms => new Promise(r => setTimeout(r, ms));

// ---- servidor falso
const nuvem = new Map();       // "tabela|id" -> dados
let derrubado = false, chamadas = 0;
const srv = http.createServer((req, res) => {
  chamadas++;
  if (derrubado) { req.socket.destroy(); return; }
  if (req.headers.apikey !== 'chave-teste') { res.writeHead(401).end('{}'); return; }
  let corpo = ''; req.on('data', c => corpo += c);
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'POST') for (const l of JSON.parse(corpo)) nuvem.set(l.tabela + '|' + l.id, l.dados);
    if (req.method === 'DELETE') {
      const tab = u.searchParams.get('tabela').replace('eq.', ''), ids = u.searchParams.get('id').replace(/^in\.\(|\)$/g, '').split(',');
      for (const id of ids) nuvem.delete(tab + '|' + id);
    }
    res.writeHead(201).end();
  });
});

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port;
  fs.writeFileSync(path.join(dir, 'nuvem.json'), JSON.stringify({ url, key: 'chave-teste' }));
  const sync = makeSync(db, { dataDir: dir });
  const fila = () => db.prepare('SELECT COUNT(*) FROM sync_outbox').pluck().get();
  const enviar = async () => { sync.agora(); await espera(600); };

  await t('desligado: nada entra na fila', () => {
    db.prepare("INSERT INTO clientes(nome) VALUES('Antes de ligar')").run();
    assert.strictEqual(fila(), 0);
  });

  await t('ligar envia tudo que já existia (e a senha nunca sobe)', async () => {
    sync.salvar({ ligado: true });
    await espera(900);
    assert.strictEqual(fila(), 0, 'fila deveria esvaziar');
    assert.ok([...nuvem.keys()].some(k => k.startsWith('clientes|')), 'cliente antigo deveria ter subido');
    const us = [...nuvem.entries()].filter(([k]) => k.startsWith('usuarios|'));
    assert.ok(us.length >= 1, 'usuários sobem');
    for (const [, d] of us) assert.ok(!('pass_hash' in d) && !('pass_salt' in d) && !('username' in d), 'senha/login não podem subir');
  });

  await t('novo cliente e alteração sobem; exclusão some da nuvem', async () => {
    const id = db.prepare("INSERT INTO clientes(nome) VALUES('Maria')").run().lastInsertRowid;
    await enviar();
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Maria');
    db.prepare("UPDATE clientes SET nome='Maria Silva' WHERE id=?").run(id);
    await enviar();
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Maria Silva');
    db.prepare('DELETE FROM clientes WHERE id=?').run(id);
    await enviar();
    assert.ok(!nuvem.has('clientes|' + id));
  });

  await t('sem internet: a loja segue gravando, a fila espera e nada se perde', async () => {
    derrubado = true;
    const id = db.prepare("INSERT INTO clientes(nome) VALUES('Offline')").run().lastInsertRowid;
    await enviar();
    assert.ok(fila() > 0, 'fila deveria guardar');
    assert.ok(/internet|conex/i.test(sync.status().ultimoErro || ''), 'status deveria avisar a falta de internet');
    assert.ok(!nuvem.has('clientes|' + id));
    derrubado = false;
    await enviar();
    assert.strictEqual(fila(), 0);
    assert.strictEqual(nuvem.get('clientes|' + id).nome, 'Offline');
    assert.strictEqual(sync.status().ultimoErro, null);
  });

  await t('chave errada: mensagem clara e a fila é mantida', async () => {
    fs.writeFileSync(path.join(dir, 'nuvem.json'), JSON.stringify({ url, key: 'errada' }));
    db.prepare("INSERT INTO clientes(nome) VALUES('Chave ruim')").run();
    await enviar();
    assert.ok(/chave/i.test(sync.status().ultimoErro || ''), sync.status().ultimoErro);
    assert.ok(fila() > 0);
    fs.writeFileSync(path.join(dir, 'nuvem.json'), JSON.stringify({ url, key: 'chave-teste' }));
    await enviar();
    assert.strictEqual(fila(), 0);
  });

  await t('assinatura da OS não sobe', async () => {
    const cid = db.prepare("INSERT INTO clientes(nome) VALUES('Cli OS')").run().lastInsertRowid;
    const oid = db.prepare("INSERT INTO os(numero,cliente_id,assinatura) VALUES(9001,?,'data:image/png;base64,AAAA')").run(cid).lastInsertRowid;
    await enviar();
    const d = nuvem.get('os|' + oid);
    assert.ok(d && d.numero === 9001 && !('assinatura' in d));
  });

  await t('desligar limpa a fila e para de anotar', async () => {
    sync.salvar({ ligado: false });
    db.prepare("INSERT INTO clientes(nome) VALUES('Depois de desligar')").run();
    assert.strictEqual(fila(), 0);
  });

  await t('URL que não é do Supabase é recusada', () => {
    assert.throws(() => sync.salvar({ url: 'https://exemplo.com', ligado: false }), /supabase/i);
  });

  sync.parar(); srv.close(); db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nSync: ${total - falhas}/${total} testes passaram`);
  process.exit(falhas ? 1 : 0);
})();
