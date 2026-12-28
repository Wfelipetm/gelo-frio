'use strict';
/**
 * Gera docs/ = o FrioGest rodando NO NAVEGADOR (GitHub Pages), lendo a cópia da loja no Supabase (somente consulta).
 *   npm run nuvem
 *
 * Reaproveita a interface real (public/) e as MESMAS rotas de leitura do servidor (server/services.js e
 * server/routes/*.js), empacotadas para o navegador e rodando sobre SQLite em WebAssembly (sql.js).
 * Assim o dono vê exatamente as telas e os cálculos do sistema.
 */
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const DOCS = path.join(RAIZ, 'docs');
const lerArq = (...p) => fs.readFileSync(path.join(RAIZ, ...p), 'utf8');

// ---------- 1. empacota o servidor (CommonJS -> um arquivo para o navegador) ----------
const MODULOS = { services: 'server/services.js', 'routes/cadastros': 'server/routes/cadastros.js', 'routes/estoque': 'server/routes/estoque.js',
  'routes/os': 'server/routes/os.js', 'routes/vendas': 'server/routes/vendas.js', 'routes/financeiro': 'server/routes/financeiro.js' };
const FALSOS = { 'fast-xml-parser': 'function XMLParser(){ this.parse = function(){ throw new Error("Importar XML só no computador da loja"); }; }' };

function empacotar() {
  const defs = [];
  for (const [id, arq] of Object.entries(MODULOS)) {
    const src = lerArq(arq);
    for (const m of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const dep = m[1];
      if (dep.startsWith('.')) {
        const alvo = path.posix.normalize(path.posix.join(path.posix.dirname(id), dep)).replace(/\.js$/, '');
        if (!MODULOS[alvo]) throw new Error(`${arq} usa ${dep}, que não está no pacote do navegador`);
      } else if (!FALSOS[dep]) throw new Error(`${arq} usa o módulo "${dep}", sem substituto no navegador`);
    }
    defs.push(`${JSON.stringify(id)}: function(module, exports, require){\n${src}\n}`);
  }
  const schema = lerArq('server/db.js').match(/const SCHEMA = `([\s\S]*?)`;/);
  if (!schema) throw new Error('Não achei o SCHEMA em server/db.js');
  return `(function(){
'use strict';
var FALSOS = { 'fast-xml-parser': { XMLParser: ${FALSOS['fast-xml-parser']} } };
var defs = {\n${defs.join(',\n')}\n};
var cache = {};
function dirname(id){ var i = id.lastIndexOf('/'); return i < 0 ? '' : id.slice(0, i); }
function resolver(de, dep){
  var partes = (dirname(de) ? dirname(de).split('/') : []).concat(dep.split('/')), out = [];
  partes.forEach(function(p){ if (p === '..') out.pop(); else if (p !== '.' && p) out.push(p); });
  return out.join('/').replace(/\\.js$/, '');
}
function load(id){
  if (cache[id]) return cache[id].exports;
  var mod = cache[id] = { exports: {} };
  defs[id].call(mod.exports, mod, mod.exports, function(dep){ return dep.charAt(0) === '.' ? load(resolver(id, dep)) : FALSOS[dep]; });
  return mod.exports;
}
window.__nuvemServidor = { load: load, SCHEMA: ${JSON.stringify(schema[1])} };
})();\n`;
}

// ---------- 2. monta docs/ ----------
function copiar(de, para) {
  fs.mkdirSync(para, { recursive: true });
  for (const f of fs.readdirSync(de, { withFileTypes: true })) {
    const a = path.join(de, f.name), b = path.join(para, f.name);
    f.isDirectory() ? copiar(a, b) : fs.copyFileSync(a, b);
  }
}

fs.rmSync(DOCS, { recursive: true, force: true });
copiar(path.join(RAIZ, 'public'), DOCS);

// o GitHub Pages serve num subcaminho (/gelo-frio/): caminhos absolutos viram relativos
let html = fs.readFileSync(path.join(DOCS, 'index.html'), 'utf8');
html = html.replace('href="/css/app.css"', 'href="css/app.css"')
  .replace('<script type="module" src="/js/main.js"></script>',
    '<script src="nuvem/sql-wasm.js"></script>\n<script src="nuvem/servidor.js"></script>\n<script src="nuvem/nuvem.js"></script>\n<script type="module" src="js/main.js"></script>')
  .replace('<title>FrioGest</title>', '<title>FrioGest — Consulta</title>\n<meta name="robots" content="noindex">');
if (html.includes('"/js/') || html.includes('"/css/')) throw new Error('Sobrou caminho absoluto no index.html');
// número da versão nos arquivos: o navegador não usa cópia antiga guardada
const V = Date.now().toString(36);
html = html.replace(/src="(nuvem\/[^"]+|js\/main\.js)"/g, (m, f) => `src="${f}?v=${V}"`);
fs.writeFileSync(path.join(DOCS, 'index.html'), html);
const css = path.join(DOCS, 'css', 'app.css');
fs.writeFileSync(css, fs.readFileSync(css, 'utf8').replace(/url\(\/fonts\//g, 'url(../fonts/'));

const N = path.join(DOCS, 'nuvem');
fs.mkdirSync(N, { recursive: true });
const sqljs = path.join(RAIZ, 'node_modules', 'sql.js', 'dist');
fs.copyFileSync(path.join(sqljs, 'sql-wasm.js'), path.join(N, 'sql-wasm.js'));
fs.copyFileSync(path.join(sqljs, 'sql-wasm.wasm'), path.join(N, 'sql-wasm.wasm'));
fs.copyFileSync(path.join(__dirname, 'nuvem', 'nuvem.js'), path.join(N, 'nuvem.js'));
fs.writeFileSync(path.join(N, 'servidor.js'), empacotar());
fs.writeFileSync(path.join(N, 'sw.js'), fs.readFileSync(path.join(__dirname, 'nuvem', 'sw.js'), 'utf8').replace('__V__', V));
fs.writeFileSync(path.join(DOCS, 'sw.js'), "importScripts('nuvem/sw.js');");
fs.copyFileSync(path.join(RAIZ, 'aviso.json'), path.join(DOCS, 'aviso.json'));
fs.writeFileSync(path.join(DOCS, '.nojekyll'), '');

const kb = d => { let t = 0; (function w(x) { for (const f of fs.readdirSync(x, { withFileTypes: true })) f.isDirectory() ? w(path.join(x, f.name)) : t += fs.statSync(path.join(x, f.name)).size; })(d); return Math.round(t / 1024); };
console.log(`docs/ gerado (${kb(DOCS)} KB). Suba na main para o GitHub Pages atualizar.`);
