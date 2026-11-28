// Bone Census client script: chart, table filters, list search, correction form.
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const API = document.body.dataset.api || '', SITEKEY = document.body.dataset.turnstile || '';
// Turnstile (bot check) loads only when someone opens the correction form.
let tsReady = null;
const loadTurnstile = () => tsReady ||= new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true; s.onload = () => ok(window.turnstile); s.onerror = no; document.head.appendChild(s); });
const toast = msg => { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 5000); };

// ---------- home chart ----------
if (window.LOTS && $('#chart')) {
  const LOTS = window.LOTS, box = $('#chart'), tip = $('#tip');
  const money = n => '$' + Math.round(n).toLocaleString('en-US');
  const short = n => n >= 1e6 ? '$' + (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.?0+$/, '') + 'M' : '$' + Math.round(n / 1e3) + 'k';
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fdate = iso => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${M[m - 1]} ${y}`; };
  const yf = iso => { const [y, m, d] = iso.split('-').map(Number); return y + (m - 1) / 12 + (d - 1) / 365; };
  const failed = o => ['Unsold', 'Withdrawn', 'Pre-empted', 'Sold, later voided'].includes(o);
  const top = [...LOTS].filter(l => l.o === 'Sold' && l.p).sort((a, b) => b.p - a.p).slice(0, 6).map(l => l.n);
  function draw() {
    const W = Math.max(320, box.clientWidth), narrow = W < 620;
    const H = narrow ? 340 : 470, m = { l: narrow ? 44 : 56, r: narrow ? 30 : 44, t: 26, b: 74 };
    const x0 = 1996.5, x1 = new Date().getFullYear() + 1.6, y0 = Math.log10(6e4), y1 = Math.log10(7e7);
    const X = v => m.l + (v - x0) / (x1 - x0) * (W - m.l - m.r);
    const Y = p => m.t + (1 - (Math.log10(Math.max(p, 6e4)) - y0) / (y1 - y0)) * (H - m.t - m.b);
    const laneY = H - m.b + 34;
    let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`;
    for (const p of [1e5, 1e6, 1e7, 5e7]) s += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${Y(p)}" y2="${Y(p)}"/><text x="${m.l - 8}" y="${Y(p) + 4}" text-anchor="end">${short(p)}</text>`;
    s += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${laneY}" y2="${laneY}" stroke-dasharray="2 4"/><text x="${m.l - 8}" y="${laneY + 4}" text-anchor="end">none</text>`;
    for (let y = 2000; y <= 2025; y += (narrow ? 10 : 5)) s += `<text x="${X(y)}" y="${H - 6}" text-anchor="middle">${y}</text>`;
    const seen = {}, placed = [];
    LOTS.forEach((l, i) => {
      const priced = l.o === 'Sold' && l.p, col = l.per === 'J' ? 'var(--jur)' : 'var(--cre)';
      let cx = X(yf(l.d)), cy, a;
      if (priced) { cy = Y(l.p); a = `fill="${col}" stroke="var(--bg)" stroke-width="1.5"`; }
      else { const k = Math.round(cx / 9); seen[k] = (seen[k] || 0) + 1; cy = laneY - (seen[k] - 1) * 9; a = failed(l.o) ? `fill="var(--bg)" stroke="var(--ink)" stroke-width="1.5"` : `fill="var(--line)" stroke="var(--bg)" stroke-width="1"`; }
      s += `<circle class="dot" tabindex="0" data-i="${i}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${priced ? 5.5 : 4}" ${a}/>`;
      if (priced && top.includes(l.n) && !(narrow && top.indexOf(l.n) > 2)) {
        const name = l.n.split(/[:,(]/)[0].replace(/^['"‘]|['"’]$/g, '').trim().slice(0, 22);
        const end = cx > W - 140, w = name.length * 7.4 + 12, bx = end ? [cx - w, cx] : [cx, cx + w];
        if (!placed.some(q => bx[0] < q[1] && bx[1] > q[0] && Math.abs(q[2] - cy) < 15)) { placed.push([bx[0], bx[1], cy]); s += `<text class="lab" x="${cx + (end ? -9 : 9)}" y="${cy + 4}" text-anchor="${end ? 'end' : 'start'}">${esc(name)}</text>`; }
      }
    });
    box.innerHTML = s + '</svg>';
  }
  const show = el => {
    const l = LOTS[+el.dataset.i];
    tip.innerHTML = `<b>${esc(l.n)}</b><br>${esc(l.t)}<br>${esc(l.h)}, ${fdate(l.d)}<br>${l.o === 'Sold' ? (l.p ? money(l.p) : 'Sold, price not published') : l.o === 'Unknown' ? 'Result not published' : esc(l.o)}`;
    tip.hidden = false;
    const r = el.getBoundingClientRect(), tw = tip.offsetWidth;
    tip.style.left = Math.min(innerWidth - tw - 8, Math.max(8, r.left + r.width / 2 - tw / 2)) + 'px';
    tip.style.top = Math.max(8, r.top - tip.offsetHeight - 10) + 'px';
  };
  box.addEventListener('mouseover', e => e.target.matches('.dot') && show(e.target));
  box.addEventListener('focusin', e => e.target.matches('.dot') && show(e.target));
  box.addEventListener('mouseout', () => tip.hidden = true);
  box.addEventListener('focusout', () => tip.hidden = true);
  const go = e => { if (e.target.matches('.dot') && (e.type === 'click' || e.key === 'Enter')) location.href = LOTS[+e.target.dataset.i].u; };
  box.addEventListener('click', go); box.addEventListener('keydown', go);
  let lastW = 0; new ResizeObserver(() => { const w = box.clientWidth; if (w && Math.abs(w - lastW) > 4) { lastW = w; draw(); } }).observe(box);
  draw();
}

// ---------- sales table ----------
if ($('#sales')) {
  const tb = $('#sales tbody'), rows = $$('tr', tb), st = { o: 'all', k: 'all', q: '', sort: 'd', dir: -1 };
  const apply = () => {
    let n = 0;
    rows.forEach(r => { const ok = (st.o === 'all' || r.dataset.o === st.o) && (st.k === 'all' || r.dataset.k === st.k) && (!st.q || r.dataset.q.includes(st.q)); r.hidden = !ok; n += ok; });
    $('#count').textContent = `${n} of ${rows.length} sales shown.`;
  };
  const seg = (id, key) => $(id).addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; $$('button', $(id)).forEach(x => x.setAttribute('aria-pressed', x === b)); st[key] = b.dataset.v; apply(); });
  seg('#f-outcome', 'o'); seg('#f-type', 'k');
  $('#q').addEventListener('input', e => { st.q = e.target.value.trim().toLowerCase(); apply(); });
  $$('th button[data-sort]').forEach(b => b.addEventListener('click', () => {
    st.dir = st.sort === b.dataset.sort ? -st.dir : -1; st.sort = b.dataset.sort;
    rows.sort((a, c) => st.sort === 'p' ? st.dir * (a.dataset.p - c.dataset.p) : st.dir * (a.dataset.d < c.dataset.d ? -1 : 1)).forEach(r => tb.appendChild(r));
  }));
  tb.addEventListener('click', e => { if (e.target.closest('a')) return; const r = e.target.closest('tr[data-href]'); if (r) location.href = r.dataset.href; });
  apply();
}

// ---------- list search (specimens, map) ----------
if ($('#lq')) $('#lq').addEventListener('input', e => { const q = e.target.value.trim().toLowerCase(); $$('#lst li[data-q]').forEach(li => li.hidden = q && !li.dataset.q.includes(q)); });

// ---------- newsletter ----------
if ($('#nl-form')) $('#nl-form').addEventListener('submit', e => {
  e.preventDefault(); const v = $('#nl-email').value.trim(), m = $('#nl-msg'); m.hidden = false;
  m.textContent = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? 'Sign-up is not connected yet in this preview. Nothing was stored.' : 'That does not look like an email address.';
});

// ---------- correction form ----------
document.addEventListener('click', e => {
  const b = e.target.closest('button.fix'); if (!b) return;
  const d = $('#fixbox'), x = b.dataset;
  d.innerHTML = `<form class="composer" method="dialog" novalidate>
    <div><span class="mono">${esc(x.label)}</span><div style="font-size:1.05rem;margin-top:4px">${x.old ? 'Currently: ' + esc(x.old) : 'Nothing recorded yet.'}</div></div>
    <div class="field"><label for="fx-v">What should it say?</label><input class="input" id="fx-v" required></div>
    <div class="two">
      <div class="field"><label for="fx-s">Link to a source</label><input class="input" id="fx-s" type="url" placeholder="https://"></div>
      <div class="field"><label for="fx-n">Or how you know it first-hand</label><input class="input" id="fx-n"></div>
    </div>
    <fieldset class="field"><legend>Your interest in this specimen or organisation</legend><div class="radios">
      <label><input type="radio" name="fx-i" value="none" checked> None</label>
      <label><input type="radio" name="fx-i" value="worked_on"> I worked on it, or work for the organisation</label>
      <label><input type="radio" name="fx-i" value="financial"> I own, am selling, am bidding on, or otherwise stand to gain or lose money</label>
    </div></fieldset>
    <div class="two">
      <div class="field"><label for="fx-d">Your name, for the editor (optional)</label><input class="input" id="fx-d" maxlength="60"></div>
      <div class="field"><label for="fx-e">Email (optional, never shown; needed for a first-hand account)</label><input class="input" id="fx-e" type="email"></div>
    </div>
    <p class="rule">Corrections are shown as "Anonymous" until sign-in opens. Your declared interest is shown beside the correction. Every correction waits for an editor before it changes the record.</p>
    <div id="fx-ts"></div>
    <p class="err" id="fx-err" hidden></p>
    <div class="actions"><button class="btn" id="fx-go" type="submit">Send correction</button><button class="btn ghost" type="button" id="fx-x">Cancel</button></div>
  </form>`;
  d.showModal();
  $('#fx-x').onclick = () => d.close();
  let tsToken = '', tsId = null;
  if (API && SITEKEY) loadTurnstile().then(t => { tsId = t.render('#fx-ts', { sitekey: SITEKEY, callback: v => tsToken = v, 'expired-callback': () => tsToken = '' }); }).catch(() => {});
  $('form', d).onsubmit = async ev => {
    ev.preventDefault();
    const v = $('#fx-v').value.trim(), s = $('#fx-s').value.trim(), n = $('#fx-n').value.trim(), err = $('#fx-err');
    const em = $('#fx-e').value.trim(), it = $('input[name=fx-i]:checked').value;
    const bad = !v ? 'Say what it should be.' : (!s && !n) ? 'Give a source link, or say how you know.' : (s && !/^https?:\/\//.test(s)) ? 'The source should be a web link.'
      : (!s && it !== 'worked_on') ? 'Without a source link, only people who worked on it can send a first-hand account.' : (!s && !em) ? 'A first-hand account needs an email address so an editor can follow up. It is never shown.'
      : /^[=+@]/.test(v) ? 'Please do not start the value with =, + or @.' : '';
    err.hidden = !bad; err.textContent = bad; if (bad) return;
    if (!API) { d.close(); toast('This preview is not connected to the record yet. Nothing was sent.'); return; }
    if (SITEKEY && !tsToken) { err.hidden = false; err.textContent = 'Wait for the check below to finish, then send again.'; return; }
    $('#fx-go').disabled = true;
    try {
      const r = await fetch(API.replace(/\/$/, '') + '/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tab: x.tab, record_id: x.id, field: x.field, new_value: v, source_url: s, note: n, email: em, display: $('#fx-d').value.trim(), interest_type: it, kind: s ? 'sourced' : 'first_hand', turnstile_token: tsToken }) });
      const j = await r.json();
      if (!j.ok) { $('#fx-go').disabled = false; err.hidden = false; err.textContent = j.error || 'Not accepted.'; tsToken = ''; if (window.turnstile && tsId !== null) window.turnstile.reset(tsId); return; }
      d.close(); toast(j.note || (j.visibility === 'held' ? 'Received. An editor will review it before it appears.' : 'Received. It is listed on the Corrections page and waits for an editor.'));
    } catch { $('#fx-go').disabled = false; err.hidden = false; err.textContent = 'Could not send. Try again in a minute.'; }
  };
});
