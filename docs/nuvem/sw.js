'use strict';
// Service worker da consulta do dono: guarda a "casca" do app (telas, estilos, ícones) para abrir na hora
// e funcionar com sinal ruim. Os DADOS da loja nunca passam por aqui: vêm direto do Supabase, sempre ao vivo.
const CACHE = 'friogest-mxp1c0je';
const TEMPO_REDE = 4000;   // se a internet demorar mais que isso, usa a cópia guardada

self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('friogest-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;   // Supabase e qualquer outro site: direto na rede
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const guardada = await cache.match(req, { ignoreSearch: false });
    const rede = fetch(req).then(r => { if (r.ok) cache.put(req, r.clone()); return r; });
    if (!guardada) return rede.catch(() => new Response('Sem conexão com a internet.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
    // rede primeiro (sempre a versão mais nova); se demorar ou cair, a cópia guardada
    return Promise.race([rede, new Promise(res => setTimeout(() => res(guardada), TEMPO_REDE))]).catch(() => guardada);
  })());
});
