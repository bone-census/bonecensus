// Bone Census static site generator. No dependencies.
//   node build.mjs                 builds dist/ from data/*.json, written by tools/export_sheet.mjs (the Sheet)
//                                  or tools/export_snapshot.py (a workbook copy of the Sheet)
//   API_URL=...  TURNSTILE_SITEKEY=...   connect the correction form to the inbox Worker
//   REQUIRE_DASHBOARD=1            fail if the Sheet's Dashboard values are missing (set in CI)
// Every page is generated from the Sheet's public rows. Nothing is hand-written per record.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'dist');
const API_URL = process.env.API_URL || '';
const TURNSTILE_SITEKEY = process.env.TURNSTILE_SITEKEY || '';
const SITE = { name: 'Bone Census', licence: 'CC BY-NC 4.0' };
const TABS = ['Sales', 'Specimens', 'Custody', 'Entities', 'Relationships', 'Grants', 'Calendar', 'Wanted', 'Changes', 'Claims'];

// ---------- load ----------
const load = tab => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', tab + '.json'), 'utf8')).rows;
const D = {};
for (const t of TABS) D[t] = load(t);

// ---------- helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n == null || n === '' || isNaN(n)) ? '' : '$' + Math.round(Number(n)).toLocaleString('en-US');
const short = n => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? '$' + (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : '$' + Math.round(n / 1e3) + 'k';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fdate = v => { const s = String(v ?? ''); const [y, m, d] = s.split('-').map(Number); return !y ? s : d ? `${d} ${MONTHS[m - 1]} ${y}` : m ? `${MONTHS[m - 1]} ${y}` : String(y); };
const url = s => { const m = String(s ?? '').match(/https?:\/\/[^\s)]+/); return m ? m[0] : ''; };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const slug = id => String(id).replace(/^specimen-/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
const failed = o => ['Unsold', 'Withdrawn', 'Pre-empted', 'Sold, later voided'].includes(o);
const isTrue = v => String(v).toUpperCase() === 'TRUE';
const JUR = /Allosaur|Stegosaur|Diplodoc|Dryosaur|Camptosaur|Apatosaur|Suuwassea|Ornitholestes|Ceratosaur|Dubreuillosaur|Kaatedocus|Barosaur|Galeamopus|Brachiosaur|Camarasaur|Archaeopteryx/;
const chip = c => c ? `<span class="chip ${esc(c)}">${esc(c)}</span>` : '';
const srcLinks = r => ['source_1', 'source_2', 'source_3'].map(k => url(r[k])).filter(Boolean).map(u => `<a href="${esc(u)}" rel="noopener">${esc(host(u))}</a>`).join(' · ');
const by = (arr, k) => { const m = new Map(); for (const r of arr) { if (r[k] == null || r[k] === '') continue; if (!m.has(r[k])) m.set(r[k], []); m.get(r[k]).push(r); } return m; };

// ---------- index the data ----------
const E = new Map(D.Entities.map(e => [e.entity_id, e]));
const S = new Map(D.Specimens.map(s => [s.specimen_id, s]));
const salesBySpec = by(D.Sales, 'specimen_id'), custBySpec = by(D.Custody, 'specimen_id');
const relFrom = by(D.Relationships, 'from_id'), relTo = by(D.Relationships, 'to_id');
const grantsByFunder = by(D.Grants, 'funder_id'), grantsByRecipient = by(D.Grants, 'recipient_id'), grantsByPi = by(D.Grants, 'pi_id');
const salesByHouse = by(D.Sales, 'house_id'), salesByBuyer = by(D.Sales, 'buyer_id'), heldBy = by(D.Specimens, 'holder_id');
const degree = id => (relFrom.get(id)?.length || 0) + (relTo.get(id)?.length || 0);
const specName = s => s.name || s.taxon || s.specimen_id;
// What counts as a lot is decided in the Sheet (Sales.in_scope), not here.
const lots = D.Sales.filter(r => r.channel === 'auction' && isTrue(r.in_scope));
const sold = lots.filter(l => l.outcome === 'Sold'), didnt = lots.filter(l => failed(l.outcome)), unknown = lots.filter(l => l.outcome === 'Unknown');
const firstYear = Math.min(...lots.map(l => Number(String(l.date).slice(0, 4))));
const BUILT = new Date().toISOString().slice(0, 10);

// link to a record if it is published, else plain text
function ref(id, text, depth) {
  const p = '../'.repeat(depth);
  if (S.has(id)) return `<a href="${p}specimens/${slug(id)}/">${esc(text || specName(S.get(id)))}</a>`;
  if (E.has(id)) return `<a href="${p}who/${esc(id)}/">${esc(text || E.get(id).name)}</a>`;
  return esc(text || human(id));
}
// readable name for an id whose own record is not published
const human = id => !id ? '' : String(id).replace(/^specimen-/, '').split('-').map(w => /^(of|the|and|for|de|du|von|van|la|le)$/.test(w) ? w : w.length <= 3 && /^[a-z]+$/.test(w) && !/^(sue|stan|big|tom|ken|jim|bob|dan|ian|lee|ray|sam|joe|art|new|sir|max|leo|zoe|amy|eva|ann|kim|guy|des|rex)$/.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)).join(' ');

const houseRef = (r, depth) => E.has(r.house_id) ? ref(r.house_id, null, depth) : esc(/^private/i.test(r.house || '') ? 'Private sale' : r.house || '');

// ---------- page shell ----------
const NAV = [['sales/', 'Sales Index'], ['specimens/', 'Specimens'], ['map/', 'Map'], ['money/', 'Funding'], ['law/', 'Law'], ['open/', 'Open questions'], ['corrections/', 'Corrections']];
function page({ file, title, desc, nav, body, depth, script = '' }) {
  const p = '../'.repeat(depth);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}${title === SITE.name ? '' : ' · ' + SITE.name}</title>
<meta name="description" content="${esc(desc || '')}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=Inter:ital,opsz,wght@0,14..32,400..650;1,14..32,400&display=swap">
<link rel="stylesheet" href="${p}assets/site.css">
</head>
<body data-root="${p}" data-api="${esc(API_URL)}" data-turnstile="${esc(TURNSTILE_SITEKEY)}">
<div class="notice"><div class="wrap">PREVIEW BUILD · ${BUILT} · Data has not been through public verification. Do not cite.</div></div>
<header class="top"><div class="wrap">
  <a class="brand" href="${p || './'}">${SITE.name}</a>
  <nav aria-label="Main">${NAV.map(([h, t]) => `<a href="${p}${h}"${nav === h ? ' aria-current="page"' : ''}>${t}</a>`).join('')}</nav>
</div></header>
<main><div class="wrap">
${body}
</div></main>
<footer><div class="wrap">
  <p><b>Bone Census.</b> Contact <a href="mailto:contact@bonecensus.com">contact@bonecensus.com</a>. Its owners hold no financial interest in any fossil. If that changes, it will be listed here and on every record it touches. The index does not promote, rank or recommend any sale.</p>
  <p><b>What we record.</b> Facts and links to their sources. No catalogue text, no catalogue photographs. Private individuals appear only where already publicly reported, and can ask to be removed.</p>
  <p><a href="${p}about/">About and method</a> · <a href="${p}data/">Data files</a> · <a href="${p}privacy/">Privacy</a> · Data licence ${SITE.licence}</p>
</div></footer>
<div class="tip" id="tip" hidden></div>
<div class="toast" id="toast" role="status" hidden></div>
<dialog id="fixbox"></dialog>
${script}
<script src="${p}assets/site.js"></script>
</body>
</html>`;
  const f = path.join(OUT, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, html);
  pages++;
}
let pages = 0;
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'assets'), { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'assets'))) fs.copyFileSync(path.join(ROOT, 'assets', f), path.join(OUT, 'assets', f));

// one sourced, correctable fact
function fact(tab, id, field, label, value, row, depth, linkId) {
  const u = url(row.source_1);
  const shown = value == null || value === '' ? '<span class="fv empty">not recorded</span>' : `<span class="fv">${linkId ? ref(linkId, value, depth) : esc(value)}</span>`;
  return `<div class="frow"><span class="fl">${esc(label)}</span>${shown}<span class="meta">${value ? chip(row.confidence) : ''}${u && value ? `<a href="${esc(u)}" rel="noopener">${esc(host(u))}</a>` : ''}<button class="fix" data-tab="${tab}" data-id="${esc(id)}" data-field="${field}" data-label="${esc(label)}" data-old="${esc(value ?? '')}">${value ? 'Correct' : 'Add'}</button></span></div>`;
}

// ---------- home ----------
{
  const chartLots = lots.map(r => { const d = String(r.date); return { n: r.lot_title, t: r.taxon || '', h: r.house, d: d.length === 10 ? d : d.length === 7 ? d + '-15' : d + '-07-01', o: r.outcome, p: Number(r.price_premium_usd) || null, per: JUR.test(r.taxon || '') ? 'J' : 'K', u: S.has(r.specimen_id) ? `specimens/${slug(r.specimen_id)}/` : 'sales/' }; }).sort((a, b) => a.d < b.d ? -1 : 1);
  const cal = D.Calendar.filter(c => String(c.date) >= BUILT);
  const body = `
<div class="screen first stack">
  <h1>${lots.length} dinosaurs have gone to public auction since ${firstYear}. ${sold.length} sold. ${didnt.length} didn't. For ${unknown.length}, nobody published a result.</h1>
  <p class="lede">This is the record: every lot, price, museum, dig company, grant and law we can source, with the source attached. Where it is wrong, anyone can say so.</p>
  <div class="chart" id="chart" role="img" aria-label="Every public dinosaur auction lot since ${firstYear}, by date and price"></div>
  <div class="legend">
    <span><i style="background:var(--cre)"></i>Cretaceous animal</span>
    <span><i style="background:var(--jur)"></i>Jurassic animal</span>
    <span><i style="border:1.5px solid var(--ink)"></i>Didn't sell, withdrawn or pre-empted</span>
    <span><i style="background:var(--line)"></i>Result or price never published</span>
  </div>
  <p class="small">Each dot is one lot. Height is the price with buyer's premium, in US dollars at the time of sale, on a log scale. Click a dot to open its record.</p>
</div>
${cal.length ? `<div class="screen stack"><h2>Coming up.</h2><ul class="list">${cal.map(c => `<li>${ref(c.specimen_id, c.lot_title, 0) || esc(c.lot_title)}<em>${esc(fdate(c.date))}</em><small>${esc(c.house)} · estimate ${esc(c.currency)} ${Number(c.est_low_local).toLocaleString('en-US')} to ${Number(c.est_high_local).toLocaleString('en-US')} · <a href="${esc(url(c.source_1))}" rel="noopener">${esc(host(url(c.source_1)))}</a></small></li>`).join('')}</ul><p class="small">Listed because it is announced, not because we recommend it. Results are recorded the same way whether a lot sells or not.</p></div>` : ''}
<div class="screen stack">
  <h2>This record is wrong somewhere.</h2>
  <p class="lede">Probably a hammer price recorded as a premium price, or a skeleton that changed museums without a press release. If you know, open the record and press Correct. You will need a source, or a reason you'd know. You will not need an account.</p>
  <div><a class="btn" href="open/">See the ${D.Wanted.length} open questions</a></div>
</div>
<div class="screen stack">
  <h2>Ways in.</h2>
  <div class="ways">
    <a href="sales/"><strong>Sales Index</strong><em>${D.Sales.length} sales</em><span>Every lot, estimate, price and source since Sue.</span></a>
    <a href="specimens/"><strong>Specimens</strong><em>${D.Specimens.length} records</em><span>Where it was found, who dug it, who prepared it, who has it now.</span></a>
    <a href="map/"><strong>The Map</strong><em>${D.Entities.length} people and organisations</em><span>Who finds, prepares, sells, buys, studies and regulates, and who is connected to whom.</span></a>
    <a href="money/"><strong>Funding</strong><em>${D.Grants.length} grants</em><span>Who pays for the science, and how much.</span></a>
    <a href="law/"><strong>Law</strong><em>${D.Entities.filter(e => ['law', 'regulator'].includes(e.role_group)).length} rules and bodies</em><span>What can be dug, sold and exported, and where.</span></a>
  </div>
</div>
<div class="screen stack">
  <h2>Friday Census.</h2>
  <p class="lede">One email a week: what sold, what didn't, what moved, and what we got wrong and fixed.</p>
  <form class="inline" id="nl-form" novalidate>
    <input class="input" id="nl-email" type="email" placeholder="you@institution.org" aria-label="Email address" autocomplete="email">
    <button class="btn" type="submit">Subscribe</button>
  </form>
  <p class="okmsg" id="nl-msg" hidden></p>
</div>`;
  page({ file: 'index.html', title: SITE.name, desc: 'A sourced public record of the dinosaur fossil market and the people and institutions around it.', depth: 0, body, script: `<script>window.LOTS=${JSON.stringify(chartLots).replace(/</g, '\\u003c')}</script>` });
}

// ---------- sales index ----------
{
  const rows = [...D.Sales].sort((a, b) => String(a.date) < String(b.date) ? 1 : -1).map(r => {
    const p = Number(r.price_premium_usd) || 0, lo = Number(r.est_low_usd) || 0, hi = Number(r.est_high_usd) || 0;
    const est = lo && hi ? `${money(lo)} – ${money(hi)}` : lo ? `from ${money(lo)}` : hi ? `up to ${money(hi)}` : '';
    const vs = p && hi && r.outcome === 'Sold' ? (p > hi ? `${(p / hi).toFixed(1)}× high estimate` : p < lo ? 'below low estimate' : 'within estimate') : '';
    const u = url(r.source_1);
    const o = r.outcome === 'Sold' ? 'sold' : failed(r.outcome) ? 'failed' : r.outcome === 'Unknown' ? 'unknown' : 'other';
    return `<tr data-o="${o}" data-k="${/^Skeleton/.test(r.element || '') ? 'Skeleton' : 'Part'}" data-d="${esc(r.date)}" data-p="${p}" data-q="${esc([r.lot_title, r.taxon, r.house, r.buyer_public].join(' ').toLowerCase())}"${S.has(r.specimen_id) ? ` data-href="../specimens/${slug(r.specimen_id)}/"` : ''}>
<td class="num">${esc(fdate(r.date))}</td><td>${ref(r.specimen_id, r.lot_title, 1) || esc(r.lot_title)}<span class="tx">${esc(r.taxon || '')}</span><span class="sub">${esc(r.element || '')}${r.channel !== 'auction' ? ' · ' + esc(r.channel) : ''}</span></td>
<td>${houseRef(r, 1)}<span class="sub">${esc(r.city || '')}</span></td>
<td class="r num">${est}</td><td class="r num">${p ? money(p) : '<span class="nosale">—</span>'}</td><td>${vs}</td>
<td>${esc(r.outcome)}${r.buyer_public ? `<span class="sub">to ${esc(r.buyer_public)}</span>` : ''}</td><td>${chip(r.confidence)}</td><td>${u ? `<a class="src" href="${esc(u)}" rel="noopener">${esc(host(u))}</a>` : ''}</td></tr>`;
  }).join('\n');
  const total = sold.reduce((a, l) => a + (Number(l.price_premium_usd) || 0), 0);
  page({
    file: 'sales/index.html', title: 'Sales Index', nav: 'sales/', depth: 1, desc: 'Every public dinosaur sale we can source, with estimate, price, outcome and source.',
    body: `<div class="screen first stack">
  <h1>Sales Index</h1>
  <p class="lede">${D.Sales.length} sales since ${firstYear}. The ${sold.length} auction lots that sold with a published price total <b>${short(total)}</b>.</p>
  <div class="controls">
    <input class="input" id="q" type="search" placeholder="Search specimen, species, house or buyer" aria-label="Search the index">
    <div class="seg" id="f-outcome" role="group" aria-label="Filter by outcome"><button aria-pressed="true" data-v="all">All</button><button aria-pressed="false" data-v="sold">Sold</button><button aria-pressed="false" data-v="failed">Didn't sell</button><button aria-pressed="false" data-v="unknown">Unknown</button></div>
    <div class="seg" id="f-type" role="group" aria-label="Filter by type"><button aria-pressed="true" data-v="all">All</button><button aria-pressed="false" data-v="Skeleton">Skeletons</button><button aria-pressed="false" data-v="Part">Skulls and parts</button></div>
    <a class="btn ghost sm" href="../data/">Data files</a>
  </div>
  <div class="tablebox"><table id="sales"><thead><tr>
    <th><button data-sort="d">Date</button></th><th>Specimen</th><th>House</th><th class="r">Estimate, US$</th><th class="r"><button data-sort="p">Price with premium, US$</button></th><th>Against estimate</th><th>Outcome</th><th>Confidence</th><th>Source</th>
  </tr></thead><tbody>${rows}</tbody></table></div>
  <p class="small" id="count"></p>
  <p class="small">Prices are in US dollars at the time of sale and include buyer's premium where the house published it. "Didn't sell" includes bought-in, withdrawn and pre-empted lots. Unsold lots are under-reported, so the real failure rate is probably higher than this table shows.</p>
</div>`
  });
}

// ---------- specimens ----------
{
  const sorted = [...D.Specimens].sort((a, b) => specName(a).localeCompare(specName(b)));
  page({
    file: 'specimens/index.html', title: 'Specimens', nav: 'specimens/', depth: 1, desc: 'Notable dinosaur specimens: where found, who dug and prepared them, who holds them now.',
    body: `<div class="screen first stack"><h1>Specimens</h1>
<p class="lede">${D.Specimens.length} specimens. ${D.Specimens.filter(s => s.holder).length} have a current holder on record; ${salesBySpec.size} have been offered for sale.</p>
<div class="controls"><input class="input" id="lq" type="search" placeholder="Search name, species, formation or holder" aria-label="Search specimens"></div>
<ul class="list" id="lst">${sorted.map(s => `<li data-q="${esc([specName(s), s.taxon, s.formation, s.holder, s.catalogue_no].join(' ').toLowerCase())}"><a href="${slug(s.specimen_id)}/">${esc(specName(s))}</a><em>${salesBySpec.has(s.specimen_id) ? 'sold or offered' : esc(s.country || '')}</em><small>${esc([s.taxon, s.formation, s.holder && 'held by ' + s.holder].filter(Boolean).join(' · '))}</small></li>`).join('')}</ul></div>`
  });
  for (const s of D.Specimens) {
    const id = s.specimen_id, sales = salesBySpec.get(id) || [], cust = (custBySpec.get(id) || []).sort((a, b) => String(a.date) < String(b.date) ? -1 : 1);
    const rels = [...(relFrom.get(id) || []), ...(relTo.get(id) || [])];
    const F = (f, l, link) => fact('Specimens', id, f, l, s[f], s, 2, link && s[link]);
    const top = sales.filter(x => x.price_premium_usd).sort((a, b) => b.price_premium_usd - a.price_premium_usd)[0];
    page({
      file: `specimens/${slug(id)}/index.html`, title: specName(s), nav: 'specimens/', depth: 2, desc: `${specName(s)}: ${s.taxon || ''}. Sourced record.`,
      body: `<div class="screen first stack">
<a class="crumbs" href="../">← Specimens</a>
<h1>${esc(specName(s))}</h1>
<p class="lede">${esc([s.taxon, s.formation, s.country].filter(Boolean).join(' · '))}${top ? `. Sold for <b>${money(top.price_premium_usd)}</b> at ${esc(top.house)}, ${esc(fdate(top.date))}.` : ''}</p>
<div class="facts">
${F('catalogue_no', 'Catalogue number')}${F('taxon', 'Species')}${F('formation', 'Formation')}${F('locality', 'Locality')}${F('year_found', 'Year found')}${F('finder', 'Found by', 'finder_id')}${F('land_status', 'Land status')}${F('completeness', 'Completeness')}${F('preparer', 'Prepared by', 'preparer_id')}${F('mounter', 'Mounted by')}${F('holder', 'Held by', 'holder_id')}${F('acquisition', 'How acquired')}${F('legal_dispute', 'Legal dispute')}${F('publications', 'Publications')}
</div>
<p class="small">Sources for this record: ${srcLinks(s) || 'none recorded yet'}.</p>
</div>
${sales.length ? `<div class="screen stack"><h2>Sales.</h2><div class="tablebox"><table class="plain"><thead><tr><th>Date</th><th>House</th><th class="r">Estimate, US$</th><th class="r">Price with premium, US$</th><th>Outcome</th><th>Confidence</th><th>Source</th></tr></thead><tbody>${sales.map(r => `<tr><td class="num">${esc(fdate(r.date))}</td><td>${houseRef(r, 2)}<span class="sub">${esc(r.sale_name || '')}</span></td><td class="r num">${r.est_low_usd ? money(r.est_low_usd) + ' – ' + money(r.est_high_usd) : ''}</td><td class="r num">${money(r.price_premium_usd) || '—'}</td><td>${esc(r.outcome)}${r.buyer_public ? `<span class="sub">to ${esc(r.buyer_public)}</span>` : ''}</td><td>${chip(r.confidence)}</td><td>${srcLinks(r)}</td></tr>`).join('')}</tbody></table></div></div>` : ''}
${cust.length ? `<div class="screen stack"><h2>Custody.</h2><div class="log">${cust.map(c => `<div><time>${esc(fdate(c.date))}${c.date_end ? ' – ' + esc(fdate(c.date_end)) : ''}</time><span><b>${esc(c.event || '')}</b> ${c.holder ? '· ' + (ref(c.holder_id, c.holder, 2) || esc(c.holder)) : ''} ${chip(c.confidence)}<br><span class="small">${esc(c.detail || '')} ${url(c.source_1) ? `<a href="${esc(url(c.source_1))}" rel="noopener">${esc(host(url(c.source_1)))}</a>` : ''}</span></span></div>`).join('')}</div></div>` : ''}
${rels.length ? `<div class="screen stack"><h2>Connections.</h2>${relList(rels, id, 2)}</div>` : ''}`
    });
  }
}
function relList(rels, self, depth) {
  return `<ul class="list">${rels.map(r => { const other = r.from_id === self ? r.to_id : r.from_id; const dir = r.from_id === self ? r.type + ' →' : '← ' + r.type; const u = url(r.source_1);
    return `<li><span><span class="mono">${esc(dir.replace(/_/g, ' '))}</span> ${ref(other, null, depth) || esc(other)}</span><em>${esc(r.years || '')}</em><small>${esc(r.label || '')} ${chip(r.confidence)} ${u ? `<a href="${esc(u)}" rel="noopener">${esc(host(u))}</a>` : ''}</small></li>`; }).join('')}</ul>`;
}

// ---------- map and entity pages ----------
const SECTORS = [['owners', 'Ground and title', 'Landowners, tribes, agencies and others who control where digging happens.'], ['field', 'Finders and preparers', 'Dig companies, preparation labs, mount makers and studios.'], ['houses', 'Auction houses', 'Where specimens are offered in public.'], ['sale', 'Dealers and platforms', 'Private dealers, galleries and fractional platforms.'], ['buyers', 'Buyers and museums', 'Museums, foundations and publicly reported private buyers.'], ['intel', 'Science, press and law', 'Researchers, universities, funders, societies, journalists, laws and regulators.']];
{
  const bySector = by(D.Entities, 'map_sector');
  const types = {}; for (const r of D.Relationships) types[r.type] = (types[r.type] || 0) + 1;
  page({
    file: 'map/index.html', title: 'The Map', nav: 'map/', depth: 1, desc: 'Who finds, prepares, sells, buys, studies and regulates dinosaur fossils, and how they connect.',
    body: `<div class="screen first stack"><h1>The Map</h1>
<p class="lede">${D.Entities.length} people and organisations and ${D.Relationships.length} sourced connections between them, laid out in the order a dinosaur travels: out of the ground, through a lab, into a sale, to a buyer, with science and law around all of it.</p>
<div class="flow">${SECTORS.map(([k, t]) => `<a href="#${k}"><b>${t}</b><span>${(bySector.get(k) || []).length} listed</span></a>`).join('')}</div>
<div class="controls"><input class="input" id="lq" type="search" placeholder="Search a name, role or country" aria-label="Search the map"></div>
</div>
<div id="lst">
${SECTORS.map(([k, t, d]) => { const list = (bySector.get(k) || []).sort((a, b) => degree(b.entity_id) - degree(a.entity_id) || a.name.localeCompare(b.name));
      return `<div class="screen stack" id="${k}"><h2>${t}.</h2><p class="small">${d} Ordered by number of recorded connections.</p><ul class="list">${list.map(e => `<li data-q="${esc([e.name, e.role_group, e.role, e.country, e.region].join(' ').toLowerCase())}"><a href="../who/${esc(e.entity_id)}/">${esc(e.name)}</a><em>${degree(e.entity_id) || ''}${degree(e.entity_id) ? ' links' : ''}</em><small>${esc([e.role_group.replace(/_/g, ' '), e.country, (e.role || '').slice(0, 140)].filter(Boolean).join(' · '))}</small></li>`).join('')}</ul></div>`; }).join('')}
</div>
<div class="screen stack"><h2>What the lines mean.</h2><div class="stat">${Object.entries(types).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => `<div><b>${n}</b><span>${esc(t.replace(/_/g, ' '))}</span></div>`).join('')}</div></div>`
  });
  for (const e of D.Entities) {
    const id = e.entity_id, rels = [...(relFrom.get(id) || []), ...(relTo.get(id) || [])];
    const gf = grantsByFunder.get(id) || [], gr = [...(grantsByRecipient.get(id) || []), ...(grantsByPi.get(id) || [])];
    const hs = salesByHouse.get(id) || [], bs = salesByBuyer.get(id) || [], held = heldBy.get(id) || [];
    const F = (f, l) => fact('Entities', id, f, l, e[f], e, 2);
    const gtable = (g, who) => `<div class="tablebox"><table class="plain"><thead><tr><th>Years</th><th>${who}</th><th>Title</th><th class="r">Amount, US$</th><th>Source</th></tr></thead><tbody>${g.sort((a, b) => (b.amount_usd || 0) - (a.amount_usd || 0)).map(x => `<tr><td class="num">${esc(x.years || '')}</td><td>${who === 'Recipient' ? (ref(x.recipient_id, null, 2) || esc(x.recipient_id || '')) : (ref(x.funder_id, null, 2) || esc(x.funder_id))}<span class="sub">${esc(x.pi || '')}</span></td><td>${esc(x.title || '')}</td><td class="r num">${money(x.amount_usd)}</td><td>${url(x.source_1) ? `<a class="src" href="${esc(url(x.source_1))}" rel="noopener">${esc(host(url(x.source_1)))}</a>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
    const stable = list => `<ul class="list">${list.map(r => `<li>${ref(r.specimen_id, r.lot_title, 2) || esc(r.lot_title)}<em>${esc(fdate(r.date))}</em><small>${esc(r.outcome)}${r.price_premium_usd ? ' · ' + money(r.price_premium_usd) : ''} · ${esc(r.house)}</small></li>`).join('')}</ul>`;
    page({
      file: `who/${id}/index.html`, title: e.name, nav: 'map/', depth: 2, desc: `${e.name}: ${e.role || e.role_group}. Sourced record.`,
      body: `<div class="screen first stack">
<a class="crumbs" href="../../map/#${esc(e.map_sector)}">← The Map · ${esc((SECTORS.find(s => s[0] === e.map_sector) || [, ''])[1])}</a>
<h1>${esc(e.name)}</h1>
<p class="lede">${esc(e.role || '')}</p>
<div class="facts">${fact('Entities', id, 'role_group', 'Type', (e.role_group || '').replace(/_/g, ' '), e, 2)}${F('country', 'Country')}${F('region', 'Region')}${F('role', 'Role')}${F('website', 'Website')}</div>
<p class="small">Sources for this record: ${srcLinks(e) || 'none recorded yet'}.</p></div>
${hs.length ? `<div class="screen stack"><h2>Sales held here.</h2>${stable(hs)}</div>` : ''}
${bs.length ? `<div class="screen stack"><h2>Publicly reported purchases.</h2>${stable(bs)}</div>` : ''}
${held.length ? `<div class="screen stack"><h2>Specimens held.</h2><ul class="list">${held.map(s => `<li>${ref(s.specimen_id, null, 2)}<em>${esc(s.catalogue_no || '')}</em><small>${esc(s.taxon || '')}</small></li>`).join('')}</ul></div>` : ''}
${gf.length ? `<div class="screen stack"><h2>Grants made.</h2><p class="small">${gf.length} on record, ${short(gf.reduce((a, g) => a + (Number(g.amount_usd) || 0), 0))} in total.</p>${gtable(gf, 'Recipient')}</div>` : ''}
${gr.length ? `<div class="screen stack"><h2>Grants received.</h2>${gtable(gr, 'Funder')}</div>` : ''}
${rels.length ? `<div class="screen stack"><h2>Connections.</h2>${relList(rels, id, 2)}</div>` : ''}`
    });
  }
}

// ---------- funding ----------
{
  const total = D.Grants.reduce((a, g) => a + (Number(g.amount_usd) || 0), 0);
  const funders = [...grantsByFunder].map(([id, g]) => [id, g.length, g.reduce((a, x) => a + (Number(x.amount_usd) || 0), 0)]).sort((a, b) => b[2] - a[2]);
  page({
    file: 'money/index.html', title: 'Funding', nav: 'money/', depth: 1, desc: 'Grants for dinosaur science: funder, recipient, amount and source.',
    body: `<div class="screen first stack"><h1>Funding</h1>
<p class="lede">${D.Grants.length} grants on record, worth <b>${short(total)}</b>. For scale, the ${sold.length} auction lots with a published price total ${short(sold.reduce((a, l) => a + (Number(l.price_premium_usd) || 0), 0))}.</p>
<ul class="list">${funders.map(([id, n, amt]) => `<li>${ref(id, null, 1) || esc(id)}<em>${short(amt)} · ${n} grants</em><small><div class="bar"><i style="width:${(100 * amt / funders[0][2]).toFixed(1)}%"></i></div></small></li>`).join('')}</ul></div>
<div class="screen stack"><h2>Every grant.</h2><div class="tablebox"><table class="plain"><thead><tr><th>Years</th><th>Funder</th><th>Recipient</th><th>Title</th><th class="r">Amount, US$</th><th>Confidence</th><th>Source</th></tr></thead><tbody>${[...D.Grants].sort((a, b) => (b.amount_usd || 0) - (a.amount_usd || 0)).map(x => `<tr><td class="num">${esc(x.years || '')}</td><td>${ref(x.funder_id, null, 1) || esc(x.funder_id)}</td><td>${ref(x.recipient_id, null, 1) || esc(x.recipient_id || '')}<span class="sub">${esc(x.pi || '')}</span></td><td>${esc(x.title || '')}</td><td class="r num">${money(x.amount_usd)}</td><td>${chip(x.confidence)}</td><td>${url(x.source_1) ? `<a class="src" href="${esc(url(x.source_1))}" rel="noopener">${esc(host(url(x.source_1)))}</a>` : ''}</td></tr>`).join('')}</tbody></table></div>
<p class="small">Amounts are as awarded, converted to US dollars where the award was in another currency. This list is not complete; it covers the funders and programmes we have searched so far.</p></div>`
  });
}

// ---------- law ----------
{
  const laws = D.Entities.filter(e => e.role_group === 'law'), regs = D.Entities.filter(e => e.role_group === 'regulator');
  const group = list => { const m = by(list.map(e => ({ ...e, c: e.country || 'Other' })), 'c'); return [...m].sort((a, b) => b[1].length - a[1].length).map(([c, l]) => `<div><h3>${esc(c)}</h3><ul class="list">${l.map(e => `<li><a href="../who/${esc(e.entity_id)}/">${esc(e.name)}</a><em>${esc(e.region || '')}</em><small>${esc((e.role || '').slice(0, 200))}</small></li>`).join('')}</ul></div>`).join(''); };
  page({
    file: 'law/index.html', title: 'Law', nav: 'law/', depth: 1, desc: 'Laws, cases and regulators that decide what dinosaur fossils can be dug, sold and exported.',
    body: `<div class="screen first stack"><h1>Law</h1>
<p class="lede">${laws.length} laws and cases and ${regs.length} regulators and agencies. Whether a dinosaur can be sold depends first on whose land it came out of, and then on which border it crosses.</p>
<p class="small">This is a record of sources, not legal advice.</p></div>
<div class="screen stack"><h2>Laws and cases.</h2><div class="cols">${group(laws)}</div></div>
<div class="screen stack"><h2>Regulators and agencies.</h2><div class="cols">${group(regs)}</div></div>`
  });
}

// ---------- open questions, corrections, data, about, privacy ----------
{
  const kinds = by(D.Wanted, 'kind');
  const target = w => w.tab === 'Specimens' ? ref(w.record_id, null, 1) : w.tab === 'Entities' ? ref(w.record_id, null, 1) : w.tab === 'Sales' ? (() => { const s = D.Sales.find(x => x.sale_id === w.record_id); return s ? ref(s.specimen_id, s.lot_title, 1) || esc(s.lot_title) : ''; })() : '';
  page({
    file: 'open/index.html', title: 'Open questions', nav: 'open/', depth: 1, desc: 'What the record does not know yet.',
    body: `<div class="screen first stack"><h1>Open questions</h1>
<p class="lede">${D.Wanted.length} things the record does not know. If you do, open the record and press Correct or Add.</p></div>
${[...kinds].map(([k, list]) => `<div class="screen stack"><h2>${esc(k.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()))}.</h2><ul class="list">${list.map(w => `<li><span>${esc(w.question)}</span><em>${esc(w.wanted_id)}</em><small>${target(w) || ''}</small></li>`).join('')}</ul></div>`).join('')}`
  });
  page({
    file: 'corrections/index.html', title: 'Corrections', nav: 'corrections/', depth: 1, desc: 'Every change made to the record, and every correction proposed.',
    body: `<div class="screen first stack"><h1>Corrections</h1>
<p class="lede">Every change to the record is listed here, with who proposed it and the source. Nothing is edited silently.</p>
<div class="log">${D.Changes.map(c => `<div><time>${esc(fdate(String(c.timestamp).slice(0, 10)))}</time><span><b>${esc(c.tab || '')} ${esc(c.record_id || '')} ${esc(c.field || '')}</b> ${c.old_value || c.new_value ? `<del>${esc(c.old_value || '')}</del> → ${esc(c.new_value || '')}` : ''}<br><span class="small">${esc(c.reason || '')}${c.proposed_by ? ' · proposed by ' + esc(c.proposed_by) : ''}</span></span></div>`).join('') || '<p class="small">No changes yet.</p>'}</div></div>
<div class="screen stack"><h2>Proposed, waiting for review.</h2>${D.Claims.length ? D.Claims.map(c => `<div class="claim ${esc(c.status)}"><div class="hd"><span class="chip ${c.status === 'proposed' ? 'unverified' : esc(c.status)}">${esc(c.status)}</span>${c.interest_type && c.interest_type !== 'none' ? `<span class="chip interest">Declared: ${esc(c.interest_type.replace(/_/g, ' '))}</span>` : ''}<span class="mono">${esc(c.tab)} ${esc(c.record_id)} · ${esc(c.field)}</span></div><div class="diff"><span>Was</span><del>${esc(c.old_value || 'not recorded')}</del><span>Now</span><b>${esc(c.new_value)}</b></div><div class="by">${esc(c.by)} · ${c.source_url ? `<a href="${esc(c.source_url)}" rel="noopener">${esc(host(c.source_url))}</a>` : 'no document'}${c.decision_reason ? ' · ' + esc(c.decision_reason) : ''}</div></div>`).join('') : '<p class="small">Nothing waiting.</p>'}</div>
<div class="screen stack"><h2>How a correction works.</h2><div class="prose">
<p>Press Correct or Add beside any fact. Give the new value and a link to a source, or say how you know it first-hand. No account is needed.</p>
<p>If you have a financial interest in the specimen, or worked on it, you must say so. The declaration is shown beside your correction. Prices, buyers and ownership are held until an editor has reviewed them, and corrections about a specimen close to a sale are held until the sale is over.</p>
<p>An editor merges the correction as verified or reported, or rejects it with a reason. Either way it stays on this page.</p></div></div>`
  });
  // data files
  const csv = rows => { const cols = [...new Set(rows.flatMap(r => Object.keys(r)))]; const q = v => v == null ? '' : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v); return cols.join(',') + '\n' + rows.map(r => cols.map(c => q(r[c])).join(',')).join('\n'); };
  fs.mkdirSync(path.join(OUT, 'data'), { recursive: true });
  const files = ['Sales', 'Specimens', 'Custody', 'Entities', 'Relationships', 'Grants'];
  for (const t of files) { fs.writeFileSync(path.join(OUT, 'data', t.toLowerCase() + '.csv'), csv(D[t])); fs.writeFileSync(path.join(OUT, 'data', t.toLowerCase() + '.json'), JSON.stringify(D[t])); }
  page({
    file: 'data/index.html', title: 'Data files', depth: 1, desc: 'Download the full record as CSV or JSON.',
    body: `<div class="screen first stack"><h1>Data files</h1>
<p class="lede">The whole record, as built on ${fdate(BUILT)}. Free to use with credit for non-commercial work (${SITE.licence}). For commercial use, write to us.</p>
<ul class="list">${files.map(t => `<li><span>${t}</span><em><a href="${t.toLowerCase()}.csv">CSV</a> · <a href="${t.toLowerCase()}.json">JSON</a></em><small>${D[t].length} rows</small></li>`).join('')}</ul>
<p class="small">Each row carries its confidence level and source links. "Verified" means checked against a primary source. "Reported" means a credible secondary source says so. "Inferred" means we worked it out and say how.</p></div>`
  });
  page({
    file: 'about/index.html', title: 'About and method', depth: 1, desc: 'Who runs Bone Census, how the record is built and how it is paid for.',
    body: `<div class="screen first stack"><h1>About and method</h1><div class="prose">
<p class="lede">Bone Census is a public record of the dinosaur fossil market and the people and institutions around it.</p>
<p><b>Who runs it.</b> Bone Census. Contact <a href="mailto:contact@bonecensus.com">contact@bonecensus.com</a>. The owners hold no financial interest in any fossil. If that changes it will be stated here and on every record it touches.</p>
<p><b>What goes in.</b> Facts that a public source supports: a sale result, an estimate, a museum accession, a grant award, a court filing, a statute. Each fact links to its source and carries a confidence level.</p>
<p><b>What stays out.</b> Catalogue text and catalogue photographs. Personal details of private individuals beyond what is already publicly reported. Anything we cannot source.</p>
<p><b>Neutrality.</b> The record does not promote, rank or recommend any sale. Lots that fail to sell are recorded the same way as lots that sell.</p>
<p><b>How it is paid for.</b> The facts are free. We plan to charge for institutional licences, a subscription with alerts and exports, and commissioned reports. Sponsors, if any, will be named and will have no say over the record.</p>
<p><b>Mistakes.</b> There are some. Every correction is listed on the <a href="../corrections/">corrections page</a>.</p></div></div>`
  });
  page({
    file: 'privacy/index.html', title: 'Privacy', depth: 1, desc: 'What personal data Bone Census holds and how to have it removed.',
    body: `<div class="screen first stack"><h1>Privacy</h1><div class="prose">
<p class="small">DRAFT for review by counsel before launch.</p>
<p><b>People in the record.</b> We record people in their public, professional roles: researchers, curators, dealers, company principals, and buyers or finders who have been named in public sources. We do not record home addresses, personal contact details or family information. If you are named and want the entry corrected or removed, write to <a href="mailto:contact@bonecensus.com">contact@bonecensus.com</a> and we will answer within 30 days.</p>
<p><b>If you send a correction.</b> We store what you wrote, your source and any interest you declared, and publish them on the corrections page. If you give an email address or a name, they are held by our accounts provider (Supabase), not in the public record, and are deleted after 12 months. Your email is never published. An editor may use it to follow up on your correction. Automatic outcome emails are not enabled in this preview.</p>
<p><b>Bot check.</b> The correction form uses Cloudflare Turnstile to check that a person sent it. Cloudflare processes technical data such as your IP address for that check. To limit volume we keep a scrambled (hashed) form of your network address for two days. We do not keep the address itself.</p>
<p><b>Newsletter.</b> Newsletter sign-up is not connected in this preview. The form does not store your email address.</p>
<p><b>Your rights.</b> You can ask for a copy of what we hold about you, ask us to correct it, or ask us to delete it. We do not sell personal data and do not look up subscribers in third-party databases.</p>
<p><b>Cookies.</b> None for advertising or tracking.</p></div></div>`
  });
}
// keep preview builds out of search engines; set PUBLIC=1 at launch to allow indexing
if (process.env.PUBLIC !== '1') {
  fs.writeFileSync(path.join(OUT, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  fs.writeFileSync(path.join(OUT, '_headers'), '/*\n  X-Robots-Tag: noindex, nofollow\n');
}

// ---------- tie-out: the site must agree with the Sheet ----------
// 1. No source, not published: every published row carries a source link.
// 2. Every count and total shown on the home, Sales and Funding pages equals the Dashboard's "published" column.
// Messages name metrics and row ids only, never row contents.
const problems = [];
if (D.Sales.length && !D.Sales.some(r => 'in_scope' in r)) problems.push('Sales.in_scope is not exported. Mark it public in the Fields tab: the lot count depends on it.');
for (const t of ['Sales', 'Specimens', 'Custody', 'Entities', 'Relationships', 'Grants', 'Calendar']) {
  const bad = D[t].filter(r => !url(r.source_1) && !url(r.source_2) && !url(r.source_3));
  if (bad.length) problems.push(`${t}: ${bad.length} published row(s) without a source link (${bad.slice(0, 5).map(r => Object.values(r)[0]).join(', ')})`);
}
const dashFile = path.join(ROOT, 'data', '_dashboard.json');
const dash = fs.existsSync(dashFile) ? JSON.parse(fs.readFileSync(dashFile, 'utf8')) : null;
const site = {
  'Sales rows': D.Sales.length,
  '  of which public auction lots in scope': lots.length,
  '  sold': sold.length,
  '  result unknown': unknown.length,
  'Auction lots in scope that did not sell': didnt.length,
  'Total of sold auction lots in scope, US$': sold.reduce((a, l) => a + (Number(l.price_premium_usd) || 0), 0),
  'Specimens': D.Specimens.length,
  'Custody events': D.Custody.length,
  'People and organisations': D.Entities.length,
  'Relationships': D.Relationships.length,
  'Grants': D.Grants.length,
  '  total awarded, US$': D.Grants.reduce((a, g) => a + (Number(g.amount_usd) || 0), 0),
  'Open questions (Wanted)': D.Wanted.length,
  'Laws, cases and regulators': D.Entities.filter(e => ['law', 'regulator'].includes(e.role_group)).length,
};
const hasPublished = dash && Object.values(dash.dashboard || {}).some(v => v !== null && v !== undefined && v !== '');
if (!hasPublished) {
  if (process.env.REQUIRE_DASHBOARD) problems.push('Dashboard "published" column not found or empty in the Sheet.');
  else console.warn('Dashboard check skipped: no calculated Dashboard values in data/_dashboard.json.');
} else {
  for (const [k, v] of Object.entries(site)) {
    const want = dash.dashboard[k.trim()];
    if (want === undefined || want === null || want === '') problems.push(`Dashboard row missing: "${k.trim()}"`);
    else if (Math.round(Number(want)) !== Math.round(v)) problems.push(`Dashboard "${k.trim()}" is ${want}, the site shows ${v}`);
  }
  const high = (dash.checks || []).filter(c => c.severity === 'high' && c.count > 0);
  if (high.length) console.warn(`Checks tab, high severity (all rows, including unpublished): ${high.map(c => `${c.count} ${c.check}`).join('; ')}`);
}
if (problems.length) {
  console.error('Build stopped. The site does not tie out to the Sheet:\n  ' + problems.join('\n  '));
  process.exit(1);
}

// Content hash, ignoring the build date, so CI deploys only when something changed (or the day changed).
const h = crypto.createHash('sha256');
(function walk(d) { for (const f of fs.readdirSync(d).sort()) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else { h.update(p.slice(OUT.length)); h.update(fs.readFileSync(p)); } } })(OUT);
fs.writeFileSync(path.join(OUT, 'build-hash.txt'), `${h.digest('hex')} ${BUILT}\n`);
console.log(`Built ${pages} pages into dist/. Tie-out ${hasPublished ? `passed on ${Object.keys(site).length} Dashboard figures` : 'not run'}.`);
