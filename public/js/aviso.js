// Aviso de pendência financeira: aparece ao entrar no sistema e só some com "Estou ciente".
// Os dados (itens, valores, vencimentos, forma de pagamento) vêm de aviso.json (GitHub Pages): para ligar, mudar valores ou desligar
// basta editar esse arquivo e subir — sem versão nova do programa. Sem internet ou sem o arquivo, nada aparece (nunca trava a loja).
import { esc, api } from './core.js';

const URL_AVISO = 'https://wfelipetm.github.io/gelo-frio/aviso.json';
const CHAVE = 'fg_aviso_ciente';
const brl = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dataBr = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const diasAtraso = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); if (!m) return 0; const h = new Date(); h.setHours(0, 0, 0, 0); return Math.floor((h - new Date(+m[1], +m[2] - 1, +m[3])) / 864e5); };

async function buscar() {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(URL_AVISO + '?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
    return r.ok ? await r.json() : null;
  } catch { return null; } finally { clearTimeout(t); }
}

const CSS = `
#aviso-pend{position:fixed;inset:0;z-index:100000;background:rgba(8,20,40,.74);backdrop-filter:blur(3px);display:grid;place-items:center;padding:16px;overflow:auto}
#aviso-pend .ap{background:#fff;color:#0f1f33;border-radius:18px;max-width:540px;width:100%;box-shadow:0 24px 70px rgba(0,0,0,.45);font:14.5px/1.5 Inter,system-ui,sans-serif;overflow:hidden;margin:auto}
#aviso-pend .hd{display:flex;gap:14px;align-items:center;padding:22px 24px;background:linear-gradient(135deg,#0a2540,#0b4f9c);color:#fff}
#aviso-pend .hd i{width:46px;height:46px;border-radius:13px;background:rgba(255,255,255,.14);display:grid;place-items:center;flex-shrink:0}
#aviso-pend .hd h2{margin:0;font-size:19px;letter-spacing:-.3px}
#aviso-pend .hd p{margin:2px 0 0;font-size:13px;color:#b9cae4}
#aviso-pend .bd{padding:20px 24px 22px}
#aviso-pend .msg{margin:0 0 16px;color:#33475f;white-space:pre-line}
#aviso-pend .res{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;background:#fff4f2;border:1px solid #f6cfc8;border-radius:14px;padding:14px 16px;margin-bottom:16px}
#aviso-pend .res small{display:block;color:#8a3b2e;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.4px}
#aviso-pend .res b{font-size:28px;letter-spacing:-.8px;color:#b42318;line-height:1.15}
#aviso-pend .tag{font-size:12.5px;font-weight:700;padding:5px 11px;border-radius:999px;background:#b42318;color:#fff;white-space:nowrap}
#aviso-pend .tag.ok{background:#b45309}
#aviso-pend h3{margin:0 0 8px;font-size:12px;text-transform:uppercase;letter-spacing:.5px;color:#5b6d85}
#aviso-pend .it{display:grid;grid-template-columns:1fr auto;gap:2px 14px;padding:10px 0;border-bottom:1px solid #e8eef6}
#aviso-pend .it .d{font-weight:600}#aviso-pend .it .v{font-weight:700;text-align:right;font-variant-numeric:tabular-nums}
#aviso-pend .it .m{grid-column:1;font-size:12.5px;color:#6a7c93}#aviso-pend .it .m.at{color:#b42318;font-weight:600}
#aviso-pend .tot{display:flex;justify-content:space-between;padding:12px 0 2px;font-weight:700;font-size:15.5px}
#aviso-pend .pg{margin-top:16px;border:1px solid #dbe6f6;background:#f5f9ff;border-radius:12px;padding:12px 14px;font-size:13.5px;color:#23364d}
#aviso-pend .pg div+div{margin-top:4px}#aviso-pend .pg b{color:#0f1f33}
#aviso-pend .pg .pix{font-family:ui-monospace,Consolas,monospace;word-break:break-all;user-select:all}
#aviso-pend .ob{margin-top:12px;font-size:12.5px;color:#6a7c93}
#aviso-pend button.ok{margin-top:18px;width:100%;height:50px;border:0;border-radius:12px;background:#1a5fd0;color:#fff;font:700 16px Inter,system-ui,sans-serif;cursor:pointer}
#aviso-pend button.ok:hover{background:#174fb0}
@media (max-width:520px){#aviso-pend .hd{padding:18px}#aviso-pend .bd{padding:16px 18px 18px}#aviso-pend .res b{font-size:25px}}`;

const ICONE = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 7v6"/><path d="M12 17h.01"/></svg>';

export async function avisoPendencia() {
  const a = await buscar();
  if (!a || !a.ativo) return;
  // a dívida vem do próprio Financeiro da loja: contas a pagar VENCIDAS e em aberto cuja descrição tem o filtro (padrão: "sistema").
  // Quando a conta for baixada (paga), o aviso some sozinho.
  let itens = [];
  try { itens = (await api('/lancamentos?tipo=pagar&situacao=vencidos&q=' + encodeURIComponent(a.filtro || 'sistema'))).map(l => ({ descricao: l.descricao, vencimento: l.vencimento, valor: l.valor })); } catch { return; }
  if (!itens.length) return;
  const id = String(a.id || a.mensagem || JSON.stringify(itens));
  try { if (sessionStorage.getItem(CHAVE) === id) return; } catch { /* sem sessionStorage: mostra */ }
  if (document.getElementById('aviso-pend')) return;

  const total = a.total != null ? Number(a.total) : itens.reduce((s, i) => s + Number(i.valor || 0), 0);
  const atraso = Math.max(0, ...itens.map(i => diasAtraso(i.vencimento)));
  const etiqueta = itens.length ? (atraso > 0 ? `<span class="tag">Em atraso há ${atraso} dia${atraso > 1 ? 's' : ''}</span>` : '<span class="tag ok">A vencer</span>') : '';
  const linhas = itens.map(i => { const d = diasAtraso(i.vencimento); return `<div class="it"><span class="d">${esc(i.descricao || '')}</span><span class="v">${brl(i.valor)}</span><span class="m ${d > 0 ? 'at' : ''}">${i.vencimento ? 'Vencimento: ' + dataBr(i.vencimento) + (d > 0 ? ` · ${d} dia${d > 1 ? 's' : ''} em atraso` : '') : ''}</span></div>`; }).join('');
  const pg = a.pagamento || {};
  const pgHtml = (pg.pix || pg.favorecido || a.contato) ? `<div class="pg"><h3 style="margin-bottom:6px">Como regularizar</h3>${pg.favorecido ? `<div>Favorecido: <b>${esc(pg.favorecido)}</b></div>` : ''}${pg.pix ? `<div>Chave PIX${pg.tipo_pix ? ' (' + esc(pg.tipo_pix) + ')' : ''}: <b class="pix">${esc(pg.pix)}</b></div>` : ''}${a.contato ? `<div>Contato: <b>${esc(a.contato)}</b></div>` : ''}</div>` : '';

  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.appendChild(st);
  const ov = document.createElement('div');
  ov.id = 'aviso-pend';
  ov.setAttribute('role', 'alertdialog'); ov.setAttribute('aria-modal', 'true');
  ov.innerHTML = `<div class="ap"><div class="hd"><i>${ICONE}</i><div><h2>${esc(a.titulo || 'Pendência financeira')}</h2><p>${esc(a.subtitulo || 'Sistema FrioGest')}</p></div></div>
    <div class="bd">${a.mensagem ? `<p class="msg">${esc(a.mensagem)}</p>` : ''}
    ${itens.length ? `<div class="res"><div><small>Valor vencido</small><b>${brl(total)}</b></div>${etiqueta}</div><h3>Detalhamento</h3>${linhas}${itens.length > 1 ? `<div class="tot"><span>Total</span><span>${brl(total)}</span></div>` : ''}` : ''}
    ${pgHtml}${a.observacao ? `<p class="ob">${esc(a.observacao)}</p>` : ''}
    <button type="button" class="ok" id="aviso-ok">Estou ciente</button></div></div>`;
  document.body.appendChild(ov);
  ov.addEventListener('keydown', e => { if (e.key === 'Escape') e.preventDefault(); });
  const ok = document.getElementById('aviso-ok');
  ok.focus();
  ok.onclick = () => { try { sessionStorage.setItem(CHAVE, id); } catch { /* ignora */ } ov.remove(); st.remove(); };
}
