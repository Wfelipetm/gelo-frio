// Aviso de pendência: aparece ao entrar no sistema e só some com "Estou ciente".
// O texto vem de aviso.json (GitHub Pages): para ligar, trocar o texto ou desligar basta editar esse arquivo e subir — sem versão nova do programa.
// Sem internet ou sem o arquivo, nada aparece (nunca trava o uso da loja).
import { esc } from './core.js';

const URL_AVISO = 'https://wfelipetm.github.io/gelo-frio/aviso.json';
const CHAVE = 'fg_aviso_ciente';

async function buscar() {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(URL_AVISO + '?t=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
    return r.ok ? await r.json() : null;
  } catch { return null; } finally { clearTimeout(t); }
}

export async function avisoPendencia() {
  const a = await buscar();
  if (!a || !a.ativo || !a.mensagem) return;
  const id = String(a.id || a.mensagem);
  try { if (sessionStorage.getItem(CHAVE) === id) return; } catch { /* sem sessionStorage: mostra */ }
  if (document.getElementById('aviso-pend')) return;
  const st = document.createElement('style');
  st.textContent = '#aviso-pend{position:fixed;inset:0;z-index:100000;background:rgba(8,20,40,.72);backdrop-filter:blur(3px);display:grid;place-items:center;padding:20px}'
    + '#aviso-pend .ap{background:#fff;color:#0f1f33;border-radius:18px;max-width:460px;width:100%;padding:28px 26px 22px;box-shadow:0 24px 70px rgba(0,0,0,.45);font:15px/1.55 Inter,system-ui,sans-serif}'
    + '#aviso-pend .ap h2{margin:0 0 4px;font-size:20px;letter-spacing:-.4px;color:#b45309}'
    + '#aviso-pend .ap p{margin:10px 0;color:#33475f;white-space:pre-line}'
    + '#aviso-pend .ap .ct{margin-top:12px;padding:10px 12px;background:#fff7e6;border:1px solid #f3d9a4;border-radius:10px;font-size:14px;color:#7a4a05}'
    + '#aviso-pend .ap button{margin-top:18px;width:100%;height:50px;border:0;border-radius:12px;background:#1a5fd0;color:#fff;font:700 16px Inter,system-ui,sans-serif;cursor:pointer}';
  document.head.appendChild(st);
  const ov = document.createElement('div');
  ov.id = 'aviso-pend';
  ov.setAttribute('role', 'alertdialog'); ov.setAttribute('aria-modal', 'true');
  ov.innerHTML = `<div class="ap"><h2>${esc(a.titulo || 'Pendência de pagamento')}</h2><p>${esc(a.mensagem)}</p>${a.contato ? `<div class="ct">${esc(a.contato)}</div>` : ''}<button type="button" id="aviso-ok">Estou ciente</button></div>`;
  document.body.appendChild(ov);
  ov.addEventListener('keydown', e => { if (e.key === 'Escape') e.preventDefault(); });
  const ok = document.getElementById('aviso-ok');
  ok.focus();
  ok.onclick = () => { try { sessionStorage.setItem(CHAVE, id); } catch { /* ignora */ } ov.remove(); st.remove(); };
}
