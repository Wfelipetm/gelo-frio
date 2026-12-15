(function(){
'use strict';
var FALSOS = { 'fast-xml-parser': { XMLParser: function XMLParser(){ this.parse = function(){ throw new Error("Importar XML só no computador da loja"); }; } } };
var defs = {
"services": function(module, exports, require){
'use strict';
// Regras de negócio compartilhadas: estoque, gás, financeiro, numeração.

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status = 400) => new HttpError(status, msg);

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const r3 = n => Math.round((Number(n) || 0) * 1000) / 1000;
const pad = d => String(d).padStart(2, '0');
const fmtDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => fmtDate(new Date());
function addDays(dateStr, n) {
  const d = dateStr ? new Date(dateStr + 'T12:00:00') : new Date();
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}
const brl = n => (Number(n) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const IMEDIATAS = ['dinheiro', 'pix', 'debito', 'credito'];
const FORMAS = [...IMEDIATAS, 'boleto', 'fiado'];

const PERMS = ['venda.criar', 'venda.cancelar', 'orc.gerir', 'cliente.ver', 'cliente.gerir', 'estoque.ver', 'estoque.gerir', 'custo.ver',
  'gas.ver', 'gas.gerir', 'os.ver', 'os.gerir', 'os.propria', 'os.valores', 'fin.ver', 'fin.gerir', 'rel.ver', 'backup', 'usuarios', 'config', 'auditoria'];
const ROLE_PERMS = {
  master: PERMS,
  supervisor: PERMS.filter(p => !['usuarios', 'config', 'auditoria'].includes(p)),
  vendedor: ['venda.criar', 'orc.gerir', 'cliente.ver', 'cliente.gerir', 'estoque.ver', 'gas.ver', 'os.ver', 'os.valores'],
  tecnico: ['estoque.ver', 'gas.ver', 'os.ver', 'os.propria'], // consulta peça e gás; não vê a lista de clientes nem valores (só a própria OS, que traz o endereço)
};
const can = (role, perm) => (ROLE_PERMS[role] || []).includes(perm);

function makeServices(db) {
  const S = {};
  S.nextSeq = name => {
    db.prepare('INSERT INTO seq(name,value) VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=value+1').run(name);
    return db.prepare('SELECT value FROM seq WHERE name=?').pluck().get(name);
  };
  S.numeroCilindro = () => {
    let n;
    do { n = 'C-' + String(S.nextSeq('cilindro')).padStart(4, '0'); } while (db.prepare('SELECT 1 FROM cilindros WHERE numero=?').get(n));
    return n;
  };
  S.setting = k => db.prepare('SELECT value FROM settings WHERE key=?').pluck().get(k);
  S.log = (user, acao, detalhe) =>
    db.prepare('INSERT INTO audit(user_id,username,acao,detalhe) VALUES(?,?,?,?)').run(user?.id ?? null, user?.username ?? null, acao, detalhe ?? null);

  S.produto = id => db.prepare('SELECT * FROM produtos WHERE id=?').get(id);

  S.syncGasStock = tipo => {
    db.prepare(`UPDATE produtos SET estoque=(SELECT COALESCE(SUM(saldo_kg),0) FROM cilindros WHERE gas_tipo=? AND ativo=1) WHERE gas_tipo=?`).run(tipo, tipo);
  };

  // Movimentação de estoque (qtd com sinal: + entra, - sai)
  S.moveStock = ({ produto_id, qtd, tipo, custo = null, origem = null, origem_id = null, obs = null, user_id = null, allowNegative = false }) => {
    const p = S.produto(produto_id);
    if (!p) throw bad('Produto não encontrado');
    if (p.tipo === 'servico') return;
    if (p.gas_tipo) throw bad(`"${p.descricao}" é gás: o estoque é controlado por cilindro`);
    const novo = r3(p.estoque + qtd);
    if (novo < 0 && !allowNegative && S.setting('estoque_negativo') !== '1')
      throw bad(`Estoque insuficiente de "${p.descricao}" (disponível: ${p.estoque} ${p.unidade})`);
    db.prepare('UPDATE produtos SET estoque=? WHERE id=?').run(novo, produto_id);
    db.prepare(`INSERT INTO movimentacoes(produto_id,tipo,qtd,custo,saldo_apos,origem,origem_id,obs,user_id) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(produto_id, tipo, r3(qtd), custo, novo, origem, origem_id, obs, user_id);
  };

  S.autoCilindro = (gas_tipo, kg) => {
    const c = db.prepare(`SELECT * FROM cilindros WHERE ativo=1 AND gas_tipo=? AND saldo_kg>=? ORDER BY (local='Loja') DESC, saldo_kg ASC LIMIT 1`).get(gas_tipo, kg);
    if (!c) throw bad(`Nenhum cilindro de ${gas_tipo} com ${kg} kg disponíveis`);
    return c.id;
  };

  // Plano de consumo: um cilindro que tenha tudo (prioriza o da loja, depois o menor suficiente);
  // se nenhum tiver, completa com vários (loja primeiro, esvaziando os menores). Devolve [{ id, kg }]
  S.cilindrosParaGas = (gas_tipo, kg) => {
    const unico = db.prepare(`SELECT id FROM cilindros WHERE ativo=1 AND gas_tipo=? AND saldo_kg>=? ORDER BY (local='Loja') DESC, saldo_kg ASC LIMIT 1`).get(gas_tipo, kg);
    if (unico) return [{ id: unico.id, kg }];
    const todos = db.prepare(`SELECT id, saldo_kg FROM cilindros WHERE ativo=1 AND gas_tipo=? AND saldo_kg>0 ORDER BY (local='Loja') DESC, saldo_kg ASC`).all(gas_tipo);
    const total = r3(todos.reduce((a, c) => a + c.saldo_kg, 0));
    if (total < kg) throw bad(`Gás ${gas_tipo} insuficiente: pedido ${kg} kg e só há ${total} kg nos cilindros`);
    const plano = []; let resta = kg;
    for (const c of todos) { if (resta <= 0) break; const k = r3(Math.min(c.saldo_kg, resta)); plano.push({ id: c.id, kg: k }); resta = r3(resta - k); }
    return plano;
  };

  // Devolução de gás: devolve o kg aos cilindros de onde saiu (o último usado primeiro), sem passar do que saiu de cada um
  S.devolverGas = ({ gas_tipo, qtd, origem, origem_id, user_id = null, obs = 'Devolução', tipoMov = 'estorno' }) => {
    const usos = db.prepare(`SELECT g.cilindro_id, ROUND(SUM(g.kg),3) liq FROM gas_usos g JOIN cilindros c ON c.id=g.cilindro_id
      WHERE g.origem=? AND g.origem_id=? AND c.gas_tipo=? AND c.ativo=1 GROUP BY g.cilindro_id HAVING liq>0 ORDER BY MAX(g.id) DESC`).all(origem, origem_id, gas_tipo);
    let resta = r3(qtd);
    for (const u of usos) { if (resta <= 0) break; const k = r3(Math.min(u.liq, resta)); S.useGas({ cilindro_id: u.cilindro_id, kg: -k, origem, origem_id, user_id, tipoMov, obs }); resta = r3(resta - k); }
    if (resta > 0) { // não achou o rastro (venda antiga): devolve ao primeiro cilindro ativo desse gás
      const cil = db.prepare('SELECT id FROM cilindros WHERE gas_tipo=? AND ativo=1 ORDER BY id LIMIT 1').pluck().get(gas_tipo);
      if (cil) S.useGas({ cilindro_id: cil, kg: -resta, origem, origem_id, user_id, tipoMov, obs });
    }
  };

  // Consumo de gás de um cilindro (kg > 0 consome, kg < 0 devolve)
  S.useGas = ({ cilindro_id, kg, origem, origem_id, equipamento_id = null, user_id = null, tipoMov = 'saida', obs = null }) => {
    const c = db.prepare('SELECT * FROM cilindros WHERE id=?').get(cilindro_id);
    if (!c || !c.ativo) throw bad('Cilindro não encontrado');
    const novo = r3(c.saldo_kg - kg);
    if (novo < 0) throw bad(`Cilindro ${c.numero} só tem ${c.saldo_kg} kg`);
    db.prepare('UPDATE cilindros SET saldo_kg=? WHERE id=?').run(novo, cilindro_id);
    db.prepare('INSERT INTO gas_usos(cilindro_id,kg,origem,origem_id,equipamento_id,user_id) VALUES(?,?,?,?,?,?)')
      .run(cilindro_id, r3(kg), origem, origem_id, equipamento_id, user_id);
    S.syncGasStock(c.gas_tipo);
    const p = db.prepare('SELECT id,estoque,custo FROM produtos WHERE gas_tipo=? ORDER BY id LIMIT 1').get(c.gas_tipo);
    if (p) db.prepare(`INSERT INTO movimentacoes(produto_id,tipo,qtd,custo,saldo_apos,origem,origem_id,obs,user_id) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(p.id, tipoMov, -r3(kg), p.custo, p.estoque, origem, origem_id, obs || `Cilindro ${c.numero}`, user_id);
  };

  S.addLancamento = ({ tipo, descricao, valor, vencimento = null, pago = 0, forma = null, origem = null, origem_id = null, cliente_id = null, pessoa = null, user_id = null }) => {
    valor = r2(valor);
    if (!(valor > 0)) throw bad('Valor inválido');
    return db.prepare(`INSERT INTO lancamentos(tipo,descricao,valor,vencimento,pago,pago_em,forma,origem,origem_id,cliente_id,pessoa,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(tipo, descricao, valor, vencimento || today(), pago ? 1 : 0, pago ? today() : null, forma, origem, origem_id, cliente_id, pessoa, user_id).lastInsertRowid;
  };

  // Recebimento de venda / OS: à vista entra pago, boleto/fiado fica a receber
  S.receberVenda = ({ descricao, valor, forma, vencimento, origem, origem_id, cliente_id, user_id }) => {
    if (!FORMAS.includes(forma)) throw bad('Forma de pagamento inválida');
    const imediato = IMEDIATAS.includes(forma);
    return S.addLancamento({ tipo: 'receber', descricao, valor, vencimento: imediato ? today() : (vencimento || addDays(today(), 30)),
      pago: imediato, forma, origem, origem_id, cliente_id, user_id });
  };

  // Itens de venda/orçamento/OS -> linhas normalizadas
  S.normItens = (itens, { exigeProduto = false } = {}) => {
    if (!Array.isArray(itens) || !itens.length) throw bad('Adicione pelo menos um item');
    return itens.map(it => {
      const qtd = r3(it.qtd);
      if (!(qtd > 0)) throw bad('Quantidade inválida');
      let p = null;
      if (it.produto_id) { p = S.produto(it.produto_id); if (!p || !p.ativo) throw bad('Produto não encontrado ou inativo'); }
      else if (exigeProduto) throw bad('Item sem produto');
      const descricao = String(it.descricao || p?.descricao || '').trim();
      if (!descricao) throw bad('Item sem descrição');
      const unitario = r2(it.unitario ?? p?.preco ?? 0);
      if (unitario < 0) throw bad('Preço inválido');
      return {
        tipo: it.tipo || (p ? (p.tipo === 'servico' ? 'servico' : 'peca') : 'servico'),
        produto_id: p?.id ?? null, produto: p, descricao, unidade: it.unidade || p?.unidade || 'un',
        qtd, unitario, custo: r2(p ? p.custo : (it.custo || 0)), total: r2(qtd * unitario), cilindro_id: it.cilindro_id || null,
      };
    });
  };

  // Baixa de estoque de uma lista de linhas (venda ou OS concluída)
  S.baixarItens = (rows, { origem, origem_id, user_id, equipamento_id = null }) => {
    for (const it of rows) {
      const p = it.produto;
      if (!p || p.tipo !== 'peca') continue;
      if (p.gas_tipo) {
        if (it.cilindro_id) { // cilindro escolhido à mão: usa só ele
          const c = db.prepare('SELECT gas_tipo FROM cilindros WHERE id=?').get(it.cilindro_id);
          if (!c || c.gas_tipo !== p.gas_tipo) throw bad(`Cilindro incompatível com ${p.descricao}`);
          S.useGas({ cilindro_id: it.cilindro_id, kg: it.qtd, origem, origem_id, equipamento_id, user_id });
        } else {
          const plano = S.cilindrosParaGas(p.gas_tipo, it.qtd);
          for (const x of plano) S.useGas({ cilindro_id: x.id, kg: x.kg, origem, origem_id, equipamento_id, user_id });
          it.cilindro_id = plano[0].id; // guarda o primeiro usado (os demais ficam no histórico de usos)
        }
      } else {
        S.moveStock({ produto_id: p.id, qtd: -it.qtd, tipo: 'saida', custo: p.custo, origem, origem_id, user_id });
      }
    }
  };

  S.criarVenda = (user, b) => db.transaction(() => {
    const rows = S.normItens(b.itens);
    const subtotal = r2(rows.reduce((s, r) => s + r.total, 0));
    let desconto = Number(b.desconto_valor) > 0 ? r2(b.desconto_valor) : r2(subtotal * (Number(b.desconto_pct) || 0) / 100);
    if (desconto > subtotal) desconto = subtotal;
    const total = r2(subtotal - desconto);
    const forma = b.forma_pgto || 'dinheiro';
    if (!FORMAS.includes(forma)) throw bad('Forma de pagamento inválida');
    if ((forma === 'fiado' || forma === 'boleto') && !b.cliente_id) throw bad('Venda a prazo precisa de cliente');
    const numero = S.nextSeq('venda');
    const id = db.prepare(`INSERT INTO vendas(numero,cliente_id,vendedor_id,subtotal,desconto,total,forma_pgto,obs,orcamento_id) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(numero, b.cliente_id || null, user.id, subtotal, desconto, total, forma, b.obs || null, b.orcamento_id || null).lastInsertRowid;
    S.baixarItens(rows, { origem: 'venda', origem_id: id, user_id: user.id });
    const ins = db.prepare(`INSERT INTO venda_itens(venda_id,produto_id,descricao,unidade,qtd,unitario,custo,total,cilindro_id) VALUES(?,?,?,?,?,?,?,?,?)`);
    rows.forEach(r => ins.run(id, r.produto_id, r.descricao, r.unidade, r.qtd, r.unitario, r.custo, r.total, r.cilindro_id));
    if (total > 0) S.receberVenda({ descricao: `Venda nº ${numero}`, valor: total, forma, vencimento: b.vencimento, origem: 'venda', origem_id: id, cliente_id: b.cliente_id || null, user_id: user.id });
    S.log(user, 'venda.criar', `Venda ${numero} - ${brl(total)} (${forma})`);
    return { id, numero, total };
  })();

  return S;
}

module.exports = { HttpError, bad, r2, r3, today, addDays, brl, FORMAS, IMEDIATAS, PERMS, ROLE_PERMS, can, makeServices };

},
"routes/cadastros": function(module, exports, require){
'use strict';
const { can, r2 } = require('../services');

module.exports = (r, ctx) => {
  const { db, need, wrap, bad, S } = ctx;
  const like = q => `%${String(q || '').trim()}%`;
  const str = v => (v == null ? null : String(v).trim() || null);

  // ---------- clientes ----------
  r.get('/clientes', need('cliente.ver'), wrap(req => {
    const q = like(req.query.q);
    return db.prepare(`SELECT * FROM clientes WHERE (ativo=1 OR ?) AND (nome LIKE ? OR doc LIKE ? OR telefone LIKE ?) ORDER BY nome LIMIT 300`)
      .all(req.query.todos ? 1 : 0, q, q, q);
  }));
  r.post('/clientes', need('cliente.gerir'), wrap(req => {
    const b = req.body;
    if (!str(b.nome)) throw bad('Informe o nome do cliente');
    const id = db.prepare('INSERT INTO clientes(nome,doc,telefone,email,endereco,obs) VALUES(?,?,?,?,?,?)')
      .run(str(b.nome), str(b.doc), str(b.telefone), str(b.email), str(b.endereco), str(b.obs)).lastInsertRowid;
    return { id };
  }));
  r.put('/clientes/:id', need('cliente.gerir'), wrap(req => {
    const b = req.body;
    if (!str(b.nome)) throw bad('Informe o nome do cliente');
    db.prepare('UPDATE clientes SET nome=?,doc=?,telefone=?,email=?,endereco=?,obs=?,ativo=? WHERE id=?')
      .run(str(b.nome), str(b.doc), str(b.telefone), str(b.email), str(b.endereco), str(b.obs), b.ativo === false || b.ativo === 0 ? 0 : 1, +req.params.id);
    return { ok: true };
  }));
  r.get('/clientes/:id', need('cliente.ver'), wrap(req => {
    const id = +req.params.id;
    const c = db.prepare('SELECT * FROM clientes WHERE id=?').get(id);
    if (!c) throw bad('Cliente não encontrado', 404);
    return {
      ...c,
      equipamentos: db.prepare('SELECT * FROM equipamentos WHERE cliente_id=? AND ativo=1 ORDER BY id DESC').all(id),
      vendas: db.prepare(`SELECT id,numero,total,status,forma_pgto,created_at FROM vendas WHERE cliente_id=? ORDER BY id DESC LIMIT 20`).all(id),
      orcamentos: db.prepare(`SELECT id,numero,total,status,created_at FROM orcamentos WHERE cliente_id=? ORDER BY id DESC LIMIT 20`).all(id),
      os: db.prepare(`SELECT id,numero,tipo,status,total,created_at FROM os WHERE cliente_id=? ORDER BY id DESC LIMIT 20`).all(id),
    };
  }));

  // ---------- equipamentos ----------
  r.post('/equipamentos', need('cliente.gerir'), wrap(req => {
    const b = req.body;
    if (!db.prepare('SELECT 1 FROM clientes WHERE id=?').get(b.cliente_id)) throw bad('Cliente não encontrado');
    const id = db.prepare('INSERT INTO equipamentos(cliente_id,marca,modelo,btus,serie,local_instalacao,garantia_ate,obs) VALUES(?,?,?,?,?,?,?,?)')
      .run(b.cliente_id, str(b.marca), str(b.modelo), parseInt(b.btus, 10) || null, str(b.serie), str(b.local_instalacao), str(b.garantia_ate), str(b.obs)).lastInsertRowid;
    return { id };
  }));
  r.put('/equipamentos/:id', need('cliente.gerir'), wrap(req => {
    const b = req.body;
    db.prepare('UPDATE equipamentos SET marca=?,modelo=?,btus=?,serie=?,local_instalacao=?,garantia_ate=?,obs=?,ativo=? WHERE id=?')
      .run(str(b.marca), str(b.modelo), parseInt(b.btus, 10) || null, str(b.serie), str(b.local_instalacao), str(b.garantia_ate), str(b.obs), b.ativo === false ? 0 : 1, +req.params.id);
    return { ok: true };
  }));

  // ---------- produtos ----------
  const outP = (req, p) => { if (can(req.user.role, 'custo.ver')) return p; const { custo, ...rest } = p; return rest; };
  r.get('/produtos', need('estoque.ver'), wrap(req => {
    const q = like(req.query.q);
    const where = [`(ativo=1 OR @todos)`, `(descricao LIKE @q OR codigo LIKE @q OR cod_fabricante LIKE @q OR ean LIKE @q)`];
    if (req.query.tipo) where.push('tipo=@tipo');
    if (req.query.baixo) where.push(`tipo='peca' AND minimo>0 AND estoque<=minimo`);
    const rows = db.prepare(`SELECT * FROM produtos WHERE ${where.join(' AND ')} ORDER BY descricao LIMIT @limit`)
      .all({ q, todos: req.query.todos ? 1 : 0, tipo: req.query.tipo || null, limit: Math.min(+req.query.limit || 300, 2000) });
    return rows.map(p => outP(req, p));
  }));
  r.get('/produtos/:id', need('estoque.ver'), wrap(req => {
    const p = S.produto(+req.params.id);
    if (!p) throw bad('Produto não encontrado', 404);
    return outP(req, p);
  }));

  const prodFields = b => {
    if (!str(b.descricao)) throw bad('Informe a descrição do produto');
    const tipo = b.tipo === 'servico' ? 'servico' : 'peca';
    const gas = tipo === 'peca' ? str(b.gas_tipo) : null;
    return {
      codigo: str(b.codigo), cod_fabricante: str(b.cod_fabricante), ean: str(b.ean), descricao: str(b.descricao),
      unidade: gas ? 'kg' : (str(b.unidade) || 'un'), tipo, custo: r2(b.custo), preco: r2(b.preco),
      minimo: Number(b.minimo) || 0, gas_tipo: gas, cilindro_kg: gas ? (Number(b.cilindro_kg) || null) : null,
      controla_serie: b.controla_serie ? 1 : 0,
    };
  };
  r.post('/produtos', need('estoque.gerir'), wrap(req => {
    const f = prodFields(req.body);
    if (f.codigo && db.prepare('SELECT 1 FROM produtos WHERE codigo=?').get(f.codigo)) throw bad('Já existe um produto com esse código');
    const id = db.prepare(`INSERT INTO produtos(codigo,cod_fabricante,ean,descricao,unidade,tipo,custo,preco,minimo,gas_tipo,cilindro_kg,controla_serie)
      VALUES(@codigo,@cod_fabricante,@ean,@descricao,@unidade,@tipo,@custo,@preco,@minimo,@gas_tipo,@cilindro_kg,@controla_serie)`).run(f).lastInsertRowid;
    if (!f.codigo) db.prepare('UPDATE produtos SET codigo=? WHERE id=?').run('P' + String(id).padStart(5, '0'), id);
    S.log(req.user, 'produto.criar', f.descricao);
    return { id };
  }));
  r.put('/produtos/:id', need('estoque.gerir'), wrap(req => {
    const id = +req.params.id;
    const old = S.produto(id);
    if (!old) throw bad('Produto não encontrado', 404);
    const f = prodFields(req.body);
    f.codigo = f.codigo || old.codigo;
    if (db.prepare('SELECT 1 FROM produtos WHERE codigo=? AND id<>?').get(f.codigo, id)) throw bad('Já existe um produto com esse código');
    db.prepare(`UPDATE produtos SET codigo=@codigo,cod_fabricante=@cod_fabricante,ean=@ean,descricao=@descricao,unidade=@unidade,tipo=@tipo,custo=@custo,preco=@preco,
      minimo=@minimo,gas_tipo=@gas_tipo,cilindro_kg=@cilindro_kg,controla_serie=@controla_serie,ativo=@ativo WHERE id=@id`)
      .run({ ...f, id, ativo: req.body.ativo === false || req.body.ativo === 0 ? 0 : 1 });
    if (f.gas_tipo) S.syncGasStock(f.gas_tipo);
    S.log(req.user, 'produto.editar', `${old.descricao}${old.preco !== f.preco ? ` preço ${old.preco}→${f.preco}` : ''}`);
    return { ok: true };
  }));
};

},
"routes/estoque": function(module, exports, require){
'use strict';
const { XMLParser } = require('fast-xml-parser');
const { can, r2, r3, today } = require('../services');

module.exports = (r, ctx) => {
  const { db, need, wrap, bad, S } = ctx;
  const arr = x => (x == null ? [] : Array.isArray(x) ? x : [x]);
  const str = v => (v == null ? null : String(v).trim() || null);

  // ---------- movimentações ----------
  r.get('/movimentacoes', need('estoque.ver'), wrap(req => {
    const where = ['1=1']; const args = [];
    if (req.query.produto_id) { where.push('m.produto_id=?'); args.push(+req.query.produto_id); }
    if (req.query.tipo) { where.push('m.tipo=?'); args.push(req.query.tipo); }
    const rows = db.prepare(`SELECT m.*, p.descricao, p.codigo, p.unidade, u.nome usuario,
      CASE m.origem WHEN 'venda' THEN (SELECT numero FROM vendas WHERE id=m.origem_id) WHEN 'os' THEN (SELECT numero FROM os WHERE id=m.origem_id) END ref_numero
      FROM movimentacoes m JOIN produtos p ON p.id=m.produto_id LEFT JOIN users u ON u.id=m.user_id
      WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT ?`).all(...args, Math.min(+req.query.limit || 200, 2000));
    const ver = can(req.user.role, 'custo.ver');
    return ver ? rows : rows.map(({ custo, ...x }) => x);
  }));

  r.post('/estoque/ajuste', need('estoque.gerir'), wrap(req => {
    const { produto_id, qtd, motivo = 'ajuste', obs } = req.body;
    const q = r3(qtd);
    if (!q) throw bad('Informe a quantidade (positiva para entrar, negativa para sair)');
    if (!['ajuste', 'perda', 'devolucao'].includes(motivo)) throw bad('Motivo inválido');
    db.transaction(() => S.moveStock({ produto_id, qtd: q, tipo: motivo, obs, user_id: req.user.id }))();
    S.log(req.user, 'estoque.ajuste', `produto ${produto_id}: ${q} (${motivo}) ${obs || ''}`);
    return { ok: true };
  }));

  // ---------- entrada de mercadoria ----------
  r.post('/estoque/entrada', need('estoque.gerir'), wrap(req => {
    const b = req.body;
    if (!Array.isArray(b.itens) || !b.itens.length) throw bad('Nenhum item na entrada');
    return db.transaction(() => {
      const entradaId = db.prepare('INSERT INTO entradas(fornecedor,nf_numero,chave,obs,user_id) VALUES(?,?,?,?,?)')
        .run(str(b.fornecedor), str(b.nf_numero), str(b.chave), str(b.obs), req.user.id).lastInsertRowid;
      if (b.chave && db.prepare('SELECT 1 FROM entradas WHERE chave=? AND id<>?').get(b.chave, entradaId)) throw bad('Esta nota (chave de acesso) já foi lançada no estoque');
      let total = 0;
      for (const it of b.itens) {
        let pid = it.produto_id;
        const qtd = r3(it.qtd);
        if (!(qtd > 0)) throw bad('Quantidade inválida em um dos itens');
        if (!pid) {
          const n = it.novo || {};
          if (!str(n.descricao)) throw bad('Produto novo sem descrição');
          const gas = str(n.gas_tipo);
          pid = db.prepare(`INSERT INTO produtos(cod_fabricante,ean,descricao,unidade,tipo,custo,preco,minimo,gas_tipo,cilindro_kg) VALUES(?,?,?,?,'peca',?,?,?,?,?)`)
            .run(str(n.cod_fabricante), str(n.ean), str(n.descricao), gas ? 'kg' : (str(n.unidade) || 'un'), r2(it.custo), r2(it.preco ?? n.preco), Number(n.minimo) || 0, gas, gas ? (Number(n.cilindro_kg) || null) : null).lastInsertRowid;
          db.prepare('UPDATE produtos SET codigo=? WHERE id=?').run('P' + String(pid).padStart(5, '0'), pid);
        }
        const p = S.produto(pid);
        if (!p) throw bad('Produto não encontrado');
        if (p.tipo === 'servico') throw bad(`"${p.descricao}" é serviço e não tem estoque`);
        const custo = r2(it.custo);
        if (p.gas_tipo) {
          // quantidade = nº de cilindros; cada um entra no depósito com a capacidade cheia
          const kg = p.cilindro_kg || Number(it.cilindro_kg) || 0;
          if (!kg) throw bad(`Informe o peso do cilindro de "${p.descricao}" no cadastro do produto`);
          for (let i = 0; i < Math.round(qtd); i++) {
            db.prepare('INSERT INTO cilindros(numero,gas_tipo,capacidade_kg,saldo_kg,local) VALUES(?,?,?,?,?)').run(S.numeroCilindro(), p.gas_tipo, kg, kg, 'Depósito');
          }
          S.syncGasStock(p.gas_tipo);
          const novoSaldo = S.produto(pid).estoque;
          db.prepare(`INSERT INTO movimentacoes(produto_id,tipo,qtd,custo,saldo_apos,origem,origem_id,obs,user_id) VALUES(?,?,?,?,?,?,?,?,?)`)
            .run(pid, 'entrada', r3(Math.round(qtd) * kg), r2(custo / kg), novoSaldo, 'entrada', entradaId, `${Math.round(qtd)} cilindro(s) de ${kg} kg`, req.user.id);
          if (custo > 0) db.prepare('UPDATE produtos SET custo=? WHERE id=?').run(r2(custo / kg), pid);
        } else {
          S.moveStock({ produto_id: pid, qtd, tipo: 'entrada', custo, origem: 'entrada', origem_id: entradaId, user_id: req.user.id });
          if (custo > 0) db.prepare('UPDATE produtos SET custo=? WHERE id=?').run(custo, pid);
        }
        if (it.preco != null && Number(it.preco) > 0) db.prepare('UPDATE produtos SET preco=? WHERE id=?').run(r2(it.preco), pid);
        total += qtd * custo;
      }
      total = r2(total);
      db.prepare('UPDATE entradas SET total=? WHERE id=?').run(total, entradaId);
      for (const [i, pc] of (b.parcelas || []).entries()) {
        if (!(Number(pc.valor) > 0)) continue;
        S.addLancamento({ tipo: 'pagar', descricao: `NF ${b.nf_numero || 's/n'} - ${b.fornecedor || 'Fornecedor'} (${i + 1}/${b.parcelas.length})`,
          valor: pc.valor, vencimento: pc.vencimento || today(), origem: 'entrada', origem_id: entradaId, pessoa: str(b.fornecedor), user_id: req.user.id });
      }
      S.log(req.user, 'estoque.entrada', `NF ${b.nf_numero || '-'} ${b.fornecedor || ''} total ${total}`);
      return { id: entradaId, total };
    })();
  }));

  r.get('/estoque/entradas', need('estoque.ver'), wrap(req => {
    const ver = can(req.user.role, 'custo.ver');
    const rows = db.prepare(`SELECT e.*, u.nome usuario, (SELECT COUNT(*) FROM movimentacoes m WHERE m.origem='entrada' AND m.origem_id=e.id) itens
      FROM entradas e LEFT JOIN users u ON u.id=e.user_id ORDER BY e.id DESC LIMIT 100`).all();
    return ver ? rows : rows.map(({ total, ...x }) => x);
  }));

  // ---------- leitura de XML da NF-e ----------
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, removeNSPrefix: true });
  const UN = { UN: 'un', UND: 'un', PC: 'un', PÇ: 'un', KG: 'kg', M: 'm', MT: 'm', MTS: 'm', CX: 'un', RL: 'un', RO: 'un', PCT: 'un' };

  // Gás na nota: reconhece pela descrição (GAS/CIL + R410A, R22, R32…) ou pela unidade CIL e tira o peso do cilindro do texto (11,34KG)
  const detectaGas = pr => {
    const desc = String(pr.xProd || ''), un = String(pr.uCom || '').toUpperCase();
    const m = desc.match(/\bR[-\s]?(410A?|407C|404A?|134A|1234\s?YF|600A?|290|22|32|12|502|507)\b/i);
    if (!m || !(/\b(G[AÁ]S|CIL(INDRO)?)\b/i.test(desc) || /^CIL/.test(un))) return null;
    const k = desc.match(/(\d+(?:[.,]\d+)?)\s*KG/i);
    return { gas_tipo: 'R-' + m[1].replace(/\s/g, '').toUpperCase(), cilindro_kg: k ? parseFloat(k[1].replace(',', '.')) : null };
  };
  r.post('/estoque/nfe/preview', need('estoque.gerir'), wrap(req => {
    let j;
    try { j = parser.parse(String(req.body.xml || '')); } catch { throw bad('Arquivo XML inválido'); }
    const inf = (j.nfeProc?.NFe || j.NFe)?.infNFe;
    if (!inf) throw bad('Este arquivo não parece ser uma NF-e (XML de nota fiscal)');
    const margem = Number(S.setting('margem_padrao')) || 0;
    const chave = String(inf['@_Id'] || '').replace(/^NFe/, '');
    const dup = chave && db.prepare('SELECT id FROM entradas WHERE chave=?').get(chave);
    const itens = arr(inf.det).map((d, i) => {
      const pr = d.prod || {};
      const ean = /^\d{8,14}$/.test(String(pr.cEAN || '')) ? String(pr.cEAN) : null;
      const custo = r2(parseFloat(pr.vUnCom));
      const gas = detectaGas(pr);
      let m = db.prepare('SELECT * FROM produtos WHERE ativo=1 AND cod_fabricante IS NOT NULL AND cod_fabricante=?').get(String(pr.cProd || '')) ||
        (ean && db.prepare('SELECT * FROM produtos WHERE ativo=1 AND ean=?').get(ean)) ||
        db.prepare('SELECT * FROM produtos WHERE ativo=1 AND descricao=? COLLATE NOCASE').get(String(pr.xProd || '')) ||
        (gas && db.prepare('SELECT * FROM produtos WHERE ativo=1 AND gas_tipo=? COLLATE NOCASE ORDER BY id LIMIT 1').get(gas.gas_tipo));
      let qtd = parseFloat(pr.qCom) || 0, custoItem = custo;
      const kgCil = (m && m.gas_tipo && m.cilindro_kg) || (gas && gas.cilindro_kg) || null;
      if (gas && String(pr.uCom || '').toUpperCase() === 'KG' && kgCil) { qtd = Math.round(qtd / kgCil) || 1; custoItem = r2(custo * kgCil); } // nota em kg: converte para nº de cilindros
      return {
        n: i + 1, descricao_nf: pr.xProd, cod_fabricante: String(pr.cProd || ''), ean, unidade: gas ? 'kg' : (UN[String(pr.uCom || '').toUpperCase()] || 'un'),
        gas: gas ? { gas_tipo: gas.gas_tipo, cilindro_kg: kgCil } : null,
        qtd, custo: custoItem, preco_sugerido: r2((gas && kgCil ? custoItem / kgCil : custoItem) * (1 + margem / 100)),
        produto_id: m?.id ?? null, produto: m ? { id: m.id, descricao: m.descricao, codigo: m.codigo, preco: m.preco, gas_tipo: m.gas_tipo, cilindro_kg: m.cilindro_kg } : null,
      };
    });
    return {
      fornecedor: inf.emit?.xNome || '', fornecedor_doc: inf.emit?.CNPJ || '', nf_numero: inf.ide?.nNF || '', chave,
      emissao: String(inf.ide?.dhEmi || inf.ide?.dEmi || '').slice(0, 10), total: r2(parseFloat(inf.total?.ICMSTot?.vNF)),
      parcelas: arr(inf.cobr?.dup).map(d => ({ vencimento: d.dVenc, valor: r2(parseFloat(d.vDup)) })),
      ja_lancada: !!dup, itens,
    };
  }));

  // ---------- gás: cilindros ----------
  r.get('/cilindros', need('gas.ver'), wrap(req => db.prepare(`SELECT * FROM cilindros WHERE (ativo=1 OR ?) ORDER BY gas_tipo, local, numero`).all(req.query.todos ? 1 : 0)));
  r.get('/gas/tipos', need('gas.ver'), wrap(() => db.prepare(`SELECT gas_tipo, MIN(minimo) minimo, COALESCE((SELECT SUM(saldo_kg) FROM cilindros c WHERE c.gas_tipo=p.gas_tipo AND c.ativo=1),0) saldo,
    (SELECT COUNT(*) FROM cilindros c WHERE c.gas_tipo=p.gas_tipo AND c.ativo=1) cilindros FROM produtos p WHERE gas_tipo IS NOT NULL AND ativo=1 GROUP BY gas_tipo ORDER BY gas_tipo`).all()));

  r.post('/cilindros', need('gas.gerir'), wrap(req => {
    const { gas_tipo, capacidade_kg, saldo_kg, local = 'Depósito' } = req.body;
    if (!db.prepare('SELECT 1 FROM produtos WHERE gas_tipo=?').get(gas_tipo)) throw bad('Cadastre antes um produto de gás desse tipo (Estoque > Novo produto > tipo de gás)');
    const cap = r3(capacidade_kg); const saldo = saldo_kg === undefined || saldo_kg === '' ? cap : r3(saldo_kg);
    if (!(cap > 0) || saldo < 0 || saldo > cap + 0.001) throw bad('Capacidade/saldo inválidos');
    const numero = str(req.body.numero) || S.numeroCilindro();
    if (db.prepare('SELECT 1 FROM cilindros WHERE numero=?').get(numero)) throw bad('Já existe um cilindro com esse número');
    const id = db.transaction(() => {
      const id = db.prepare('INSERT INTO cilindros(numero,gas_tipo,capacidade_kg,saldo_kg,local) VALUES(?,?,?,?,?)').run(numero, gas_tipo, cap, saldo, str(local) || 'Depósito').lastInsertRowid;
      S.syncGasStock(gas_tipo);
      return id;
    })();
    S.log(req.user, 'gas.cilindro', `${numero} ${gas_tipo} ${saldo}kg`);
    return { id };
  }));

  r.put('/cilindros/:id', need('gas.gerir'), wrap(req => {
    const c = db.prepare('SELECT * FROM cilindros WHERE id=?').get(+req.params.id);
    if (!c) throw bad('Cilindro não encontrado', 404);
    db.transaction(() => {
      if (req.body.local !== undefined) db.prepare('UPDATE cilindros SET local=? WHERE id=?').run(str(req.body.local) || 'Depósito', c.id);
      if (req.body.ativo !== undefined) db.prepare('UPDATE cilindros SET ativo=? WHERE id=?').run(req.body.ativo ? 1 : 0, c.id);
      if (req.body.saldo_kg !== undefined && req.body.saldo_kg !== '') {
        const novo = r3(req.body.saldo_kg);
        if (novo < 0 || novo > c.capacidade_kg + 0.001) throw bad('Saldo fora da capacidade do cilindro');
        const diff = r3(c.saldo_kg - novo);
        if (diff) {
          db.prepare('UPDATE cilindros SET saldo_kg=? WHERE id=?').run(novo, c.id);
          db.prepare('INSERT INTO gas_usos(cilindro_id,kg,origem,user_id) VALUES(?,?,?,?)').run(c.id, diff, 'ajuste', req.user.id);
        }
      }
      S.syncGasStock(c.gas_tipo);
    })();
    S.log(req.user, 'gas.editar', `${c.numero}`);
    return { ok: true };
  }));

  r.get('/gas/usos', need('gas.ver'), wrap(req => db.prepare(`SELECT g.*, c.numero cilindro, c.gas_tipo, u.nome usuario,
    CASE g.origem WHEN 'venda' THEN (SELECT numero FROM vendas WHERE id=g.origem_id) WHEN 'os' THEN (SELECT numero FROM os WHERE id=g.origem_id) END ref_numero,
    CASE g.origem WHEN 'os' THEN (SELECT cl.nome FROM os JOIN clientes cl ON cl.id=os.cliente_id WHERE os.id=g.origem_id)
                  WHEN 'venda' THEN (SELECT cl.nome FROM vendas v LEFT JOIN clientes cl ON cl.id=v.cliente_id WHERE v.id=g.origem_id) END cliente
    FROM gas_usos g JOIN cilindros c ON c.id=g.cilindro_id LEFT JOIN users u ON u.id=g.user_id ORDER BY g.id DESC LIMIT ?`).all(Math.min(+req.query.limit || 100, 500))));

  // equipamentos com 3+ cargas de gás em 12 meses (possível vazamento)
  r.get('/gas/alertas', need('gas.ver'), wrap(() => db.prepare(`SELECT e.id, e.marca, e.modelo, e.serie, cl.nome cliente, COUNT(*) cargas, ROUND(SUM(g.kg),2) kg, MIN(g.created_at) desde
    FROM gas_usos g JOIN equipamentos e ON e.id=g.equipamento_id JOIN clientes cl ON cl.id=e.cliente_id
    WHERE g.origem='os' AND g.kg>0 AND g.created_at >= date('now','localtime','-12 months') GROUP BY e.id HAVING COUNT(*)>=3`).all()));
};

},
"routes/os": function(module, exports, require){
'use strict';
const { can, r2, r3, today, brl } = require('../services');

module.exports = (r, ctx) => {
  const { db, need, wrap, bad, S } = ctx;
  const like = q => `%${String(q || '').trim()}%`;
  const TIPOS = ['instalacao', 'corretiva', 'preventiva', 'visita', 'outro'];
  const FECHADAS = ['concluida', 'faturada', 'cancelada'];

  const CHECKLISTS = {
    instalacao: ['Fixação das unidades', 'Vácuo na tubulação', 'Teste de estanqueidade', 'Ligação elétrica', 'Dreno testado', 'Teste de funcionamento', 'Instrução ao cliente'],
    corretiva: ['Limpeza dos filtros', 'Medição de pressão', 'Teste do capacitor', 'Corrente do compressor', 'Verificação do dreno', 'Teste de estanqueidade', 'Temperatura na saída'],
    preventiva: ['Limpeza dos filtros', 'Limpeza da evaporadora', 'Limpeza da condensadora', 'Verificação do dreno', 'Aperto das conexões elétricas', 'Medição de temperatura'],
    visita: ['Medição do local', 'Verificação elétrica', 'Fotos do local'],
    outro: ['Serviço executado', 'Teste de funcionamento'],
  };
  r.get('/os/checklist/:tipo', need('os.ver'), wrap(req => (CHECKLISTS[req.params.tipo] || CHECKLISTS.outro).map(t => ({ t, ok: false }))));

  // Técnico só mexe nas próprias OS; supervisor/master em todas
  const podeEditar = (user, o) => can(user.role, 'os.gerir') || (can(user.role, 'os.propria') && o.tecnico_id === user.id);
  const getOS = (req, id) => {
    const o = db.prepare(`SELECT o.*, c.nome cliente, c.telefone cliente_tel, c.endereco cliente_endereco, u.nome tecnico,
      e.marca eq_marca, e.modelo eq_modelo, e.btus eq_btus, e.serie eq_serie, e.garantia_ate eq_garantia, e.local_instalacao eq_local
      FROM os o JOIN clientes c ON c.id=o.cliente_id LEFT JOIN users u ON u.id=o.tecnico_id LEFT JOIN equipamentos e ON e.id=o.equipamento_id WHERE o.id=?`).get(id);
    if (!o) throw bad('OS não encontrada', 404);
    if (!can(req.user.role, 'os.gerir') && can(req.user.role, 'os.propria') && o.tecnico_id !== req.user.id) throw bad('Esta OS é de outro técnico', 403);
    return o;
  };

  r.get('/os', need('os.ver'), wrap(req => {
    const where = ['1=1']; const a = [];
    if (req.query.status) { where.push('o.status=?'); a.push(req.query.status); }
    if (req.query.abertas) where.push(`o.status IN('aberta','agendada','em_andamento')`);
    if (req.query.q) { where.push('(CAST(o.numero AS TEXT) LIKE ? OR c.nome LIKE ?)'); a.push(like(req.query.q), like(req.query.q)); }
    if (!can(req.user.role, 'os.gerir') && can(req.user.role, 'os.propria')) { where.push('o.tecnico_id=?'); a.push(req.user.id); }
    else if (req.query.tecnico_id) { where.push('o.tecnico_id=?'); a.push(+req.query.tecnico_id); }
    return db.prepare(`SELECT o.id,o.numero,o.tipo,o.status,o.agendada_para,o.total,o.descricao,o.created_at,o.concluida_em,o.tecnico_id,
      c.nome cliente, c.endereco cliente_endereco, u.nome tecnico, e.marca eq_marca, e.modelo eq_modelo, e.btus eq_btus
      FROM os o JOIN clientes c ON c.id=o.cliente_id LEFT JOIN users u ON u.id=o.tecnico_id LEFT JOIN equipamentos e ON e.id=o.equipamento_id
      WHERE ${where.join(' AND ')} ORDER BY CASE WHEN o.status IN('aberta','agendada','em_andamento') THEN 0 ELSE 1 END, COALESCE(o.agendada_para,'9999') ASC, o.id DESC LIMIT 300`).all(...a);
  }));

  r.get('/os/:id', need('os.ver'), wrap(req => {
    const o = getOS(req, +req.params.id);
    let itens = db.prepare('SELECT i.*, ci.numero cilindro FROM os_itens i LEFT JOIN cilindros ci ON ci.id=i.cilindro_id WHERE i.os_id=? ORDER BY i.id').all(o.id);
    if (!can(req.user.role, 'custo.ver')) itens = itens.map(({ custo, ...x }) => x);
    if (!can(req.user.role, 'os.valores')) { itens = itens.map(({ unitario, total, ...x }) => x); delete o.total; o.sem_valores = true; } // o técnico vê o que fazer, não os preços
    o.itens = itens;
    o.checklist = o.checklist ? JSON.parse(o.checklist) : null;
    o.fotos = db.prepare('SELECT id, legenda, created_at FROM os_fotos WHERE os_id=? ORDER BY id').all(o.id);
    o.editavel = !FECHADAS.includes(o.status) && podeEditar(req.user, o);
    return o;
  }));

  const salvarItens = (osId, rows) => {
    db.prepare('DELETE FROM os_itens WHERE os_id=?').run(osId);
    const ins = db.prepare('INSERT INTO os_itens(os_id,tipo,produto_id,descricao,unidade,qtd,unitario,custo,total,cilindro_id) VALUES(?,?,?,?,?,?,?,?,?,?)');
    rows.forEach(x => ins.run(osId, x.tipo, x.produto_id, x.descricao, x.unidade, x.qtd, x.unitario, x.custo, x.total, x.cilindro_id));
    db.prepare('UPDATE os SET total=? WHERE id=?').run(r2(rows.reduce((s, x) => s + x.total, 0)), osId);
  };

  const ATEND = ['atend_endereco', 'atend_bairro', 'atend_complemento', 'atend_referencia', 'atend_contato', 'atend_telefone', 'instrucoes'];
  const PRIOR = ['normal', 'urgente'];
  const salvarAtend = (id, b, atual = null) => {
    for (const c of ATEND) if (b[c] !== undefined) db.prepare('UPDATE os SET ' + c + '=? WHERE id=?').run(String(b[c] || '').trim().slice(0, 600) || null, id);
    if (b.prioridade !== undefined) db.prepare('UPDATE os SET prioridade=? WHERE id=?').run(PRIOR.includes(b.prioridade) ? b.prioridade : (atual?.prioridade || 'normal'), id);
  };
  ctx.criarOS = (user, b) => {
    if (!db.prepare('SELECT 1 FROM clientes WHERE id=?').get(b.cliente_id)) throw bad('Selecione o cliente da OS');
    if (b.tecnico_id && !db.prepare("SELECT 1 FROM users WHERE id=? AND ativo=1").get(b.tecnico_id)) throw bad('Técnico inválido');
    const tipo = TIPOS.includes(b.tipo) ? b.tipo : 'corretiva';
    const rows = (b.itens || []).length ? S.normItens(b.itens) : [];
    const numero = S.nextSeq('os');
    const id = db.prepare(`INSERT INTO os(numero,cliente_id,equipamento_id,tecnico_id,tipo,status,agendada_para,descricao,checklist,orcamento_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(numero, b.cliente_id, b.equipamento_id || null, b.tecnico_id || null, tipo, b.agendada_para ? 'agendada' : 'aberta', b.agendada_para || null,
        b.descricao || null, JSON.stringify(b.checklist || (CHECKLISTS[tipo] || []).map(t => ({ t, ok: false }))), b.orcamento_id || null, user.id).lastInsertRowid;
    salvarItens(id, rows);
    salvarAtend(id, b);
    S.log(user, 'os.criar', `OS ${numero}`);
    return { id, numero };
  };
  r.post('/os', need('os.gerir'), wrap(req => db.transaction(() => ctx.criarOS(req.user, req.body))()));

  r.put('/os/:id', need('os.ver'), wrap(req => db.transaction(() => {
    const o = getOS(req, +req.params.id);
    if (FECHADAS.includes(o.status)) throw bad('Esta OS já foi concluída/cancelada e não pode ser alterada');
    if (!podeEditar(req.user, o)) throw bad('Sem permissão para alterar esta OS', 403);
    const b = req.body; const gerir = can(req.user.role, 'os.gerir');
    // quem não vê valores (técnico) manda os itens sem preço: reaproveita o preço já gravado do mesmo item
    const atuais = db.prepare('SELECT produto_id, descricao, unitario FROM os_itens WHERE os_id=?').all(o.id);
    const rows = Array.isArray(b.itens) ? S.normItens(b.itens.map(i => (i.unitario !== undefined && i.unitario !== null) ? i : { ...i, unitario: atuais.find(a => a.produto_id === (i.produto_id || null) && a.descricao === i.descricao)?.unitario })) : null;
    if (gerir) {
      db.prepare('UPDATE os SET cliente_id=?, equipamento_id=?, tecnico_id=?, tipo=?, agendada_para=?, descricao=? WHERE id=?')
        .run(b.cliente_id ?? o.cliente_id, b.equipamento_id === undefined ? o.equipamento_id : (b.equipamento_id || null), b.tecnico_id === undefined ? o.tecnico_id : (b.tecnico_id || null),
          TIPOS.includes(b.tipo) ? b.tipo : o.tipo, b.agendada_para === undefined ? o.agendada_para : (b.agendada_para || null), b.descricao ?? o.descricao, o.id);
      if (b.agendada_para && o.status === 'aberta') db.prepare("UPDATE os SET status='agendada' WHERE id=?").run(o.id);
      salvarAtend(o.id, b, o);
    }
    if (b.checklist) db.prepare('UPDATE os SET checklist=? WHERE id=?').run(JSON.stringify(b.checklist), o.id);
    if (b.laudo !== undefined) db.prepare('UPDATE os SET laudo=? WHERE id=?').run(b.laudo, o.id);
    if (rows) salvarItens(o.id, rows);
    return { ok: true };
  })()));

  r.post('/os/:id/status', need('os.ver'), wrap(req => {
    const o = getOS(req, +req.params.id);
    if (!podeEditar(req.user, o)) throw bad('Sem permissão', 403);
    if (FECHADAS.includes(o.status)) throw bad('OS já encerrada');
    if (!['aberta', 'agendada', 'em_andamento'].includes(req.body.status)) throw bad('Status inválido');
    db.prepare('UPDATE os SET status=? WHERE id=?').run(req.body.status, o.id);
    return { ok: true };
  }));

  r.post('/os/:id/concluir', need('os.ver'), wrap(req => db.transaction(() => {
    const o = getOS(req, +req.params.id);
    if (!podeEditar(req.user, o)) throw bad('Sem permissão', 403);
    if (FECHADAS.includes(o.status)) throw bad('OS já encerrada');
    const itens = db.prepare('SELECT * FROM os_itens WHERE os_id=?').all(o.id);
    const rows = itens.map(i => ({ ...i, produto: i.produto_id ? S.produto(i.produto_id) : null }));
    S.baixarItens(rows, { origem: 'os', origem_id: o.id, user_id: req.user.id, equipamento_id: o.equipamento_id });
    const upd = db.prepare('UPDATE os_itens SET cilindro_id=? WHERE id=?');
    rows.forEach(x => x.cilindro_id && upd.run(x.cilindro_id, x.id));
    const b = req.body;
    db.prepare(`UPDATE os SET status='concluida', concluida_em=datetime('now','localtime'), laudo=COALESCE(?,laudo), assinatura=COALESCE(?,assinatura), assinatura_nome=COALESCE(?,assinatura_nome),
      checklist=COALESCE(?,checklist) WHERE id=?`).run(b.laudo ?? null, b.assinatura ?? null, b.assinatura_nome ?? null, b.checklist ? JSON.stringify(b.checklist) : null, o.id);
    S.log(req.user, 'os.concluir', `OS ${o.numero}`);
    return { ok: true };
  })()));

  r.post('/os/:id/faturar', need('os.gerir'), wrap(req => db.transaction(() => {
    const o = getOS(req, +req.params.id);
    if (o.status !== 'concluida') throw bad('Só é possível faturar uma OS concluída');
    if (o.total > 0) S.receberVenda({ descricao: `OS nº ${o.numero}`, valor: o.total, forma: req.body.forma_pgto || 'dinheiro', vencimento: req.body.vencimento, origem: 'os', origem_id: o.id, cliente_id: o.cliente_id, user_id: req.user.id });
    db.prepare("UPDATE os SET status='faturada', faturada_forma=? WHERE id=?").run(req.body.forma_pgto || 'dinheiro', o.id);
    S.log(req.user, 'os.faturar', `OS ${o.numero} ${brl(o.total)}`);
    return { ok: true };
  })()));

  r.post('/os/:id/cancelar', need('os.gerir'), wrap(req => {
    const o = getOS(req, +req.params.id);
    if (['concluida', 'faturada'].includes(o.status)) throw bad('OS concluída não pode ser cancelada');
    db.prepare("UPDATE os SET status='cancelada' WHERE id=?").run(o.id);
    S.log(req.user, 'os.cancelar', `OS ${o.numero}`);
    return { ok: true };
  }));

  // ---------- fotos ----------
  r.post('/os/:id/fotos', need('os.ver'), wrap(req => {
    const o = getOS(req, +req.params.id);
    if (!podeEditar(req.user, o) && !can(req.user.role, 'os.gerir')) throw bad('Sem permissão', 403);
    if (FECHADAS.includes(o.status)) throw bad('Esta OS já foi concluída/cancelada: não aceita novas fotos');
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(req.body.data || ''));
    if (!m) throw bad('Imagem inválida');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 6 * 1024 * 1024) throw bad('Imagem muito grande');
    const id = db.prepare('INSERT INTO os_fotos(os_id,legenda,mime,data) VALUES(?,?,?,?)').run(o.id, String(req.body.legenda || '').slice(0, 80) || null, m[1], buf).lastInsertRowid;
    return { id };
  }));
  r.get('/os/:id/fotos/:fid', need('os.ver'), (req, res) => {
    try { getOS(req, +req.params.id); } catch (e) { return res.status(e.status || 400).json({ erro: e.message }); }
    const f = db.prepare('SELECT mime,data FROM os_fotos WHERE id=? AND os_id=?').get(+req.params.fid, +req.params.id);
    if (!f) return res.status(404).end();
    res.type(f.mime).set('Cache-Control', 'private, max-age=3600').send(f.data);
  });
  r.delete('/os/:id/fotos/:fid', need('os.ver'), wrap(req => {
    const o = getOS(req, +req.params.id);
    if (!podeEditar(req.user, o)) throw bad('Sem permissão', 403);
    if (FECHADAS.includes(o.status)) throw bad('Esta OS já foi concluída/cancelada: as fotos não podem ser removidas');
    db.prepare('DELETE FROM os_fotos WHERE id=? AND os_id=?').run(+req.params.fid, o.id);
    return { ok: true };
  }));

  // ---------- manutenção preventiva: clientes com equipamento sem serviço há X meses ----------
  r.get('/manutencoes/vencendo', need('os.ver'), wrap(() => {
    const meses = Number(S.setting('manut_meses')) || 6;
    return db.prepare(`SELECT e.id equipamento_id, e.marca, e.modelo, e.btus, c.id cliente_id, c.nome cliente, c.telefone,
      (SELECT MAX(date(o.concluida_em)) FROM os o WHERE o.equipamento_id=e.id AND o.status IN('concluida','faturada')) ultima
      FROM equipamentos e JOIN clientes c ON c.id=e.cliente_id WHERE e.ativo=1 AND c.ativo=1
      AND ultima IS NOT NULL AND ultima <= date('now','localtime',?) ORDER BY ultima LIMIT 100`).all(`-${meses} months`);
  }));
};

},
"routes/vendas": function(module, exports, require){
'use strict';
const { can, r2, r3, today, addDays, brl } = require('../services');

module.exports = (r, ctx) => {
  const { db, need, wrap, bad, S } = ctx;
  const like = q => `%${String(q || '').trim()}%`;
  const hideCost = (req, rows) => can(req.user.role, 'custo.ver') ? rows : rows.map(({ custo, ...x }) => x);

  // ================= VENDAS =================
  r.post('/vendas', need('venda.criar'), wrap(req => S.criarVenda(req.user, req.body)));

  r.get('/vendas', need('venda.criar'), wrap(req => {
    const where = ['1=1']; const a = [];
    if (req.query.de) { where.push('date(v.created_at)>=?'); a.push(req.query.de); }
    if (req.query.ate) { where.push('date(v.created_at)<=?'); a.push(req.query.ate); }
    if (req.query.q) { where.push('(CAST(v.numero AS TEXT) LIKE ? OR c.nome LIKE ?)'); a.push(like(req.query.q), like(req.query.q)); }
    // vendedor só enxerga as próprias vendas
    if (!can(req.user.role, 'venda.cancelar')) { where.push('v.vendedor_id=?'); a.push(req.user.id); }
    else if (req.query.vendedor_id) { where.push('v.vendedor_id=?'); a.push(+req.query.vendedor_id); }
    return db.prepare(`SELECT v.*, c.nome cliente, u.nome vendedor FROM vendas v LEFT JOIN clientes c ON c.id=v.cliente_id LEFT JOIN users u ON u.id=v.vendedor_id
      WHERE ${where.join(' AND ')} ORDER BY v.id DESC LIMIT ?`).all(...a, Math.min(+req.query.limit || 200, 1000));
  }));

  const vendaCompleta = (req, id) => {
    const v = db.prepare(`SELECT v.*, c.nome cliente, c.telefone cliente_tel, u.nome vendedor FROM vendas v LEFT JOIN clientes c ON c.id=v.cliente_id LEFT JOIN users u ON u.id=v.vendedor_id WHERE v.id=?`).get(id);
    if (!v) throw bad('Venda não encontrada', 404);
    if (!can(req.user.role, 'venda.cancelar') && v.vendedor_id !== req.user.id) throw bad('Sem permissão', 403);
    v.itens = hideCost(req, db.prepare('SELECT * FROM venda_itens WHERE venda_id=?').all(id));
    return v;
  };
  r.get('/vendas/:id', need('venda.criar'), wrap(req => vendaCompleta(req, +req.params.id)));

  const estornar = (user, v, valor, motivo) => {
    const lanc = db.prepare(`SELECT * FROM lancamentos WHERE origem='venda' AND origem_id=? AND tipo='receber' AND cancelado=0 ORDER BY id LIMIT 1`).get(v.id);
    if (!lanc || valor <= 0) return;
    if (lanc.pago) S.addLancamento({ tipo: 'pagar', descricao: `Estorno ${motivo} - venda nº ${v.numero}`, valor, pago: 1, forma: lanc.forma, origem: 'estorno', origem_id: v.id, cliente_id: v.cliente_id, user_id: user.id });
    else if (valor >= lanc.valor - 0.001) db.prepare('UPDATE lancamentos SET cancelado=1 WHERE id=?').run(lanc.id);
    else db.prepare('UPDATE lancamentos SET valor=? WHERE id=?').run(r2(lanc.valor - valor), lanc.id);
  };

  const devolverLinha = (user, v, it, qtd) => {
    if (it.produto_id) {
      const p = S.produto(it.produto_id);
      if (p && p.tipo === 'peca') {
        if (p.gas_tipo) {
          S.devolverGas({ gas_tipo: p.gas_tipo, qtd, origem: 'venda', origem_id: v.id, user_id: user.id });
        } else S.moveStock({ produto_id: p.id, qtd, tipo: 'estorno', custo: p.custo, origem: 'venda', origem_id: v.id, user_id: user.id, allowNegative: true });
      }
    }
    db.prepare('UPDATE venda_itens SET qtd_devolvida=qtd_devolvida+? WHERE id=?').run(qtd, it.id);
  };

  r.post('/vendas/:id/cancelar', need('venda.cancelar'), wrap(req => {
    const motivo = String(req.body.motivo || '').trim();
    if (motivo.length < 3) throw bad('Informe o motivo do cancelamento');
    return db.transaction(() => {
      const v = db.prepare('SELECT * FROM vendas WHERE id=?').get(+req.params.id);
      if (!v) throw bad('Venda não encontrada', 404);
      if (v.status !== 'concluida') throw bad('Esta venda já está cancelada');
      for (const it of db.prepare('SELECT * FROM venda_itens WHERE venda_id=?').all(v.id)) {
        const resta = r3(it.qtd - it.qtd_devolvida);
        if (resta > 0) devolverLinha(req.user, v, it, resta);
      }
      estornar(req.user, v, r2(v.total - v.devolvido), 'cancelamento');
      db.prepare(`UPDATE vendas SET status='cancelada', cancelada_em=datetime('now','localtime'), cancelada_motivo=? WHERE id=?`).run(motivo, v.id);
      S.log(req.user, 'venda.cancelar', `Venda ${v.numero}: ${motivo}`);
      return { ok: true };
    })();
  }));

  // devolução / troca de itens de uma venda já feita
  r.post('/vendas/:id/devolver', need('venda.cancelar'), wrap(req => {
    const motivo = String(req.body.motivo || '').trim();
    if (motivo.length < 3) throw bad('Informe o motivo');
    return db.transaction(() => {
      const v = db.prepare('SELECT * FROM vendas WHERE id=?').get(+req.params.id);
      if (!v || v.status !== 'concluida') throw bad('Venda não encontrada ou cancelada');
      let valor = 0;
      for (const d of req.body.itens || []) {
        const it = db.prepare('SELECT * FROM venda_itens WHERE id=? AND venda_id=?').get(d.item_id, v.id);
        const q = r3(d.qtd);
        if (!it || !(q > 0)) continue;
        if (q > it.qtd - it.qtd_devolvida + 0.0001) throw bad(`Quantidade maior que a vendida em "${it.descricao}"`);
        devolverLinha(req.user, v, it, q);
        valor += q * it.unitario * (v.subtotal ? v.total / v.subtotal : 1);
      }
      valor = r2(valor);
      if (!(valor > 0)) throw bad('Nenhum item selecionado');
      estornar(req.user, v, valor, 'devolução');
      db.prepare('UPDATE vendas SET devolvido=devolvido+? WHERE id=?').run(valor, v.id);
      S.log(req.user, 'venda.devolver', `Venda ${v.numero}: ${brl(valor)} (${motivo})`);
      return { ok: true, valor };
    })();
  }));

  // ================= ORÇAMENTOS =================
  const expirar = () => db.prepare(`UPDATE orcamentos SET status='expirado' WHERE status IN('rascunho','enviado') AND validade < date('now','localtime')`).run();

  r.get('/orcamentos', need('orc.gerir'), wrap(req => {
    expirar();
    const where = ['1=1']; const a = [];
    if (req.query.status) { where.push('o.status=?'); a.push(req.query.status); }
    if (req.query.q) { where.push('(CAST(o.numero AS TEXT) LIKE ? OR c.nome LIKE ?)'); a.push(like(req.query.q), like(req.query.q)); }
    if (!can(req.user.role, 'venda.cancelar')) { where.push('o.vendedor_id=?'); a.push(req.user.id); }
    return db.prepare(`SELECT o.*, c.nome cliente, u.nome vendedor FROM orcamentos o LEFT JOIN clientes c ON c.id=o.cliente_id LEFT JOIN users u ON u.id=o.vendedor_id
      WHERE ${where.join(' AND ')} ORDER BY o.id DESC LIMIT 300`).all(...a);
  }));

  const orcCompleto = (req, id) => {
    expirar();
    const o = db.prepare(`SELECT o.*, c.nome cliente, c.telefone cliente_tel, u.nome vendedor FROM orcamentos o LEFT JOIN clientes c ON c.id=o.cliente_id LEFT JOIN users u ON u.id=o.vendedor_id WHERE o.id=?`).get(id);
    if (!o) throw bad('Orçamento não encontrado', 404);
    if (!can(req.user.role, 'venda.cancelar') && o.vendedor_id !== req.user.id) throw bad('Sem permissão', 403);
    o.itens = hideCost(req, db.prepare('SELECT * FROM orcamento_itens WHERE orcamento_id=? ORDER BY id').all(id));
    if (can(req.user.role, 'custo.ver')) {
      o.custo_total = r2(o.itens.reduce((s, i) => s + i.custo * i.qtd, 0));
      o.lucro = r2(o.total - o.custo_total);
      o.margem = o.total > 0 ? r2(o.lucro / o.total * 100) : 0;
    }
    return o;
  };
  r.get('/orcamentos/:id', need('orc.gerir'), wrap(req => orcCompleto(req, +req.params.id)));

  const salvarItens = (id, rows) => {
    db.prepare('DELETE FROM orcamento_itens WHERE orcamento_id=?').run(id);
    const ins = db.prepare('INSERT INTO orcamento_itens(orcamento_id,tipo,produto_id,descricao,unidade,qtd,unitario,custo,total) VALUES(?,?,?,?,?,?,?,?,?)');
    rows.forEach(x => ins.run(id, x.tipo, x.produto_id, x.descricao, x.unidade, x.qtd, x.unitario, x.custo, x.total));
  };
  const totais = (rows, b) => {
    const subtotal = r2(rows.reduce((s, x) => s + x.total, 0));
    let desconto = Number(b.desconto_valor) > 0 ? r2(b.desconto_valor) : r2(subtotal * (Number(b.desconto_pct) || 0) / 100);
    if (desconto > subtotal) desconto = subtotal;
    return { subtotal, desconto, total: r2(subtotal - desconto) };
  };

  r.post('/orcamentos', need('orc.gerir'), wrap(req => db.transaction(() => {
    const rows = S.normItens(req.body.itens);
    const t = totais(rows, req.body);
    const numero = S.nextSeq('orcamento');
    const validade = req.body.validade || addDays(today(), Number(S.setting('validade_dias')) || 10);
    const id = db.prepare(`INSERT INTO orcamentos(numero,cliente_id,vendedor_id,validade,subtotal,desconto,total,obs) VALUES(?,?,?,?,?,?,?,?)`)
      .run(numero, req.body.cliente_id || null, req.user.id, validade, t.subtotal, t.desconto, t.total, req.body.obs || null).lastInsertRowid;
    salvarItens(id, rows);
    S.log(req.user, 'orcamento.criar', `Orçamento ${numero} - ${brl(t.total)}`);
    return { id, numero };
  })()));

  r.put('/orcamentos/:id', need('orc.gerir'), wrap(req => db.transaction(() => {
    const o = orcCompleto(req, +req.params.id);
    if (['convertido', 'aprovado'].includes(o.status)) throw bad('Orçamento aprovado/convertido não pode mais ser editado');
    const rows = S.normItens(req.body.itens);
    const t = totais(rows, req.body);
    const validade = req.body.validade || o.validade;
    db.prepare(`UPDATE orcamentos SET cliente_id=?,validade=?,subtotal=?,desconto=?,total=?,obs=?,status=CASE WHEN status='expirado' AND ?>=date('now','localtime') THEN 'rascunho' ELSE status END,updated_at=datetime('now','localtime') WHERE id=?`)
      .run(req.body.cliente_id || null, validade, t.subtotal, t.desconto, t.total, req.body.obs || null, validade, o.id);
    salvarItens(o.id, rows);
    return { ok: true };
  })()));

  r.post('/orcamentos/:id/status', need('orc.gerir'), wrap(req => {
    const o = orcCompleto(req, +req.params.id);
    const st = req.body.status;
    if (!['rascunho', 'enviado', 'aprovado', 'recusado'].includes(st)) throw bad('Status inválido');
    if (o.status === 'convertido') throw bad('Orçamento já foi convertido');
    db.prepare(`UPDATE orcamentos SET status=?, updated_at=datetime('now','localtime') WHERE id=?`).run(st, o.id);
    S.log(req.user, 'orcamento.status', `Orçamento ${o.numero} → ${st}`);
    return { ok: true };
  }));

  r.post('/orcamentos/:id/converter', need('orc.gerir'), wrap(req => db.transaction(() => {
    const o = orcCompleto(req, +req.params.id);
    if (o.status === 'convertido') throw bad('Este orçamento já foi convertido');
    if (o.status === 'recusado') throw bad('Orçamento recusado não pode ser convertido');
    const itens = db.prepare('SELECT * FROM orcamento_itens WHERE orcamento_id=?').all(o.id);
    let out;
    if (req.body.para === 'os') {
      if (!o.cliente_id) throw bad('Defina o cliente do orçamento antes de gerar a OS');
      if (!can(req.user.role, 'os.gerir')) throw bad('Sem permissão para criar OS', 403);
      out = ctx.criarOS(req.user, {
        cliente_id: o.cliente_id, equipamento_id: req.body.equipamento_id || null, tecnico_id: req.body.tecnico_id || null,
        tipo: req.body.tipo || 'instalacao', agendada_para: req.body.agendada_para || null, descricao: o.obs || `Gerada do orçamento nº ${o.numero}`,
        orcamento_id: o.id, itens: itens.map(i => ({ ...i })),
      });
      db.prepare(`UPDATE orcamentos SET status='convertido', os_id=?, updated_at=datetime('now','localtime') WHERE id=?`).run(out.id, o.id);
    } else {
      if (!can(req.user.role, 'venda.criar')) throw bad('Sem permissão', 403);
      out = S.criarVenda(req.user, {
        cliente_id: o.cliente_id, itens: itens.map(i => ({ ...i })), desconto_valor: o.desconto,
        forma_pgto: req.body.forma_pgto || 'dinheiro', vencimento: req.body.vencimento, obs: `Orçamento nº ${o.numero}`, orcamento_id: o.id,
      });
      db.prepare(`UPDATE orcamentos SET status='convertido', venda_id=?, updated_at=datetime('now','localtime') WHERE id=?`).run(out.id, o.id);
    }
    S.log(req.user, 'orcamento.converter', `Orçamento ${o.numero} → ${req.body.para === 'os' ? 'OS' : 'venda'}`);
    return out;
  })()));
};

},
"routes/financeiro": function(module, exports, require){
'use strict';
const { can, r2, today, addDays, FORMAS } = require('../services');

module.exports = (r, ctx) => {
  const { db, need, wrap, bad, S } = ctx;
  const like = q => `%${String(q || '').trim()}%`;

  // ---------- lançamentos (contas a receber / pagar) ----------
  r.get('/lancamentos', need('fin.ver'), wrap(req => {
    const where = ['l.cancelado=0']; const a = [];
    if (req.query.tipo) { where.push('l.tipo=?'); a.push(req.query.tipo); }
    if (req.query.situacao === 'abertos') where.push('l.pago=0');
    if (req.query.situacao === 'pagos') where.push('l.pago=1');
    if (req.query.situacao === 'vencidos') where.push(`l.pago=0 AND l.vencimento < date('now','localtime')`);
    if (req.query.de) { where.push('COALESCE(l.pago_em,l.vencimento)>=?'); a.push(req.query.de); }
    if (req.query.ate) { where.push('COALESCE(l.pago_em,l.vencimento)<=?'); a.push(req.query.ate); }
    if (req.query.q) { where.push('(l.descricao LIKE ? OR l.pessoa LIKE ? OR c.nome LIKE ?)'); a.push(like(req.query.q), like(req.query.q), like(req.query.q)); }
    return db.prepare(`SELECT l.*, c.nome cliente FROM lancamentos l LEFT JOIN clientes c ON c.id=l.cliente_id WHERE ${where.join(' AND ')}
      ORDER BY l.pago ASC, l.vencimento ASC, l.id DESC LIMIT 500`).all(...a);
  }));

  // ---------- contas recorrentes: lançam sozinhas uma conta por mês ----------
  const pad = n => String(n).padStart(2, '0');
  ctx.gerarRecorrencias = () => {
    const hoje = new Date(); const ym = hoje.getFullYear() + '-' + pad(hoje.getMonth() + 1); const ultimoDia = new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0).getDate();
    let n = 0;
    for (const x of db.prepare('SELECT * FROM recorrencias WHERE ativo=1 AND (ultimo_mes IS NULL OR ultimo_mes<>?)').all(ym)) {
      db.transaction(() => {
        S.addLancamento({ tipo: x.tipo, descricao: x.descricao, valor: x.valor, vencimento: ym + '-' + pad(Math.min(x.dia, ultimoDia)), origem: 'recorrente', origem_id: x.id, pessoa: x.pessoa });
        db.prepare('UPDATE recorrencias SET ultimo_mes=? WHERE id=?').run(ym, x.id); n++;
      })();
    }
    return n;
  };
  const recOk = b => {
    if (!['receber', 'pagar'].includes(b.tipo)) throw bad('Tipo inválido');
    if (!String(b.descricao || '').trim()) throw bad('Informe a descrição');
    if (!(Number(b.valor) > 0)) throw bad('Informe o valor');
    const dia = Math.round(Number(b.dia)); if (!(dia >= 1 && dia <= 31)) throw bad('O dia do mês deve ser de 1 a 31');
    return { tipo: b.tipo, descricao: String(b.descricao).trim(), valor: r2(b.valor), dia, pessoa: String(b.pessoa || '').trim() || null };
  };
  r.get('/recorrencias', need('fin.ver'), wrap(() => db.prepare('SELECT * FROM recorrencias ORDER BY ativo DESC, tipo, descricao').all()));
  r.post('/recorrencias', need('fin.gerir'), wrap(req => {
    const v = recOk(req.body);
    const id = db.prepare('INSERT INTO recorrencias(tipo,descricao,valor,dia,pessoa) VALUES(?,?,?,?,?)').run(v.tipo, v.descricao, v.valor, v.dia, v.pessoa).lastInsertRowid;
    // o dia deste mês já passou: a primeira conta sai só no mês que vem (não nasce "vencida" por criar a conta fixa no meio do mês)
    const agora = new Date();
    if (v.dia < agora.getDate()) db.prepare('UPDATE recorrencias SET ultimo_mes=? WHERE id=?').run(agora.getFullYear() + '-' + pad(agora.getMonth() + 1), id);
    S.log(req.user, 'financeiro.recorrente', v.tipo + ' ' + v.descricao + ' ' + v.valor + ' dia ' + v.dia);
    return { id, geradas: ctx.gerarRecorrencias() };
  }));
  r.put('/recorrencias/:id', need('fin.gerir'), wrap(req => {
    const x = db.prepare('SELECT * FROM recorrencias WHERE id=?').get(+req.params.id); if (!x) throw bad('Conta recorrente não encontrada', 404);
    const v = recOk({ ...x, ...req.body });
    db.prepare('UPDATE recorrencias SET tipo=?, descricao=?, valor=?, dia=?, pessoa=?, ativo=? WHERE id=?').run(v.tipo, v.descricao, v.valor, v.dia, v.pessoa, req.body.ativo === undefined ? x.ativo : (req.body.ativo ? 1 : 0), x.id);
    S.log(req.user, 'financeiro.recorrente', 'alterou ' + v.descricao);
    return { ok: true };
  }));
  r.delete('/recorrencias/:id', need('fin.gerir'), wrap(req => { db.prepare('DELETE FROM recorrencias WHERE id=?').run(+req.params.id); S.log(req.user, 'financeiro.recorrente', 'excluiu ' + req.params.id); return { ok: true }; }));

  r.post('/lancamentos', need('fin.gerir'), wrap(req => {
    const b = req.body;
    if (!['receber', 'pagar'].includes(b.tipo)) throw bad('Tipo inválido');
    if (!String(b.descricao || '').trim()) throw bad('Informe a descrição');
    const id = S.addLancamento({ tipo: b.tipo, descricao: b.descricao.trim(), valor: b.valor, vencimento: b.vencimento, pago: !!b.pago, forma: b.forma || null,
      origem: 'manual', cliente_id: b.cliente_id || null, pessoa: b.pessoa || null, user_id: req.user.id });
    S.log(req.user, 'financeiro.lancar', `${b.tipo} ${b.descricao} ${b.valor}`);
    return { id };
  }));

  r.post('/lancamentos/:id/baixar', need('fin.gerir'), wrap(req => {
    const l = db.prepare('SELECT * FROM lancamentos WHERE id=?').get(+req.params.id);
    if (!l || l.cancelado) throw bad('Lançamento não encontrado', 404);
    if (l.pago) throw bad('Já está pago');
    const forma = req.body.forma || 'dinheiro';
    if (!FORMAS.includes(forma)) throw bad('Forma de pagamento inválida');
    db.prepare('UPDATE lancamentos SET pago=1, pago_em=?, forma=? WHERE id=?').run(req.body.data || today(), forma, l.id);
    S.log(req.user, 'financeiro.baixar', `${l.descricao} ${l.valor}`);
    return { ok: true };
  }));

  r.delete('/lancamentos/:id', need('fin.gerir'), wrap(req => {
    const l = db.prepare('SELECT * FROM lancamentos WHERE id=?').get(+req.params.id);
    if (!l) throw bad('Lançamento não encontrado', 404);
    if (l.origem !== 'manual' && l.origem !== 'entrada') throw bad('Lançamentos de vendas/OS são cancelados pela própria venda/OS');
    if (l.pago) throw bad('Lançamento já pago não pode ser excluído');
    db.prepare('UPDATE lancamentos SET cancelado=1 WHERE id=?').run(l.id);
    S.log(req.user, 'financeiro.excluir', l.descricao);
    return { ok: true };
  }));

  // ---------- caixa do dia ----------
  r.get('/caixa', need('fin.ver'), wrap(req => {
    const dia = req.query.data || today();
    const rows = db.prepare(`SELECT l.*, c.nome cliente FROM lancamentos l LEFT JOIN clientes c ON c.id=l.cliente_id WHERE l.cancelado=0 AND l.pago=1 AND l.pago_em=? ORDER BY l.id`).all(dia);
    const soma = (tipo, forma) => r2(rows.filter(x => x.tipo === tipo && (!forma || x.forma === forma)).reduce((s, x) => s + x.valor, 0));
    const porForma = {};
    for (const f of FORMAS) { const e = soma('receber', f), s = soma('pagar', f); if (e || s) porForma[f] = r2(e - s); }
    return { data: dia, entradas: soma('receber'), saidas: soma('pagar'), saldo: r2(soma('receber') - soma('pagar')), porForma, movimentos: rows };
  }));

  // ---------- painel ----------
  r.get('/painel', need(null), wrap(req => {
    const u = req.user; const out = {};
    const vendasOk = can(u.role, 'venda.criar') || can(u.role, 'fin.ver');
    const full = can(u.role, 'venda.cancelar');
    if (vendasOk) {
      const dono = full ? '' : ` AND vendedor_id=${+u.id}`;
      out.vendas_hoje = db.prepare(`SELECT COALESCE(SUM(total-devolvido),0) FROM vendas WHERE status='concluida' AND date(created_at)=date('now','localtime')${dono}`).pluck().get();
      out.os_faturadas_hoje = full ? db.prepare(`SELECT COALESCE(SUM(l.valor),0) FROM lancamentos l WHERE l.origem='os' AND l.tipo='receber' AND l.cancelado=0 AND date(l.created_at)=date('now','localtime')`).pluck().get() : 0;
      out.semana = [];
      for (let i = 6; i >= 0; i--) {
        const d = addDays(today(), -i);
        const v = db.prepare(`SELECT COALESCE(SUM(total-devolvido),0) FROM vendas WHERE status='concluida' AND date(created_at)=?${dono}`).pluck().get(d);
        const o = full ? db.prepare(`SELECT COALESCE(SUM(valor),0) FROM lancamentos WHERE origem='os' AND tipo='receber' AND cancelado=0 AND date(created_at)=?`).pluck().get(d) : 0;
        out.semana.push({ data: d, total: r2(v + o) });
      }
      const mes = `date(created_at)>=date('now','localtime','start of month')`;
      out.mes = {
        vendas: db.prepare(`SELECT COALESCE(SUM(total-devolvido),0) t, COUNT(*) n FROM vendas WHERE status='concluida' AND ${mes}${dono}`).get(),
        pecas: db.prepare(`SELECT COALESCE(SUM(vi.total),0) FROM venda_itens vi JOIN vendas v ON v.id=vi.venda_id LEFT JOIN produtos p ON p.id=vi.produto_id WHERE v.status='concluida' AND date(v.created_at)>=date('now','localtime','start of month') AND COALESCE(p.tipo,'servico')='peca'${full ? '' : ` AND v.vendedor_id=${+u.id}`}`).pluck().get(),
        servicos: db.prepare(`SELECT COALESCE(SUM(vi.total),0) FROM venda_itens vi JOIN vendas v ON v.id=vi.venda_id LEFT JOIN produtos p ON p.id=vi.produto_id WHERE v.status='concluida' AND date(v.created_at)>=date('now','localtime','start of month') AND COALESCE(p.tipo,'servico')='servico'${full ? '' : ` AND v.vendedor_id=${+u.id}`}`).pluck().get(),
      };
    }
    if (can(u.role, 'orc.gerir')) {
      db.prepare(`UPDATE orcamentos SET status='expirado' WHERE status IN('rascunho','enviado') AND validade < date('now','localtime')`).run();
      const dono = full ? '' : ` AND o.vendedor_id=${+u.id}`;
      out.orcamentos = {
        aguardando: db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total),0) total FROM orcamentos o WHERE status IN('rascunho','enviado')${dono}`).get(),
        lista: db.prepare(`SELECT o.id,o.numero,o.total,o.status,o.validade,c.nome cliente FROM orcamentos o LEFT JOIN clientes c ON c.id=o.cliente_id WHERE o.status IN('rascunho','enviado')${dono} ORDER BY o.id DESC LIMIT 5`).all(),
        taxa: (() => { const t = db.prepare(`SELECT SUM(status IN('aprovado','convertido')) ok, COUNT(*) n FROM orcamentos o WHERE status<>'rascunho' AND date(created_at)>=date('now','localtime','-30 days')${dono}`).get(); return t.n ? Math.round(t.ok / t.n * 100) : null; })(),
      };
    }
    if (can(u.role, 'os.ver')) {
      const dono = !can(u.role, 'os.gerir') && can(u.role, 'os.propria') ? ` AND tecnico_id=${+u.id}` : '';
      out.os = {
        abertas: db.prepare(`SELECT COUNT(*) FROM os WHERE status IN('aberta','agendada','em_andamento')${dono}`).pluck().get(),
        hoje: db.prepare(`SELECT COUNT(*) FROM os WHERE status IN('aberta','agendada','em_andamento') AND date(agendada_para)=date('now','localtime')${dono}`).pluck().get(),
        agenda: db.prepare(`SELECT o.id,o.numero,o.tipo,o.status,o.agendada_para,c.nome cliente FROM os o JOIN clientes c ON c.id=o.cliente_id WHERE o.status IN('aberta','agendada','em_andamento')${dono.replace('tecnico_id', 'o.tecnico_id')} ORDER BY COALESCE(o.agendada_para,'9999') LIMIT 5`).all(),
      };
    }
    if (can(u.role, 'estoque.ver')) {
      out.estoque_baixo = db.prepare(`SELECT id,descricao,estoque,minimo,unidade FROM produtos WHERE ativo=1 AND tipo='peca' AND minimo>0 AND estoque<=minimo ORDER BY (estoque*1.0/minimo) LIMIT 50`).all();
    }
    if (can(u.role, 'fin.ver')) {
      out.contas = {
        receber_vencidas: db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(valor),0) total FROM lancamentos WHERE tipo='receber' AND pago=0 AND cancelado=0 AND vencimento<date('now','localtime')`).get(),
        pagar_semana: db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(valor),0) total FROM lancamentos WHERE tipo='pagar' AND pago=0 AND cancelado=0 AND vencimento<=date('now','localtime','+7 days')`).get(),
        proximas: db.prepare(`SELECT id, tipo, descricao, valor, vencimento FROM lancamentos WHERE pago=0 AND cancelado=0 AND vencimento<=date('now','localtime','+7 days') ORDER BY vencimento, id LIMIT 8`).all(),
      };
    }
    return out;
  }));

  // ---------- relatórios ----------
  const periodo = req => ({ de: req.query.de || addDays(today(), -30), ate: req.query.ate || today() });

  r.get('/relatorios/vendedores', need('rel.ver'), wrap(req => {
    const { de, ate } = periodo(req);
    // vendas do vendedor + OS faturadas do técnico (a data da OS é a do faturamento, a mesma regra do Painel)
    const rows = db.prepare(`SELECT u.id, u.nome, u.comissao_pct,
      (SELECT COUNT(*) FROM vendas v WHERE v.vendedor_id=u.id AND v.status='concluida' AND date(v.created_at) BETWEEN @de AND @ate) vendas,
      (SELECT COALESCE(SUM(v.total-v.devolvido),0) FROM vendas v WHERE v.vendedor_id=u.id AND v.status='concluida' AND date(v.created_at) BETWEEN @de AND @ate) total_vendas,
      (SELECT COUNT(*) FROM os o WHERE o.tecnico_id=u.id AND o.status='faturada' AND EXISTS (SELECT 1 FROM lancamentos l WHERE l.origem='os' AND l.origem_id=o.id AND l.tipo='receber' AND l.cancelado=0 AND date(l.created_at) BETWEEN @de AND @ate)) os,
      (SELECT COALESCE(SUM(o.total),0) FROM os o WHERE o.tecnico_id=u.id AND o.status='faturada' AND EXISTS (SELECT 1 FROM lancamentos l WHERE l.origem='os' AND l.origem_id=o.id AND l.tipo='receber' AND l.cancelado=0 AND date(l.created_at) BETWEEN @de AND @ate)) total_os
      FROM users u WHERE u.ativo=1`).all({ de, ate });
    return rows.filter(x => x.vendas + x.os > 0).map(x => {
      const total = r2(x.total_vendas + x.total_os);
      return { id: x.id, nome: x.nome, comissao_pct: x.comissao_pct, vendas: x.vendas, os: x.os, total_vendas: r2(x.total_vendas), total_os: r2(x.total_os), total, comissao: r2(total * x.comissao_pct / 100) };
    }).sort((a, b) => b.total - a.total);
  }));

  r.get('/relatorios/lucro', need('custo.ver'), wrap(req => {
    const { de, ate } = periodo(req);
    // itens das vendas concluídas + itens das OS faturadas (peças e serviços)
    return db.prepare(`SELECT produto_id, descricao, SUM(qtd) qtd, ROUND(SUM(receita),2) receita, ROUND(SUM(custo),2) custo FROM (
        SELECT COALESCE(vi.produto_id,0) produto_id, vi.descricao descricao, (vi.qtd-vi.qtd_devolvida) qtd,
          (vi.qtd-vi.qtd_devolvida)*vi.unitario*(CASE WHEN v.subtotal>0 THEN v.total/v.subtotal ELSE 1 END) receita, (vi.qtd-vi.qtd_devolvida)*vi.custo custo
        FROM venda_itens vi JOIN vendas v ON v.id=vi.venda_id WHERE v.status='concluida' AND date(v.created_at) BETWEEN @de AND @ate
        UNION ALL
        SELECT COALESCE(oi.produto_id,0), oi.descricao, oi.qtd, oi.total, oi.qtd*oi.custo
        FROM os_itens oi JOIN os o ON o.id=oi.os_id WHERE o.status='faturada' AND EXISTS (SELECT 1 FROM lancamentos l WHERE l.origem='os' AND l.origem_id=o.id AND l.tipo='receber' AND l.cancelado=0 AND date(l.created_at) BETWEEN @de AND @ate)
      ) GROUP BY produto_id, descricao ORDER BY receita DESC LIMIT 200`).all({ de, ate })
      .map(x => ({ ...x, lucro: r2(x.receita - x.custo) }));
  }));

  r.get('/relatorios/estoque', need('estoque.ver'), wrap(req => {
    const ver = can(req.user.role, 'custo.ver');
    const itens = db.prepare(`SELECT id,codigo,descricao,unidade,estoque,minimo,custo,preco FROM produtos WHERE ativo=1 AND tipo='peca' ORDER BY descricao`).all();
    const valorCusto = r2(itens.reduce((s, p) => s + p.estoque * p.custo, 0));
    const valorVenda = r2(itens.reduce((s, p) => s + p.estoque * p.preco, 0));
    return {
      itens: itens.map(p => ver ? p : (({ custo, ...x }) => x)(p)),
      valor_custo: ver ? valorCusto : null, valor_venda: valorVenda,
      abaixo_minimo: itens.filter(p => p.minimo > 0 && p.estoque <= p.minimo).length,
    };
  }));
};

}
};
var cache = {};
function dirname(id){ var i = id.lastIndexOf('/'); return i < 0 ? '' : id.slice(0, i); }
function resolver(de, dep){
  var partes = (dirname(de) ? dirname(de).split('/') : []).concat(dep.split('/')), out = [];
  partes.forEach(function(p){ if (p === '..') out.pop(); else if (p !== '.' && p) out.push(p); });
  return out.join('/').replace(/\.js$/, '');
}
function load(id){
  if (cache[id]) return cache[id].exports;
  var mod = cache[id] = { exports: {} };
  defs[id].call(mod.exports, mod, mod.exports, function(dep){ return dep.charAt(0) === '.' ? load(resolver(id, dep)) : FALSOS[dep]; });
  return mod.exports;
}
window.__nuvemServidor = { load: load, SCHEMA: "\r\nCREATE TABLE users(\r\n  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL COLLATE NOCASE, nome TEXT NOT NULL,\r\n  role TEXT NOT NULL CHECK(role IN('master','supervisor','vendedor','tecnico')),\r\n  pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, ativo INTEGER NOT NULL DEFAULT 1,\r\n  must_change INTEGER NOT NULL DEFAULT 0, comissao_pct REAL NOT NULL DEFAULT 0, telefone TEXT,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);\r\nCREATE TABLE seq(name TEXT PRIMARY KEY, value INTEGER NOT NULL);\r\nCREATE TABLE audit(id INTEGER PRIMARY KEY, user_id INTEGER, username TEXT, acao TEXT, detalhe TEXT,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE clientes(\r\n  id INTEGER PRIMARY KEY, nome TEXT NOT NULL, doc TEXT, telefone TEXT, email TEXT, endereco TEXT, obs TEXT,\r\n  ativo INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE equipamentos(\r\n  id INTEGER PRIMARY KEY, cliente_id INTEGER NOT NULL REFERENCES clientes(id), marca TEXT, modelo TEXT, btus INTEGER,\r\n  serie TEXT, local_instalacao TEXT, garantia_ate TEXT, obs TEXT, ativo INTEGER NOT NULL DEFAULT 1,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE produtos(\r\n  id INTEGER PRIMARY KEY, codigo TEXT UNIQUE, cod_fabricante TEXT, ean TEXT, descricao TEXT NOT NULL,\r\n  unidade TEXT NOT NULL DEFAULT 'un', tipo TEXT NOT NULL DEFAULT 'peca' CHECK(tipo IN('peca','servico')),\r\n  custo REAL NOT NULL DEFAULT 0, preco REAL NOT NULL DEFAULT 0, estoque REAL NOT NULL DEFAULT 0, minimo REAL NOT NULL DEFAULT 0,\r\n  gas_tipo TEXT, cilindro_kg REAL, controla_serie INTEGER NOT NULL DEFAULT 0, ativo INTEGER NOT NULL DEFAULT 1,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE INDEX ix_prod_fab ON produtos(cod_fabricante); CREATE INDEX ix_prod_ean ON produtos(ean);\r\nCREATE TABLE movimentacoes(\r\n  id INTEGER PRIMARY KEY, produto_id INTEGER NOT NULL REFERENCES produtos(id), tipo TEXT NOT NULL, qtd REAL NOT NULL,\r\n  custo REAL, saldo_apos REAL, origem TEXT, origem_id INTEGER, obs TEXT, user_id INTEGER,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE INDEX ix_mov_prod ON movimentacoes(produto_id);\r\nCREATE TABLE entradas(\r\n  id INTEGER PRIMARY KEY, fornecedor TEXT, nf_numero TEXT, chave TEXT, total REAL, obs TEXT, user_id INTEGER,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE cilindros(\r\n  id INTEGER PRIMARY KEY, numero TEXT UNIQUE NOT NULL, gas_tipo TEXT NOT NULL, capacidade_kg REAL NOT NULL DEFAULT 0,\r\n  saldo_kg REAL NOT NULL DEFAULT 0, local TEXT NOT NULL DEFAULT 'Depósito', ativo INTEGER NOT NULL DEFAULT 1,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE gas_usos(\r\n  id INTEGER PRIMARY KEY, cilindro_id INTEGER NOT NULL REFERENCES cilindros(id), kg REAL NOT NULL, origem TEXT,\r\n  origem_id INTEGER, equipamento_id INTEGER, user_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE vendas(\r\n  id INTEGER PRIMARY KEY, numero INTEGER UNIQUE NOT NULL, cliente_id INTEGER REFERENCES clientes(id), vendedor_id INTEGER REFERENCES users(id),\r\n  subtotal REAL NOT NULL, desconto REAL NOT NULL DEFAULT 0, total REAL NOT NULL, forma_pgto TEXT, status TEXT NOT NULL DEFAULT 'concluida',\r\n  obs TEXT, orcamento_id INTEGER, devolvido REAL NOT NULL DEFAULT 0, cancelada_em TEXT, cancelada_motivo TEXT,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE INDEX ix_vendas_data ON vendas(created_at);\r\nCREATE TABLE venda_itens(\r\n  id INTEGER PRIMARY KEY, venda_id INTEGER NOT NULL REFERENCES vendas(id), produto_id INTEGER REFERENCES produtos(id),\r\n  descricao TEXT NOT NULL, unidade TEXT, qtd REAL NOT NULL, qtd_devolvida REAL NOT NULL DEFAULT 0, unitario REAL NOT NULL,\r\n  custo REAL NOT NULL DEFAULT 0, total REAL NOT NULL, cilindro_id INTEGER);\r\nCREATE INDEX ix_vi_venda ON venda_itens(venda_id);\r\nCREATE TABLE orcamentos(\r\n  id INTEGER PRIMARY KEY, numero INTEGER UNIQUE NOT NULL, cliente_id INTEGER REFERENCES clientes(id), vendedor_id INTEGER REFERENCES users(id),\r\n  status TEXT NOT NULL DEFAULT 'rascunho', validade TEXT, subtotal REAL NOT NULL DEFAULT 0, desconto REAL NOT NULL DEFAULT 0,\r\n  total REAL NOT NULL DEFAULT 0, obs TEXT, venda_id INTEGER, os_id INTEGER,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE orcamento_itens(\r\n  id INTEGER PRIMARY KEY, orcamento_id INTEGER NOT NULL REFERENCES orcamentos(id), tipo TEXT NOT NULL DEFAULT 'peca',\r\n  produto_id INTEGER REFERENCES produtos(id), descricao TEXT NOT NULL, unidade TEXT, qtd REAL NOT NULL, unitario REAL NOT NULL,\r\n  custo REAL NOT NULL DEFAULT 0, total REAL NOT NULL);\r\nCREATE INDEX ix_oi_orc ON orcamento_itens(orcamento_id);\r\nCREATE TABLE os(\r\n  id INTEGER PRIMARY KEY, numero INTEGER UNIQUE NOT NULL, cliente_id INTEGER NOT NULL REFERENCES clientes(id),\r\n  equipamento_id INTEGER REFERENCES equipamentos(id), tecnico_id INTEGER REFERENCES users(id), tipo TEXT NOT NULL DEFAULT 'corretiva',\r\n  status TEXT NOT NULL DEFAULT 'aberta', agendada_para TEXT, descricao TEXT, laudo TEXT, checklist TEXT, assinatura TEXT, assinatura_nome TEXT,\r\n  total REAL NOT NULL DEFAULT 0, orcamento_id INTEGER, faturada_forma TEXT, created_by INTEGER,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), concluida_em TEXT);\r\nCREATE TABLE os_itens(\r\n  id INTEGER PRIMARY KEY, os_id INTEGER NOT NULL REFERENCES os(id), tipo TEXT NOT NULL DEFAULT 'peca', produto_id INTEGER REFERENCES produtos(id),\r\n  descricao TEXT NOT NULL, unidade TEXT, qtd REAL NOT NULL, unitario REAL NOT NULL, custo REAL NOT NULL DEFAULT 0, total REAL NOT NULL, cilindro_id INTEGER);\r\nCREATE INDEX ix_osi_os ON os_itens(os_id);\r\nCREATE TABLE os_fotos(id INTEGER PRIMARY KEY, os_id INTEGER NOT NULL REFERENCES os(id), legenda TEXT, mime TEXT, data BLOB,\r\n  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE TABLE lancamentos(\r\n  id INTEGER PRIMARY KEY, tipo TEXT NOT NULL CHECK(tipo IN('receber','pagar')), descricao TEXT NOT NULL, valor REAL NOT NULL,\r\n  vencimento TEXT, pago INTEGER NOT NULL DEFAULT 0, pago_em TEXT, forma TEXT, origem TEXT, origem_id INTEGER, cliente_id INTEGER,\r\n  pessoa TEXT, cancelado INTEGER NOT NULL DEFAULT 0, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));\r\nCREATE INDEX ix_lanc_venc ON lancamentos(vencimento); CREATE INDEX ix_lanc_pago ON lancamentos(pago_em);\r\n" };
})();
