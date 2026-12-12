// Chair lot scanner for Facebook Marketplace (signed out, read-only).
// Finds new bulk chair listings and alerts you. It never signs in and never messages anyone.
//
// Setup (once):   npm init -y && npm install playwright && npx playwright install chromium
// Run 24/7:       node run.js             (keeps the scanner alive and restarts it when scan.js is updated)
// Run:            node scan.js            (keeps running, scans every few minutes)
// One pass only:  node scan.js --once
// Messaging account: node scan.js --login            (once; you sign in to Facebook in the window that opens)
// Test messaging:  node scan.js --send-dry LISTING_URL   (types the opener but does NOT send; saves data/send-preview.png)
// Photo check:     node scan.js --ai-key YOUR_API_KEY    (optional; AI looks at each match's photos)
// Telegram setup: node scan.js --telegram YOUR_BOT_TOKEN   (once; saves to data/telegram.json)
// Dashboard only: node scan.js --dashboard   (no scanning, just the page)
// Dashboard:      http://localhost:4321  (open in any browser on this computer while the scanner runs)
// Watch it work:  node scan.js --show     (opens a visible browser window)

const VERSION = '2026-12-12.1';
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- SETTINGS
const CONFIG = {
  // Search phrases
  queries: ['church chairs', 'banquet chairs', 'chiavari chairs', 'stacking chairs', 'chairs lot', 'chairs bulk'],

  // Marketplace city page(s) to search from. Elgin is inside Chicago's area.
  cities: ['chicago'],      // one search centre is enough: the radius below reaches about 300 miles
  radiusKm: 483,            // 483 km = 300 miles
  allowedStates: ['IL', 'WI', 'IN', 'IA', 'MI', 'MO', 'OH', 'KY'],   // drop listings outside these

  // What counts as a match
  // Chair types wanted. Without the photo check a listing must use one of these words.
  typeWords: ['church', 'chapel', 'sanctuary', 'worship', 'banquet', 'chiavari', 'ballroom', 'wedding', 'event chair', 'hotel'],
  // Title words that always rule a listing out.
  rejectWords: ['folding', 'kids', 'kid ', 'children', 'toddler', 'office', 'gaming', 'desk', 'recliner',
    'sofa', 'loveseat', 'love seat', 'couch', 'sectional', 'armchair', 'arm chair', 'patio', 'outdoor', 'rocking',
    'stool', 'wheelchair', 'salon', 'high chair', 'lawn', 'camping', 'massage', 'shipping only', 'wanted',
    'rental', 'for rent', 'cover', 'sash', 'bench', 'cushion', 'doll', 'pair', 'wingback', 'wing back',
    'accent', 'estate sale', 'yard sale', 'garage sale', 'pew'],
  // Title words that rule a listing out only when photos can't be checked (the photo check decides instead).
  softRejectWords: ['dining', 'kitchen', 'table', 'antique', 'vintage', 'velvet', 'decor'],
  minQuantity: 30,
  maxPerChair: 10,          // never worth more than this per chair
  targetPerChair: 5,
  maxLotTotal: 1000,        // above this, flag "needs your OK"

  // Pace
  minutesBetweenScans: 1,   // backs off by itself (x6) if Facebook starts asking for a sign-in
  secondsBetweenSearches: [6, 14],   // random wait between page loads
  secondsBetweenListings: [2, 4],    // random wait between opening listings
  scrollsAfterFirstScan: 1,          // results are newest first, so only the top needs loading
  daysSinceListed: 1,

  // Phone alerts: install the free "ntfy" app, subscribe to a topic name only you know,
  // and put that name here (example: 'abbas-chairs-7f3k9'). Leave '' for no phone alerts.
  ntfyTopic: '',

  dashboardPort: 4321,

  // Auto-messaging (only works after  node scan.js --login). Scanning never uses this account.
  autoOpener: true,         // send the opener by itself for strong matches (right type, 40+ chairs stated)
  maxOpenersPerHour: 4,
  dataDir: path.join(__dirname, 'data'),
};
// ------------------------------------------------------------------------

const SEEN_FILE = path.join(CONFIG.dataDir, 'seen.json');
const CSV_FILE = path.join(CONFIG.dataDir, 'leads.csv');
const LEADS_FILE = path.join(CONFIG.dataDir, 'leads.json');
const TG_FILE = path.join(CONFIG.dataDir, 'telegram.json');
const TG_API = process.env.TG_API || 'https://api.telegram.org';
const PROFILE_DIR = path.join(CONFIG.dataDir, 'fb-profile');
const SENDER_FILE = path.join(CONFIG.dataDir, 'sender.json');
const OPENER = 'Hi! Are these still available? I can take all of them and pick up quickly.';
const STATUS = { startedAt: Date.now(), scanning: false, lastScanAt: null, lastResult: 'No scan finished yet', nextScanAt: null, blocked: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

function loadSeen() {
  try { return new Set(JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'))); } catch { return null; }
}
function saveSeen(seen) {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  fs.writeFileSync(SEEN_FILE, JSON.stringify([...seen]));
}

function searchUrl(city, query) {
  const p = new URLSearchParams({
    query, sortBy: 'creation_time_descend', daysSinceListed: String(CONFIG.daysSinceListed),
    exact: 'false', radius: String(CONFIG.radiusKm),
  });
  return `https://www.facebook.com/marketplace/${city}/search?${p}`;
}

// Runs inside the page: pull every listing card.
function extractCards() {
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/marketplace/item/"]')) {
    const m = a.getAttribute('href').match(/\/marketplace\/item\/(\d+)/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const lines = (a.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const img = a.querySelector('img');
    out.push({ id: m[1], lines, alt: img ? img.getAttribute('alt') || '' : '' });
  }
  return out;
}

function parseCard(card) {
  const priceLine = card.lines.find((l) => /^(\$[\d,.]+|free)/i.test(l)) || '';
  const pm = priceLine.match(/\$([\d,]+(?:\.\d+)?)/);
  const price = /^free/i.test(priceLine) ? 0 : pm ? Number(pm[1].replace(/,/g, '')) : null;
  const location = [...card.lines].reverse().find((l) => /,\s*[A-Z]{2}$/.test(l)) || '';
  const title = card.lines.find((l) => l !== priceLine && l !== location && !/^\$/.test(l))
    || card.alt || '';
  return {
    id: card.id, title, price, location,
    state: (location.match(/,\s*([A-Z]{2})$/) || [])[1] || '',
    url: `https://www.facebook.com/marketplace/item/${card.id}/`,
  };
}

function findQuantity(text) {
  const t = text.toLowerCase().replace(/,/g, '');
  const nums = [];
  const pats = [
    /(?<![$\d.])(\d{1,4})\s*\+?\s*(?:\w+\s+){0,3}chairs?\b/g,     // "120 padded church chairs"
    /(?:lot|set|qty|quantity|total)\s*(?:of|:)?\s*(\d{1,4})\b/g,
    /(?:have|about|approx\w*)\s*(\d{2,4})\b/g,   // "lot of 80"
    /chairs?\s*(?:\(|x|-|:)?\s*(\d{2,4})\b(?!\s*(?:each|ea|\$))/g,  // "chairs x 60"
    /(?<![$\d.])(\d{2,4})\s*(?:of (?:these|them)|available|total|pieces|pcs|count|ct)\b/g,
  ];
  for (const re of pats) for (const m of t.matchAll(re)) nums.push(Number(m[1]));
  if (/\b(pair|two)\b/.test(t) && !nums.length) nums.push(2);
  const ok = nums.filter((n) => n >= 2 && n <= 5000 && !(n >= 1990 && n <= 2030));
  return ok.length ? Math.max(...ok) : null;
}

// Decide whether a listing is worth an alert. Returns null to skip.
const BULK_RE = /\b(lots? of|bulk|many|multiple|large (?:lot|quantity|amount)|plenty|tons of|hundreds|dozens|each|per chair|\bea\b|all of them|whole lot|closing|liquidat|quantity available|qty available)\b/i;

// Decide whether a listing is worth an alert. Returns null to skip.
// usePhotos = the photo check will run afterwards, so the wording test can be looser.
function judge(item, details, usePhotos = false) {
  const title = item.title.toLowerCase();
  const text = `${item.title} ${details}`.toLowerCase();
  if (!/chair|seat/.test(title)) return null;
  if (CONFIG.rejectWords.some((w) => title.includes(w))) return null;
  if (!usePhotos && CONFIG.softRejectWords.some((w) => title.includes(w))) return null;
  if (item.state && !CONFIG.allowedStates.includes(item.state)) return null;

  const qty = findQuantity(`${item.title}. ${details}`);
  if (qty !== null && qty < CONFIG.minQuantity) return null;
  const bulk = BULK_RE.test(text);
  const typed = CONFIG.typeWords.some((w) => text.includes(w));
  if (details) {
    if (usePhotos ? !(typed || bulk || qty) : !typed) return null;
  }

  const notes = [];
  let perChair = null;
  let total = null;
  if (item.price !== null && qty) {
    if (item.price <= CONFIG.maxPerChair * 3) {       // small number: seller is pricing per chair
      perChair = item.price; total = item.price * qty;
      notes.push('price looks per-chair');
    } else { total = item.price; perChair = item.price / qty; }
    if (perChair > CONFIG.maxPerChair * 2.5) return null;   // far over ceiling, not worth haggling
    if (perChair > CONFIG.maxPerChair) notes.push('asking is over your $10 ceiling, needs a big drop');
  }
  if (qty === null) notes.push(bulk ? 'quantity to confirm (seller describes a large lot)' : 'quantity not stated');
  const openOffer = qty ? qty * CONFIG.targetPerChair : null;
  const ceiling = qty ? qty * CONFIG.maxPerChair : null;
  if (ceiling && ceiling > CONFIG.maxLotTotal) notes.push(`ceiling passes $${CONFIG.maxLotTotal}, your OK needed before offering`);
  const strong = qty !== null && qty >= CONFIG.minQuantity && (perChair === null || perChair <= CONFIG.maxPerChair * 2);
  return { ...item, qty, perChair, total, openOffer, ceiling, notes, strong };
}

// ---------------------------------------------------------------- PHOTO CHECK (optional)
// Turn on with:  node scan.js --ai-key YOUR_ANTHROPIC_API_KEY   (saved in data/ai.json)
const AI_FILE = path.join(CONFIG.dataDir, 'ai.json');
const AI_API = process.env.AI_API || 'https://api.anthropic.com';
function aiLoad() { try { return JSON.parse(fs.readFileSync(AI_FILE, 'utf8')); } catch { return {}; } }
let AI = aiLoad();
const aiReady = () => !!AI.key;
const PHOTO_PROMPT = `You are screening Facebook Marketplace listings for a buyer of bulk commercial seating. Look at the photos and the listing text and decide whether this is a lot he wants.

He wants a seller with at least ${CONFIG.minQuantity} MATCHING chairs in one of these styles:
- church: padded, armless chairs with a wide upholstered seat, a broad upholstered back and a sturdy metal frame. Often stackable and set out in rows. Clips that link chairs side by side or a book rack under the seat are good clues but not required.
- banquet: matching chairs like in a hotel ballroom or wedding hall, with a padded seat and a wide, substantial upholstered back whose top is rounded, oval or crown-shaped. Gold, silver or wood-look frames are fine. A small, narrow, pointed or triangle-shaped back is NOT a match, even if the seller calls them banquet chairs.
- chiavari: the classic event chair with a ladder/spindle back and bamboo-look joints, in resin, wood or metal, any colour.

Not a match: household dining room sets, kitchen chairs, sofas, loveseats, armchairs, office chairs, folding chairs, and mixed lots of unrelated chairs. A seller calling them "dining chairs" is fine if the photos clearly show a matching lot of the commercial chairs above.
Do not assume a photo of a single chair means only one is for sale.

Reply with ONLY a JSON object, no other text:
{"match":"yes"|"no"|"unsure","style":"church"|"banquet"|"chiavari"|"other","chairs_visible":<number or null>,"condition":"great"|"fair"|"poor"|"unknown","reason":"<one short sentence>"}
Use "unsure" when the photos do not show enough to tell. condition: great = clean, no tears, stains or rust; fair = minor stains or wear; poor = tears, rust, bent frames or heavy stains.`;

// Every photo decision is kept in data/photo-log.json so wrong calls can be reviewed and corrected.
const PHOTO_LOG = path.join(CONFIG.dataDir, 'photo-log.json');
const LESSONS_FILE = path.join(CONFIG.dataDir, 'lessons.json');
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function writeJson(file, value) { fs.mkdirSync(CONFIG.dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 1)); }
function logPhoto(item, v) {
  const list = readJson(PHOTO_LOG, []);
  list.push({ id: item.id, title: item.title, url: item.url, price: item.price, location: item.location,
    match: v.match, style: v.style, visible: v.chairs_visible, condition: v.condition, reason: v.reason, at: Date.now() });
  writeJson(PHOTO_LOG, list.slice(-400));
}
// Lessons are your corrections. They are added to the instructions for every later photo check.
function addLesson(lesson) {
  const list = readJson(LESSONS_FILE, []);
  list.push({ ...lesson, at: Date.now() });
  writeJson(LESSONS_FILE, list.slice(-40));
  return list[list.length - 1].at;
}
function setLessonWhy(at, why) {
  const list = readJson(LESSONS_FILE, []);
  const l = list.find((x) => x.at === at);
  if (l) { l.why = why; writeJson(LESSONS_FILE, list); }
  return !!l;
}
function lessonsText() {
  const list = readJson(LESSONS_FILE, []).slice(-25);
  if (!list.length) return '';
  return '\n\nThe buyer has corrected earlier decisions. Apply these lessons to similar listings:\n' + list.map((l) =>
    l.rule ? `- ${l.rule}` : `- Listing "${l.title}": the check said ${l.aiSaid}; the buyer says it was ${l.userSays}${l.why ? `, because: ${l.why}` : ''}.`).join('\n');
}

async function getPhotos(page) {
  const urls = await page.evaluate(() => {
    const out = [];
    const og = document.querySelector('meta[property="og:image"]');
    if (og && og.content) out.push(og.content);
    for (const i of document.images) if (i.naturalWidth >= 300 && /fbcdn|scontent/.test(i.src) && !out.includes(i.src)) out.push(i.src);
    return out.slice(0, 4);
  }).catch(() => []);
  const photos = [];
  for (const u of urls) {
    try {
      const r = await page.context().request.get(u, { timeout: 20000 });
      const type = (r.headers()['content-type'] || '').split(';')[0];
      const buf = await r.body();
      if (r.ok() && /^image\/(jpeg|png|webp|gif)$/.test(type) && buf.length < 4000000) photos.push({ type, data: buf.toString('base64') });
    } catch {}
  }
  return photos;
}
async function photoCheck(item, details, photos) {
  if (!photos.length) return null;
  const content = photos.map((p) => ({ type: 'image', source: { type: 'base64', media_type: p.type, data: p.data } }));
  content.push({ type: 'text', text: `${PHOTO_PROMPT}${lessonsText()}\n\nListing title: ${item.title}\nAsking price: ${item.price === null ? 'unknown' : '$' + item.price}\nListing text: ${String(details).slice(0, 1500)}` });
  const r = await fetch(`${AI_API}/v1/messages`, {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'x-api-key': AI.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: AI.model || 'claude-haiku-5-5', max_tokens: 300, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j.error && j.error.message) || `AI error ${r.status}`);
  const text = (j.content || []).map((c) => c.text || '').join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('AI gave no verdict');
  return JSON.parse(m[0]);
}
// Applies the photo verdict to a lead. Returns null when the photos rule it out.
function applyPhotoVerdict(lead, v) {
  if (!v) { lead.strong = false; lead.notes.push('no photos to check'); return lead; }
  if (v.match === 'no') return null;
  lead.style = v.style; lead.condition = v.condition; lead.chairsVisible = v.chairs_visible;
  lead.aiMatch = v.match; lead.aiReason = v.reason;
  const bits = [`photos: ${v.style} chairs`];
  if (v.chairs_visible) bits.push(`about ${v.chairs_visible} visible`);
  if (v.condition && v.condition !== 'unknown') bits.push(`${v.condition} condition`);
  lead.notes.unshift(bits.join(', ') + (v.match === 'unsure' ? ' (not sure it matches)' : ''));
  if (v.match !== 'yes') lead.strong = false;
  if (v.condition === 'poor') { lead.strong = false; lead.notes.push('poor condition: only worth it under $2/chair'); }
  if (v.condition === 'fair' && lead.openOffer) lead.notes.push(`fair condition: do not go above $${lead.openOffer}`);
  return lead;
}
// ------------------------------------------------------------------------

function formatLead(l) {
  const money = (n) => (n === null || n === undefined ? '?' : `$${Math.round(n * 100) / 100}`);
  return [
    l.title,
    `${l.location || 'location ?'} | asking ${money(l.price)}` +
      (l.qty ? ` | ~${l.qty} chairs | ${money(l.perChair)}/chair` : ''),
    l.openOffer ? `Open at ${money(l.openOffer)}, ceiling ${money(l.ceiling)} (Great condition only; Fair caps at ${money(l.openOffer)})` : '',
    l.notes.length ? `Note: ${l.notes.join('; ')}` : '',
    l.url,
  ].filter(Boolean).join('\n');
}

async function notify(title, body, url) {
  await tgText(`<b>${tgEsc(title)}</b>\n${tgEsc(body)}`);
  if (!CONFIG.ntfyTopic) return;
  try {
    const headers = { Title: title, Tags: 'chair' };
    if (url) headers.Click = url;
    await fetch(`https://ntfy.sh/${encodeURIComponent(CONFIG.ntfyTopic)}`, { method: 'POST', headers, body });
  } catch (e) { log('phone alert failed:', e.message); }
}

function appendCsv(l) {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  if (!fs.existsSync(CSV_FILE)) fs.writeFileSync(CSV_FILE, 'found_at,title,location,asking,quantity,per_chair,open_offer,ceiling,notes,url\n');
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  fs.appendFileSync(CSV_FILE, [new Date().toISOString(), l.title, l.location, l.price, l.qty,
    l.perChair !== null ? Math.round(l.perChair * 100) / 100 : '', l.openOffer, l.ceiling, l.notes.join('; '), l.url].map(q).join(',') + '\n');
}

function loadLeads() {
  try { return JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8')); } catch { return []; }
}
function saveLeads(list) {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  fs.writeFileSync(LEADS_FILE, JSON.stringify(list, null, 1));
}
function storeLead(l) {
  const list = loadLeads();
  if (list.some((x) => x.id === l.id)) return;
  list.push({ ...l, foundAt: Date.now(), state: 'new' });
  saveLeads(list);
}

const DASHBOARD_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Chair Lots</title>
<style>
:root{--bg:#f6f5f1;--card:#fff;--ink:#1c1b19;--mute:#6b6862;--line:#e3e0d8;--accent:#0f6b4f;--warn:#a85a00;--bad:#a3261d}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--card:#201f1c;--ink:#eceae4;--mute:#9a968d;--line:#33312c;--accent:#4fc39c;--warn:#e0a04a;--bad:#ef7b70}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 -apple-system,system-ui,sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 60px}h1{font-size:22px;margin:0 0 4px}
#status{color:var(--mute);margin-bottom:16px}#status b{color:var(--ink)}#status .bad{color:var(--bad)}
.tabs{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:6px 12px;border-radius:8px;cursor:pointer}
button.on{background:var(--accent);border-color:var(--accent);color:#fff}
.lot{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.lot h2{font-size:16px;margin:0 0 2px}.lot h2 a{color:inherit}.meta{color:var(--mute);font-size:13px}
.nums{display:flex;gap:18px;flex-wrap:wrap;margin:10px 0}.nums div{font-variant-numeric:tabular-nums}
.nums span{display:block;color:var(--mute);font-size:12px}.nums b{font-size:17px}
.note{color:var(--warn);font-size:13px;margin-bottom:8px}.row{display:flex;gap:8px;flex-wrap:wrap}
.empty{color:var(--mute);padding:40px 0;text-align:center}
</style></head><body><main>
<h1>Chair Lots</h1><div id="status"></div>
<div class="tabs" id="tabs"></div><div id="list"></div>
</main><script>
let tab='new',data={leads:[],status:{}};
const $=(i)=>document.getElementById(i);
const money=(n)=>n==null?'?':'$'+(Math.round(n*100)/100).toLocaleString();
const ago=(t)=>{if(!t)return 'never';const m=Math.round((Date.now()-t)/60000);return m<1?'just now':m<60?m+' min ago':m<1440?Math.round(m/60)+' hr ago':Math.round(m/1440)+' d ago'};
const esc=(s)=>String(s==null?'':s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function load(){try{data=await (await fetch('/api/data')).json();render()}catch(e){$('status').innerHTML='<span class="bad">Scanner is not running. Start it with: node scan.js</span>'}}
async function setState(id,state){await fetch('/api/state',{method:'POST',body:JSON.stringify({id,state})});load()}
function copy(btn,text){navigator.clipboard.writeText(text).then(()=>{const o=btn.textContent;btn.textContent='Copied';setTimeout(()=>btn.textContent=o,1200)})}
function render(){
  const s=data.status;
  $('status').innerHTML=(s.blocked?'<span class="bad">Facebook is asking for a sign-in, scanning is paused. </span>':'')+
    (s.scanning?'<b>Scanning now.</b> ':'')+'Last scan: <b>'+ago(s.lastScanAt)+'</b>. '+esc(s.lastResult)+
    (s.nextScanAt&&!s.scanning?' Next scan in about '+Math.max(0,Math.round((s.nextScanAt-Date.now())/60000))+' min.':'');
  const counts={new:0,approved:0,messaged:0,skip:0};data.leads.forEach((l)=>counts[l.state]++);
  $('tabs').innerHTML=[['new','New'],['approved','Said yes'],['messaged','Messaged'],['skip','Skipped']].map(([k,n])=>'<button class="'+(tab===k?'on':'')+'" data-tab="'+k+'">'+n+' ('+counts[k]+')</button>').join('');
  const rows=data.leads.filter((l)=>l.state===tab).sort((a,b)=>b.foundAt-a.foundAt);
  $('list').innerHTML=rows.length?rows.map((l)=>'<div class="lot"><h2><a href="'+esc(l.url)+'" target="_blank" rel="noopener">'+esc(l.title)+'</a></h2>'+
    '<div class="meta">'+esc(l.location||'location unknown')+' · found '+ago(l.foundAt)+'</div>'+
    '<div class="nums"><div><span>Asking</span><b>'+money(l.price)+'</b></div><div><span>Chairs</span><b>'+(l.qty||'?')+'</b></div>'+
    '<div><span>Per chair</span><b>'+money(l.perChair)+'</b></div><div><span>Open at</span><b>'+money(l.openOffer)+'</b></div><div><span>Ceiling</span><b>'+money(l.ceiling)+'</b></div></div>'+
    (l.notes&&l.notes.length?'<div class="note">'+esc(l.notes.join('; '))+'</div>':'')+
    '<div class="row"><button data-open="'+esc(l.url)+'">Open listing</button><button data-copy="Hi! Are these still available? I can take all of them and pick up quickly.">Copy opener</button>'+
    (l.openOffer?'<button data-copy="Would you take $'+l.openOffer+' for all of them? Cash at pickup.">Copy offer</button>':'')+
    (l.state!=='messaged'?'<button data-id="'+l.id+'" data-state="messaged">Mark messaged</button>':'')+
    (l.state!=='skip'?'<button data-id="'+l.id+'" data-state="skip">Skip</button>':'')+
    (l.state!=='new'?'<button data-id="'+l.id+'" data-state="new">Back to new</button>':'')+'</div></div>').join(''):'<div class="empty">Nothing here yet.</div>';
}
document.addEventListener('click',(e)=>{const b=e.target.closest('button');if(!b)return;
  if(b.dataset.tab){tab=b.dataset.tab;render()}else if(b.dataset.copy)copy(b,b.dataset.copy)
  else if(b.dataset.open)window.open(b.dataset.open,'_blank','noopener')
  else if(b.dataset.state)setState(b.dataset.id,b.dataset.state)});
load();setInterval(load,30000);
</script></body></html>`;

function startDashboard() {
  const http = require('http');
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/data') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ leads: loadLeads(), status: STATUS }));
    }
    if (req.method === 'POST' && req.url === '/api/state') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 10000) req.destroy(); });
      req.on('end', () => {
        try {
          const { id, state } = JSON.parse(body);
          if (!['new', 'approved', 'messaged', 'skip'].includes(state)) throw new Error('bad state');
          setLeadState(id, state);
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}');
        } catch { res.writeHead(400); res.end(); }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(DASHBOARD_HTML);
  });
  server.on('error', (e) => log('Dashboard could not start:', e.message));
  server.listen(CONFIG.dashboardPort, '127.0.0.1', () => log(`Dashboard: http://localhost:${CONFIG.dashboardPort}`));
}

function setLeadState(id, state) {
  const list = loadLeads();
  const lead = list.find((x) => x.id === String(id));
  if (lead) { lead.state = state; saveLeads(list); }
  return lead;
}

// ---------------------------------------------------------------- MESSAGING ACCOUNT
// A separate, signed-in browser profile used ONLY to send the opener. Scanning stays signed out.
const senderReady = () => fs.existsSync(SENDER_FILE);
const sentTimes = [];
let sendChain = Promise.resolve();
function sendOpener(lead, dry = false) {       // one send at a time
  const p = sendChain.then(() => doSend(lead, dry));
  sendChain = p.catch(() => {});
  return p.catch((e) => ({ ok: false, reason: e.message }));
}
async function signedIn(ctx) {
  return (await ctx.cookies('https://www.facebook.com')).some((c) => c.name === 'c_user');
}
async function doSend(lead, dry) {
  if (!dry) {
    while (sentTimes.length && Date.now() - sentTimes[0] > 3600000) sentTimes.shift();
    if (sentTimes.length >= CONFIG.maxOpenersPerHour) return { ok: false, reason: `hourly limit of ${CONFIG.maxOpenersPerHour} openers reached` };
  }
  const { chromium } = require('playwright');
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, { headless: process.env.SCAN_HEADLESS === '1', viewport: { width: 1280, height: 900 } });
  const shot = path.join(CONFIG.dataDir, dry ? 'send-preview.png' : 'last-send.png');
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(lead.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(rand(2500, 4500));
    if (!(await signedIn(ctx)) || /\/login|checkpoint/.test(page.url())) {
      try { fs.unlinkSync(SENDER_FILE); } catch {}
      return { ok: false, signedOut: true, reason: 'the messaging account is signed out (run: node scan.js --login)' };
    }
    const body = await page.evaluate(() => document.body.innerText || '').catch(() => '');
    if (/no longer available|isn't available|listing was removed/i.test(body)) return { ok: false, reason: 'listing is no longer available' };
    if (/message again|see conversation|view conversation/i.test(body)) return { ok: false, reason: 'this seller was already messaged' };

    let how = '';
    let sendBtn = null;
    // A) message box shown right on the listing
    const inline = page.locator('textarea:visible').first();
    if (await inline.count()) {
      await inline.fill(OPENER);
      sendBtn = page.getByRole('button', { name: /^send( message)?$/i }).first();
      how = 'message box on the listing';
    } else {
      // B) a Message button that opens a small window
      const open = page.getByRole('button', { name: /^(message|message seller|send message|send seller a message)$/i }).first();
      if (!(await open.count())) { await page.screenshot({ path: shot }).catch(() => {}); return { ok: false, reason: 'could not find a message box on the listing' }; }
      await open.click();
      const box = page.locator('[role="dialog"] textarea, [role="dialog"] [contenteditable="true"]').first();
      await box.waitFor({ state: 'visible', timeout: 10000 });
      await box.click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.type(OPENER, { delay: 15 });
      sendBtn = page.locator('[role="dialog"]').getByRole('button', { name: /^send( message)?$/i }).first();
      how = 'message window';
    }
    if (!(await sendBtn.count())) { await page.screenshot({ path: shot }).catch(() => {}); return { ok: false, reason: 'typed the opener but could not find the Send button' }; }
    if (dry) { await page.screenshot({ path: shot }).catch(() => {}); return { ok: true, dry: true, how }; }
    await sleep(rand(600, 1500));
    await sendBtn.click();
    sentTimes.push(Date.now());
    await sleep(4000);
    const after = await page.evaluate(() => document.body.innerText || '').catch(() => '');
    await page.screenshot({ path: shot }).catch(() => {});
    return { ok: true, how, confirmed: /message sent|message again|see conversation|view conversation/i.test(after) };
  } finally { await ctx.close().catch(() => {}); }
}
// One-time sign-in: node scan.js --login
async function senderLogin() {
  const { chromium } = require('playwright');
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, { headless: process.env.SCAN_HEADLESS === '1', viewport: { width: 1280, height: 900 } });
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
  console.log('A browser window opened. Sign in to the Facebook account that should send messages.\nWaiting up to 10 minutes...');
  for (let i = 0; i < 300; i++) {
    if (await signedIn(ctx).catch(() => false)) {
      await sleep(5000);
      fs.writeFileSync(SENDER_FILE, JSON.stringify({ signedInAt: new Date().toISOString() }));
      await ctx.close().catch(() => {});
      console.log('Signed in and saved. The scanner can now send the opener.\nStart it with:  node scan.js');
      return;
    }
    await sleep(2000);
  }
  await ctx.close().catch(() => {});
  console.log('No sign-in detected. Run  node scan.js --login  to try again.');
}
// A lot the scanner (or you, with Yes) decided to message. Sends the opener and reports on Telegram.
async function messageSeller(l) {
  const r = await sendOpener(l);
  const offer = l.openOffer ? `\n\nWhen they reply, your offer:\n<code>Would you take $${l.openOffer} for all of them? Cash at pickup.</code>\nDo not go above ${tgMoney(l.ceiling)}.` : '';
  const btn = { reply_markup: { inline_keyboard: [[{ text: 'Open listing', url: l.url }]] } };
  if (r.ok) {
    setLeadState(l.id, 'messaged');
    log(`Opener sent: ${l.title}`);
    await tgText(`${tgLeadText(l)}\n\n<b>Opener sent to the seller.</b>${r.confirmed ? '' : ' I could not confirm it went through, so check the listing.'}${offer}`, btn);
  } else {
    log(`Opener NOT sent (${r.reason}): ${l.title}`);
    await tgText(`${tgLeadText(l)}\n\n<b>I could not send the opener:</b> ${tgEsc(r.reason)}.\nSend it yourself:\n<code>${tgEsc(OPENER)}</code>${offer}`, btn);
  }
  return r;
}

// ---------------------------------------------------------------- TELEGRAM
// Each new lot is sent to your phone with Yes / No buttons. Nothing is sent to sellers.
function tgLoad() { try { return JSON.parse(fs.readFileSync(TG_FILE, 'utf8')); } catch { return {}; } }
function tgSave(cfg) { fs.mkdirSync(CONFIG.dataDir, { recursive: true }); fs.writeFileSync(TG_FILE, JSON.stringify(cfg, null, 1)); }
let TG = tgLoad();
const tgReady = () => !!(TG.token && TG.chatId);
const tgEsc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const tgMoney = (n) => (n === null || n === undefined ? '?' : `$${(Math.round(n * 100) / 100).toLocaleString()}`);

async function tg(method, params, token = TG.token) {
  const r = await fetch(`${TG_API}/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params || {}),
    signal: AbortSignal.timeout(40000),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.description || `Telegram error ${r.status}`);
  return j.result;
}
async function tgText(html, extra) {
  if (!tgReady()) return null;
  try {
    return await tg('sendMessage', { chat_id: TG.chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  } catch (e) { log('Telegram message failed:', e.message); return null; }
}
function tgLeadText(l) {
  return [
    `<b>${tgEsc(l.title)}</b>`,
    tgEsc(l.location || 'location unknown'),
    `Asking ${tgMoney(l.price)}` + (l.qty ? ` · about ${l.qty} chairs · ${tgMoney(l.perChair)}/chair` : ' · count not stated'),
    l.openOffer ? `Open at ${tgMoney(l.openOffer)} · ceiling ${tgMoney(l.ceiling)}` : '',
    l.notes && l.notes.length ? `<i>${tgEsc(l.notes.join('; '))}</i>` : '',
  ].filter(Boolean).join('\n');
}
function tgSendLead(l) {
  return tgText(`${tgLeadText(l)}\n\nDo you want this one?`, {
    reply_markup: { inline_keyboard: [
      [{ text: 'Yes', callback_data: `yes:${l.id}` }, { text: 'No', callback_data: `no:${l.id}` }],
      [{ text: 'Open listing', url: l.url }],
    ] },
  });
}
async function tgHandle(update) {
  const cb = update.callback_query;
  if (cb) {
    if (String(cb.message && cb.message.chat.id) !== String(TG.chatId)) return;
    const [action, id] = String(cb.data || '').split(':');
    const lead = loadLeads().find((x) => x.id === id);
    await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    if (action === 'fix') {            // "This was a match" on a listing the photo check rejected
      const e = readJson(PHOTO_LOG, []).find((x) => x.id === id);
      if (!e) return void tgText('I no longer have that listing saved.');
      TG.pending = { at: addLesson({ title: e.title, aiSaid: `not a match (${e.reason || 'no reason'})`, userSays: 'a match he wants' }) };
      tgSave(TG);
      return void tgText(`Noted: <b>${tgEsc(e.title)}</b> should have been a match.\nReply with a few words on what I missed (for example: "these are crown-back banquet chairs"), so I learn the right thing.`);
    }
    if (!lead) return void tgText('I no longer have that lot saved.');
    const strip = (label) => tg('editMessageReplyMarkup', { chat_id: TG.chatId, message_id: cb.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: label, url: lead.url }]] } }).catch(() => {});
    if (action === 'no') {
      setLeadState(id, 'skip'); await strip('Skipped · open listing');
      if (lead.aiMatch) {
        TG.pending = { title: lead.title, aiSaid: `${lead.aiMatch === 'yes' ? 'a match' : 'a possible match'} (${lead.style || 'unknown'} chairs)`, userSays: 'not what he wants' };
        tgSave(TG);
        await tgText('Skipped. If these were the wrong kind of chair, reply with a few words on why and I will learn from it. If it was just the price or distance, ignore this.');
      }
    }
    if (action === 'yes') {
      setLeadState(id, 'approved');
      await strip('You said yes · open listing');
      if (senderReady()) return void messageSeller(lead);
      const offer = lead.openOffer ? `\n\nThen your offer:\n<code>Would you take $${lead.openOffer} for all of them? Cash at pickup.</code>` : '';
      await tgText(`<b>${tgEsc(lead.title)}</b>\nTap the listing, then tap a message below to copy it.\n\nOpener:\n<code>${tgEsc(OPENER)}</code>${offer}` +
        (lead.ceiling ? `\n\nDo not go above ${tgMoney(lead.ceiling)}.` : ''), {
        reply_markup: { inline_keyboard: [[{ text: 'Open listing', url: lead.url }], [{ text: 'I messaged the seller', callback_data: `sent:${id}` }]] },
      });
    }
    if (action === 'sent') { setLeadState(id, 'messaged'); await strip('Messaged · open listing'); }
    return;
  }
  const msg = update.message;
  if (!msg || String(msg.chat.id) !== String(TG.chatId)) return;
  if (msg.document) return tgSelfUpdate(msg.document);
  const text = (msg.text || '').trim().toLowerCase();
  if (text.startsWith('/status') || text === 'status') {
    const ago = STATUS.lastScanAt ? `${Math.round((Date.now() - STATUS.lastScanAt) / 60000)} min ago` : 'not yet';
    const waiting = loadLeads().filter((x) => x.state === 'new').length;
    await tgText(`Scanner is running (version ${VERSION}).\nPhoto check ${aiReady() ? 'on' : 'off'}, auto-messaging ${senderReady() ? 'on' : 'off'}.\nLast scan: ${ago}. ${tgEsc(STATUS.lastResult)}\n${waiting} lots waiting for your answer.` + (STATUS.blocked ? '\nFacebook is asking for a sign-in.' : ''));
  } else if (text.startsWith('/rejected') || text === 'rejected') {
    const list = readJson(PHOTO_LOG, []).filter((x) => x.match === 'no').slice(-5).reverse();
    if (!list.length) return void tgText(aiReady() ? 'The photo check has not rejected anything yet.' : 'The photo check is off.');
    await tgText('The last listings the photo check turned down. Tap the button on any that it got wrong.');
    for (const e of list) {
      await tgText(`<b>${tgEsc(e.title)}</b>\n${tgEsc(e.location || '')} · asking ${tgMoney(e.price)}\nTurned down: ${tgEsc(e.reason || 'no reason given')}`, {
        reply_markup: { inline_keyboard: [[{ text: 'Open listing', url: e.url }], [{ text: 'This was a match', callback_data: `fix:${e.id}` }]] } });
    }
  } else if (text.startsWith('/lessons') || text === 'lessons') {
    const list = readJson(LESSONS_FILE, []);
    await tgText(list.length ? 'What you have taught me so far:\n' + list.map((l, i) => `${i + 1}. ${tgEsc(l.rule || `"${l.title}" was ${l.userSays}${l.why ? `: ${l.why}` : ''}`)}`).join('\n') + '\n\nSend "forget 2" to remove number 2.' : 'No lessons yet. Tap No on a lot and tell me why, send "rejected" to review what I turned down, or send "rule: ..." to add a rule.');
  } else if (/^forget \d+$/.test(text)) {
    const list = readJson(LESSONS_FILE, []);
    const i = Number(text.split(' ')[1]) - 1;
    if (!list[i]) return void tgText('There is no lesson with that number.');
    list.splice(i, 1); writeJson(LESSONS_FILE, list);
    await tgText('Removed.');
  } else if (/^rule\s*:/i.test(msg.text || '')) {
    addLesson({ rule: msg.text.replace(/^rule\s*:\s*/i, '').slice(0, 300) });
    await tgText('Rule added. I will apply it to every photo check from now on.');
  } else if (TG.pending && msg.text) {
    const why = msg.text.trim().slice(0, 300);
    if (TG.pending.at) setLessonWhy(TG.pending.at, why); else addLesson({ ...TG.pending, why });
    TG.pending = null; tgSave(TG);
    await tgText('Learned. I will apply that to similar listings.');
  } else {
    await tgText('I send you chair lots as I find them.\n<b>status</b> - check that I am running\n<b>rejected</b> - see what the photo check turned down\n<b>lessons</b> - see what you have taught me\n<b>rule: ...</b> - add a rule in your own words');
  }
}
// Update from your phone: send the new scan.js file to the bot. Only your own chat is accepted.
async function tgSelfUpdate(doc) {
  if (!/\.js$/i.test(doc.file_name || '') || doc.file_size > 2000000) return tgText('To update me, send the scan.js file.');
  const tmp = path.join(__dirname, 'scan.new.js');
  try {
    const f = await tg('getFile', { file_id: doc.file_id });
    const r = await fetch(`${TG_API}/file/bot${TG.token}/${f.file_path}`, { signal: AbortSignal.timeout(60000) });
    const code = await r.text();
    if (!r.ok || !code.includes('Chair lot scanner for Facebook Marketplace')) throw new Error('that file is not the chair scanner');
    fs.writeFileSync(tmp, code);
    if (require('child_process').spawnSync(process.execPath, ['--check', tmp]).status !== 0) throw new Error('the new file has an error in it');
    const v = (code.match(/const VERSION = '([^']+)'/) || [])[1] || 'unknown';
    fs.copyFileSync(__filename, path.join(CONFIG.dataDir, 'scan.previous.js'));
    fs.renameSync(tmp, __filename);
    await tgText(process.env.CHAIR_KEEPER
      ? `Version ${tgEsc(v)} received. Restarting now.`
      : `Version ${tgEsc(v)} saved. Restart the scanner on the computer to start using it.`);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    await tgText(`Update failed: ${tgEsc(e.message)}. Still running version ${VERSION}.`);
  }
}
async function tgPoll() {
  if (!TG.token) return;
  if (!TG.chatId) {          // token saved but phone not linked yet: finish the link now
    const me = await tg('getMe', {}).catch((e) => { log(`Telegram did not accept the saved token (${e.message}).`); return null; });
    if (!me) return;
    log(`Telegram: open your bot @${me.username} on your phone and send it any message (for example: hi).`);
    await tgLink(TG.token);
    log('Telegram: phone connected.');
  }
  log('Telegram alerts are on.');
  if (!process.argv.includes('--dashboard')) await tgText(`Scanner started (version ${VERSION}). Photo check ${aiReady() ? 'on' : 'off'}, auto-messaging ${senderReady() ? 'on' : 'off'}.`);
  let offset = TG.offset || 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        TG.offset = offset; tgSave(TG);     // saved first, so a restart never repeats an update
        await tgHandle(u).catch((e) => log('Telegram handling failed:', e.message));
      }
    } catch (e) { await sleep(5000); }
  }
}
// Waits for the first private message to the bot and remembers that chat as yours.
async function tgLink(token) {
  let offset = 0;
  for (;;) {
    const updates = await tg('getUpdates', { offset, timeout: 25 }, token).catch(() => null);
    if (!updates) { await sleep(5000); continue; }
    for (const u of updates) {
      offset = u.update_id + 1;
      if (u.message && u.message.chat && u.message.chat.type === 'private') {
        TG = { token, chatId: u.message.chat.id, offset };
        tgSave(TG);
        await tgText('Connected. I will send chair lots here with Yes and No buttons. Here is what one looks like:');
        const sample = loadLeads().filter((x) => x.state === 'new').sort((x, y) => y.foundAt - x.foundAt)[0];
        if (sample) await tgSendLead(sample);
        return u.message.chat;
      }
    }
  }
}
// One-time setup: node scan.js --telegram <token>
async function tgSetup(token) {
  if (!token || !/^\d+:[\w-]{20,}$/.test(token)) {
    console.log('Paste the token from BotFather after --telegram, like:\n  node scan.js --telegram 1234567890:AAExampleExampleExample'); return;
  }
  let me;
  try { me = await tg('getMe', {}, token); } catch (e) { console.log(`Telegram did not accept that token (${e.message}). Copy it again from BotFather.`); return; }
  console.log(`Token works. Your bot is @${me.username}.\nNow open Telegram, find @${me.username}, and send it any message (for example: hi).\nWaiting...`);
  const chat = await tgLink(token);
  console.log(`Connected to ${chat.first_name || 'your account'}. Check Telegram for a test message.\nNow start the scanner:  node scan.js`);
}
// ------------------------------------------------------------------------

async function closePopups(page) {
  for (const sel of ['[aria-label="Close"]', '[aria-label="Decline optional cookies"]']) {
    const b = page.locator(sel).first();
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
}

// Returns { cards } or { blocked: reason }
// scrolls: how far down to load. Results are newest first, so after the first scan the top of the page is enough.
async function scanPage(page, url, scrolls = 3) {
  const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('a[href*="/marketplace/item/"]', { timeout: 12000 }).catch(() => {});
  await closePopups(page);
  for (let i = 0; i < scrolls; i++) { await page.mouse.wheel(0, 2500); await sleep(rand(700, 1400)); }
  const cards = await page.evaluate(extractCards);
  if (cards.length) return { cards };
  const u = page.url();
  if (/\/login|checkpoint|\/unsupportedbrowser/.test(u)) return { blocked: 'Facebook sent this page to the sign-in screen' };
  if (resp && resp.status() >= 400) return { blocked: `Facebook answered with error ${resp.status()}` };
  // A normal results page with nothing new still shows the Marketplace sidebar (and a small sign-in bar on top).
  const body = await page.evaluate(() => document.body.innerText || '').catch(() => '');
  if (/no listings found|search results|marketplace/i.test(body)) return { cards: [] };
  return { blocked: 'sign-in page shown instead of listings' };
}

async function getDetails(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return await page.evaluate(() => {
      const g = (p) => (document.querySelector(`meta[property="${p}"]`) || {}).content || '';
      return `${g('og:title')} ${g('og:description')}`;
    });
  } catch { return ''; }
}

// Sends one lead out (Telegram, phone, or auto-opener) the moment it is ready.
async function deliverLead(l, firstRun) {
  appendCsv(l);
  storeLead(l);
  console.log('\n=== NEW LOT ===\n' + formatLead(l) + '\n');
  if (firstRun) return;
  if (l.strong && CONFIG.autoOpener && senderReady()) await messageSeller(l);
  else if (tgReady()) await tgSendLead(l); else await notify(`Chair lot: ${l.title}`.slice(0, 120), formatLead(l), l.url);
}

// Reads one new listing and, if it passes, alerts right away. The photo check runs in the
// background so the scanner can move on to the next listing while the AI looks at the photos.
async function checkItem(page, item, firstRun, pending, counts) {
  const ai = aiReady();
  let verdict = judge(item, '', ai);
  if (!verdict) return;                           // title alone rules it out
  const details = await getDetails(page, item.url);
  verdict = judge(item, details || ' ', ai);      // no description read: the title alone must name the chair type
  if (!verdict) return;
  if (!ai) { counts.leads++; return void (await deliverLead(verdict, firstRun)); }
  const photos = await getPhotos(page);
  const lead = verdict;
  pending.push((async () => {
    let v = null;
    try {
      v = await photoCheck(item, details, photos);
      if (v) { log(`  photo check: ${v.match} (${v.style}) ${item.title.slice(0, 50)} - ${v.reason || ''}`); logPhoto(item, v); }
    } catch (e) {
      log('  photo check failed:', e.message);
      lead.strong = false; lead.notes.push('photo check failed, look at the photos yourself');
      if (!CONFIG.typeWords.some((w) => `${item.title} ${details}`.toLowerCase().includes(w))) return;
      counts.leads++; return deliverLead(lead, firstRun);
    }
    const final = applyPhotoVerdict(lead, v);
    if (final) { counts.leads++; await deliverLead(final, firstRun); }
  })().catch((e) => log('  lead handling failed:', e.message)));
}

async function scanOnce(context, seen, firstRun) {
  const page = await context.newPage();
  const pending = [];
  const counts = { leads: 0, checked: 0 };
  let blocked = 0; let pages = 0;
  for (const city of CONFIG.cities) {
    for (const query of CONFIG.queries) {
      const res = await scanPage(page, searchUrl(city, query), firstRun ? 3 : CONFIG.scrollsAfterFirstScan)
        .catch((e) => ({ blocked: e.message }));
      pages++;
      if (res.blocked) {
        blocked++;
        log(`  ${city} / "${query}": ${res.blocked}`);
        if (blocked === 1) {
          fs.mkdirSync(CONFIG.dataDir, { recursive: true });
          await page.screenshot({ path: path.join(CONFIG.dataDir, 'blocked.png') }).catch(() => {});
        }
        if (blocked >= 4 && blocked === pages) { await page.close(); return { walled: true }; }
      } else {
        // Check this search's new listings now, instead of after every search has run.
        const fresh = res.cards.filter((c) => !seen.has(c.id)).map(parseCard);
        for (const item of fresh) {
          seen.add(item.id);
          counts.checked++;
          await checkItem(page, item, firstRun, pending, counts);
          await sleep(rand(...CONFIG.secondsBetweenListings) * 1000);
        }
        saveSeen(seen);
      }
      await sleep(rand(...CONFIG.secondsBetweenSearches) * 1000);
    }
  }
  await page.close();
  saveSeen(seen);
  await Promise.all(pending);
  if (firstRun && counts.leads) await notify('Chair scanner started', `${counts.leads} existing lots saved to leads.csv. New ones will alert from now on.`);
  return { leads: counts.leads, checked: counts.checked, blocked };
}

async function main() {
  const { chromium } = require('playwright');
  const once = process.argv.includes('--once');
  const ti = process.argv.indexOf('--telegram');
  if (ti > -1) return tgSetup(process.argv[ti + 1]);
  if (process.argv.includes('--login')) return senderLogin();
  const ai = process.argv.indexOf('--ai-key');
  if (ai > -1) {
    const key = process.argv[ai + 1];
    if (!key || key.length < 20) return console.log('Paste your API key after --ai-key');
    fs.mkdirSync(CONFIG.dataDir, { recursive: true });
    fs.writeFileSync(AI_FILE, JSON.stringify({ key }, null, 1));
    return console.log('Saved. The scanner will now check listing photos. Start it with:  node scan.js');
  }
  const di = process.argv.indexOf('--send-dry');
  if (di > -1) {
    if (!senderReady()) return console.log('Sign in first:  node scan.js --login');
    const r = await sendOpener({ id: 'test', title: 'test', url: process.argv[di + 1] }, true);
    return console.log(r.ok ? `Found the ${r.how} and typed the opener. Nothing was sent. Picture saved in data/send-preview.png` : `Did not work: ${r.reason}. Picture (if any) saved in data/send-preview.png`);
  }
  log(aiReady() ? 'Photo check is on.' : 'Photo check is off (titles and descriptions only).');
  log(senderReady() ? 'Auto-messaging is on (messaging account signed in).' : 'Auto-messaging is off (no messaging account signed in).');
  if (!once) { startDashboard(); tgPoll(); }
  if (process.argv.includes('--dashboard')) return;
  const browser = await chromium.launch({ headless: !process.argv.includes('--show') });
  const context = await browser.newContext({
    locale: 'en-US', timezoneId: 'America/Chicago', viewport: { width: 1366, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  let seen = loadSeen();
  let firstRun = !seen;
  if (!seen) seen = new Set();
  let walledInARow = 0;

  for (;;) {
    log('Scanning...');
    STATUS.scanning = true; STATUS.nextScanAt = null;
    const r = await scanOnce(context, seen, firstRun).catch((e) => ({ error: e.message }));
    STATUS.scanning = false; STATUS.lastScanAt = Date.now(); STATUS.blocked = !!r.walled;
    STATUS.lastResult = r.error ? `Scan failed: ${r.error}` : r.walled ? 'Blocked by sign-in screen.' : `${r.checked} new listings checked, ${r.leads} worth a look.`;
    if (r.error) log('Scan failed:', r.error);
    else if (r.walled) {
      walledInARow++;
      log('Facebook is asking for a sign-in on every search. See data/blocked.png.');
      if (walledInARow === 1) await notify('Chair scanner blocked', 'Facebook is asking for a sign-in on every search.');
    } else {
      walledInARow = 0; firstRun = false;
      log(`Done. ${r.checked} new listings checked, ${r.leads} worth a look, ${r.blocked} searches blocked.`);
    }
    if (once) break;
    const wait = CONFIG.minutesBetweenScans * (walledInARow ? 6 : 1) * rand(0.8, 1.2);
    log(`Next scan in ${Math.round(wait)} min.`);
    STATUS.nextScanAt = Date.now() + wait * 60000;
    await sleep(wait * 60000);
  }
  await browser.close();
}

if (require.main === module) main();
module.exports = { scanOnce, lessonsText, addLesson, sendOpener, applyPhotoVerdict, photoCheck, extractCards, parseCard, judge, findQuantity, formatLead, scanPage, searchUrl, CONFIG };
