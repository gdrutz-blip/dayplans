// Teacher hub: class lists, marks, quick notes, parent contacts and conference notes, behind your sign-in and a passphrase.
//
// How it stays private:
// - A random 256-bit hub key locks every entry (AES-GCM) on this device before it is saved or synced.
// - The hub key is itself locked twice: by your passphrase and by your recovery code (PBKDF2 + AES-GCM).
//   Only those locked copies are synced (users/{uid}/hubmeta/ring). Nobody can open them without one of the two.
// - Once unlocked, the key stays on this device (IndexedDB, not readable as text) until you tap Lock or sign out.
// - Supply plans, supply links and the day planner backup never include hub data.
// The code holds no student data. Test with made-up names.
import * as S from './sync.js?v=35';
import * as E from './engine.js?v=35';
import * as G from './google.js?v=35';

const LS_KEY = 'dayplans.hub.v1';
const PASS_ITER = 600000, CODE_ITER = 100000, MIN_PASS = 10;
const RING_AAD = 'dayplans-hub-key';
const LEVELS = ['R', '1-', '1', '1+', '2-', '2', '2+', '3-', '3', '3+', '4-', '4', '4+'];
// Report card learning skills scale: Excellent, Good, Satisfactory, Needs improvement.
const EGSN = ['E', 'G', 'S', 'N'];
const scaleOf = how => (how?.scale === 'egsn' ? EGSN : LEVELS);
const LS_SKILLS = ['Responsibility', 'Organization', 'Independent Work', 'Collaboration', 'Initiative', 'Self-Regulation'];
// Built-in template, always offered when adding a mark.
const LS_TPL = { id: 'builtin:ls', name: 'Learning skills (E, G, S, N)', subject: 'Learning Skills', tag: '',
  how: { score: null, level: false, rubric: LS_SKILLS.map((name, i) => ({ id: 'ls' + i, name })), check: [], comment: true, scale: 'egsn' } };
const CODES = { ABS: 'Absent', EXC: 'Excused', AWT: 'Awaiting' };
const TAGS = ['Test', 'Quiz', 'Exit ticket', 'Diagnostic', 'Assignment', 'Project', 'Presentation', 'Performance', 'Other'];
// Optional colour tag on an observation (a quick note): observation, conversation or product.
const OCP = { O: ['Observation', 'blue'], C: ['Conversation', 'green'], P: ['Product', 'orange'] };
// What kind of assessment a mark is, for the second line of its column header in your Assessment sheet.
const KIND_OF = { Test: 'OF learning', Quiz: 'OF learning', Project: 'OF learning', Presentation: 'OF learning', Performance: 'OF learning',
  'Exit ticket': 'FOR learning', Diagnostic: 'FOR learning', Assignment: 'FOR learning' };
const PROFILE = [['strengths', 'Strengths'], ['interests', 'Interests'], ['learns', 'How they learn best'], ['goals', 'Goals']];
const DEFAULTS = { classes: ['8A', '8B'], subjects: ['Math', 'Language', 'Science', 'Phys Ed', 'Drama', 'Dance'] };

const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const te = new TextEncoder(), td = new TextDecoder();
const rand = n => crypto.getRandomValues(new Uint8Array(n));
const b64 = buf => { let s = ''; new Uint8Array(buf).forEach(b => { s += String.fromCharCode(b); }); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const newId = () => Array.from(rand(12), b => (b % 36).toString(36)).join('');
const today = () => E.todayISO();
const fmt = d => (d ? E.fmtDate(d) : '');

// ---------------- state ----------------
let ctx = { render: () => {}, header: () => {}, toast: () => {}, active: () => false };
const h = {
  user: null, ring: null, ringState: 'idle', key: null, entries: {}, bad: 0, busy: '', err: '',
  setup: null,      // { code, raw, ring } while the recovery code is on screen
  mode: 'unlock',   // unlock | recover
  view: 'marks', subject: null, cls: '', markId: null, editSetup: false, marksView: 'list', notesCls: '',
  listCls: '', syncErr: false, needRender: false, newRow: null,
  sid: null, scope: '', stuCls: '', from: 'students', starter: {},
  parCls: '', parSid: '', editContact: null, confCls: '', round: null, withParents: false,
  unseen: null, eoyCls: '', eoyDone: {}, noteSid: '',
};
// What the hub read from your Google Sheets. Kept in memory only: shown, never saved or synced.
const g = { state: 'off', err: '', at: 0, obs: [], review: 0, title: {}, tabs: [], assess: {}, unmatched: [], writing: false, writeErr: '', backing: false };
let cache = blankCache(null);
function blankCache(uid) { return { uid, ring: null, docs: {}, pending: {}, since: 0 }; }
function loadCache(uid) {
  try { const c = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); if (c && c.uid === uid) return { ...blankCache(uid), ...c }; } catch {}
  return blankCache(uid);
}
function saveCache() { if (cache.uid) localStorage.setItem(LS_KEY, JSON.stringify(cache)); }

// ---------------- crypto ----------------
async function kdf(secret, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(secret), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(key, bytes, aad) {
  const iv = rand(12);
  const c = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, key, bytes);
  return { iv: b64(iv), c: b64(c) };
}
async function unseal(key, rec, aad) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(rec.iv), additionalData: te.encode(aad) }, key, unb64(rec.c)));
}
const normPass = p => String(p || '').normalize('NFC');
// Recovery code: 24 characters (120 bits), shown as six groups of four. Typing O for 0 or I/L for 1 is forgiven.
const CODE_ABC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function makeCode() { return Array.from(rand(24), b => CODE_ABC[b & 31]).join('').replace(/(.{4})(?=.)/g, '$1-'); }
function normCode(c) { return String(c || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1'); }
const useKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

async function lockWithPass(raw, pass) {
  const salt = rand(16);
  return { salt: b64(salt), iter: PASS_ITER, box: await seal(await kdf(normPass(pass), salt, PASS_ITER), raw, RING_AAD) };
}
async function lockWithCode(raw, code) {
  const salt = rand(16);
  return { salt: b64(salt), iter: CODE_ITER, box: await seal(await kdf(normCode(code), salt, CODE_ITER), raw, RING_AAD) };
}
async function openWithPass(ring, pass) { return unseal(await kdf(normPass(pass), unb64(ring.pass.salt), ring.pass.iter), ring.pass.box, RING_AAD); }
async function openWithCode(ring, code) { return unseal(await kdf(normCode(code), unb64(ring.rec.salt), ring.rec.iter), ring.rec.box, RING_AAD); }
async function keyFits(key, ring) {
  try { return td.decode(await unseal(key, ring.chk, 'check')) === 'ok'; } catch { return false; }
}

// ---------------- the key on this device ----------------
function idb() {
  return new Promise((res, rej) => {
    if (!globalThis.indexedDB) return rej(new Error('no IndexedDB'));
    const r = indexedDB.open('dayplans-hub', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function kv(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', mode), req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => { db.close(); res(req?.result); }; tx.onerror = tx.onabort = () => { db.close(); rej(tx.error); };
  });
}
async function keepKey(uid, key) { try { await kv('readwrite', s => s.put(key, 'key:' + uid)); } catch (e) { console.warn('Key kept for this visit only', e); } }
async function storedKey(uid) { try { return await kv('readonly', s => s.get('key:' + uid)) || null; } catch { return null; } }
async function dropKey(uid) { try { await kv('readwrite', s => s.delete('key:' + uid)); } catch {} }

// ---------------- entries and sync ----------------
let queue = Promise.resolve(), queued = 0, flushing = false, flushTimer = null;
function put(obj) {
  obj.t = Date.now();
  h.entries[obj.id] = obj;
  const text = JSON.stringify(obj), key = h.key, id = obj.id;
  queued++;
  queue = queue.then(async () => {
    cache.docs[id] = await seal(key, te.encode(text), id);
    cache.pending[id] = 1; saveCache(); flushSoon();
  }).catch(e => { console.error(e); ctx.toast('Could not save that. Try again.'); }).finally(() => { queued--; });
  ctx.header();
  afterChange(obj);
  return queue;
}
function remove(id) {
  delete h.entries[id];
  queue = queue.then(() => { cache.docs[id] = { del: true }; cache.pending[id] = 1; saveCache(); flushSoon(); });
  return queue;
}
function flushSoon() { clearTimeout(flushTimer); flushTimer = setTimeout(flush, 300); }
async function flush() {
  if (flushing || !h.user || !h.key) return;
  const ids = Object.keys(cache.pending); if (!ids.length) { ctx.header(); return; }
  flushing = true; ctx.header();
  let ok = true;
  for (const id of ids) {
    const rec = cache.docs[id];
    try { await S.hubPut(id, rec); if (cache.docs[id] === rec) delete cache.pending[id]; }
    catch (e) { console.error(e); ok = false; break; }
  }
  saveCache(); flushing = false; h.syncErr = !ok; ctx.header();
  if (ok && Object.keys(cache.pending).length) flushSoon();
}
export function waiting() { return Object.keys(cache.pending).length + queued; }

async function openDoc(id, rec) {
  if (rec.del) { delete h.entries[id]; return; }
  try { h.entries[id] = JSON.parse(td.decode(await unseal(h.key, rec, id))); }
  catch { delete h.entries[id]; h.bad++; }
}
async function openAll() {
  h.entries = {}; h.bad = 0;
  for (const [id, rec] of Object.entries(cache.docs)) await openDoc(id, rec);
}
async function onRemote(list) {
  let changed = false;
  for (const r of list) {
    cache.since = Math.max(cache.since, r.at || 0);
    if (cache.pending[r.id]) continue; // this device has a newer change waiting to go up
    const rec = r.del ? { del: true } : { c: r.c, iv: r.iv };
    const was = cache.docs[r.id];
    if (was && was.c === rec.c && !!was.del === !!rec.del) continue;
    cache.docs[r.id] = rec; changed = true;
    if (h.key) await openDoc(r.id, rec);
  }
  saveCache();
  if (changed) softRender();
}
function startWatch() {
  S.hubWatch(cache.since, list => { onRemote(list).catch(console.error); }, e => { console.error(e); h.syncErr = true; ctx.header(); })
    .catch(e => { console.error(e); h.syncErr = true; });
  flushSoon();
}
// Re-draw unless you're typing in a box; then wait until you leave it.
function softRender() {
  if (!ctx.active()) return;
  const a = document.activeElement;
  if (a && a.closest && a.closest('#main') && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) { h.needRender = true; return; }
  ctx.render();
}

// ---------------- sign-in, setup, unlock, lock ----------------
export function init(c) {
  ctx = { ...ctx, ...c };
  if (S.configured()) S.onUser(u => onUser(u).catch(e => { console.error(e); h.ringState = 'error'; softRender(); })).catch(console.error);
  window.addEventListener('online', () => flushSoon());
  document.addEventListener('focusout', () => setTimeout(() => {
    if (h.needRender && !(document.activeElement && document.activeElement.closest?.('#main') && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName))) { h.needRender = false; ctx.render(); }
  }, 0));
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('input', onQuickInput);
  document.addEventListener('keydown', onQuickKey);
}
async function onUser(u) {
  if (u && h.user && u.uid === h.user.uid && h.ringState !== 'error') return; // same person again: nothing to do
  S.hubUnwatch();
  h.key = null; h.entries = {}; h.setup = null; h.err = ''; h.sid = null;
  gClear(); if (!u) G.forget();
  h.user = u || null;
  if (!u) { h.ring = null; h.ringState = 'idle'; softRender(); return; }
  cache = loadCache(u.uid);
  h.ring = cache.ring; h.ringState = h.ring ? 'ready' : 'loading';
  softRender();
  try {
    const remote = await S.hubGetRing();
    if (remote) { h.ring = remote; cache.ring = remote; saveCache(); }
    else if (!h.ring) h.ring = null;
    h.ringState = 'ready';
  } catch (e) { console.error(e); if (!h.ring) { h.ringState = 'error'; softRender(); return; } h.ringState = 'ready'; }
  if (h.ring) {
    const k = await storedKey(u.uid);
    if (k && await keyFits(k, h.ring)) await unlocked(k, false);
    else if (k) await dropKey(u.uid); // locked by an older hub key
  }
  softRender();
}
async function unlocked(key, keep = true) {
  h.key = key; h.mode = 'unlock';
  if (keep) await keepKey(h.user.uid, key);
  await openAll();
  if (h.bad) console.warn(h.bad + ' hub entries could not be opened with this key');
  startWatch();
  if (G.connected() && gconf().clientId) gStart().catch(console.error);
  if (!ctx.active() && followUpsDue()) ctx.renderOther?.(); // so Today can show follow-ups due
}
export async function lock() {
  S.hubUnwatch();
  if (h.user) await dropKey(h.user.uid);
  h.key = null; h.entries = {}; h.mode = 'unlock'; h.sid = null;
  gClear(); G.forget();
  if (ctx.active()) ctx.render();
}
export function isUnlocked() { return !!h.key; }

async function busy(label, fn) {
  h.busy = label; h.err = ''; ctx.render();
  try { await fn(); } catch (e) { if (!e.userMsg) console.error(e); h.err = e.userMsg || 'Something went wrong. Check the connection and try again.'; }
  h.busy = ''; ctx.render();
}
const oops = msg => Object.assign(new Error(msg), { userMsg: msg });
function checkNewPass(a, b) {
  if (normPass(a).length < MIN_PASS) throw oops(`Use at least ${MIN_PASS} characters. A few random words work well.`);
  if (a !== b) throw oops('The two passphrases don’t match.');
}

// ---------------- helpers on entries ----------------
const all = k => Object.values(h.entries).filter(e => e.k === k);
function settings() { const s = h.entries.settings || {}; return { classes: s.classes?.length ? s.classes : DEFAULTS.classes, subjects: s.subjects?.length ? s.subjects : DEFAULTS.subjects }; }
function students(cls) {
  return all('student').filter(s => !s.gone && (!cls || s.cls === cls))
    .sort((a, b) => (a.cls || '').localeCompare(b.cls || '') || (a.order ?? 0) - (b.order ?? 0) || (a.name || '').localeCompare(b.name || ''));
}
const nameOf = id => h.entries[id]?.name || '(removed student)';
const marksFor = (subject, cls) => all('mark').filter(m => m.subject === subject && (!cls || (m.classes || []).includes(cls)))
  .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.made || 0) - (a.made || 0));
const pct = (score, out) => (score === '' || score == null || !out ? '' : Math.round(Number(score) / Number(out) * 1000) / 10);
// A score can have a second, modified total (e.g. out of 20 instead of 43). Each student's cell says which version they wrote.
const altOn = m => !!(m?.how?.score?.alt);
const isMod = (m, c) => altOn(m) && !!c?.mod;
const altLabel = m => m?.how?.score?.altLabel || 'Modified';
const outFor = (m, c) => (isMod(m, c) ? m.how.score.alt : m.how.score.out);
// "37/43 (86%)", "12/20 (60%) Modified", or "86%"
function scoreText(m, c, v, withPct = true) {
  const out = outFor(m, c);
  if (out == 100 && !isMod(m, c)) return `${v}%`;
  return `${v}/${out}${withPct ? ` (${pct(v, out)}%)` : ''}${isMod(m, c) ? ` ${altLabel(m)}` : ''}`;
}
const hasHow = how => how && (how.score || how.level || how.rubric?.length || how.check?.length || how.comment);
function cellFilled(m, c) {
  if (!c) return false;
  const how = m.how || {};
  return (how.score && c.score !== '' && c.score != null) || (how.level && c.level) ||
    (how.rubric || []).some(r => c.rub?.[r.id]) || (how.check || []).some(r => c.chk?.[r.id]) || (how.comment && c.comment);
}
// One short value for a student on a mark: the code, else the overall level, else the percent, else the rubric levels.
function summary(m, c) {
  if (!c) return '';
  if (c.code) return CODES[c.code];
  const how = m.how || {};
  if (how.level && c.level) return c.level;
  if (how.score && c.score !== '' && c.score != null) return scoreText(m, c, c.score);
  const rub = (how.rubric || []).map(r => c.rub?.[r.id] || '–');
  if (rub.some(x => x !== '–')) return rub.join(' · ');
  const chk = how.check || [];
  if (chk.some(r => c.chk?.[r.id])) return `${chk.filter(r => c.chk?.[r.id]).length}/${chk.length} done`;
  if (how.comment && c.comment) return '💬';
  return '';
}
function howText(how) {
  const out = [];
  if (how?.score) out.push((how.score.out == 100 ? 'Percent' : `Score out of ${how.score.out}`) + (how.score.alt ? ` (${how.score.altLabel || 'Modified'} out of ${how.score.alt})` : ''));
  const sc = how?.scale === 'egsn' ? ', E G S N' : '';
  if (how?.rubric?.length) out.push(`Rubric (${how.rubric.length} criteria${sc})`);
  if (how?.level) out.push(how.rubric?.length ? 'Overall level' : `Level${sc ? ' (E G S N)' : ''}`);
  if (how?.check?.length) out.push(`Checklist (${how.check.length})`);
  if (how?.comment) out.push('Comment');
  return out.join(' + ');
}
function markCounts(m) {
  const kids = (m.classes || []).flatMap(c => students(c));
  const n = { total: kids.length, marked: 0, ABS: 0, EXC: 0, AWT: 0, scores: [] };
  kids.forEach(s => {
    const c = m.grid?.[s.id];
    if (c?.code) n[c.code]++;
    else if (cellFilled(m, c)) { n.marked++; if (m.how?.score && c.score !== '' && c.score != null) n.scores.push(pct(c.score, outFor(m, c))); }
  });
  n.avg = n.scores.length ? Math.round(n.scores.reduce((a, b) => a + b, 0) / n.scores.length) : null;
  return n;
}

// ---------------- Google Sheets and Drive ----------------
function gconf() { return h.entries.google || {}; }
function setG(patch) { put({ ...gconf(), k: 'google', id: 'google', ...patch }); }
const gReady = () => !!(gconf().clientId && (gconf().obsId || gconf().assessId));
function gClear() {
  Object.assign(g, { state: 'off', err: '', at: 0, obs: [], review: 0, title: {}, tabs: [], assess: {}, unmatched: [], writing: false, writeErr: '', backing: false });
  clearTimeout(writeTimer); clearTimeout(backupTimer);
}
// Changes to marks go to your sheet a few seconds later; a backup is made once a day on days you use the hub.
let writeTimer = null, backupTimer = null;
function afterChange(obj) {
  if (!h.key || !G.connected()) return;
  if (obj.k === 'mark') { clearTimeout(writeTimer); writeTimer = setTimeout(() => writeMarks().catch(console.error), 4000); }
  if (obj.k !== 'google') { clearTimeout(backupTimer); backupTimer = setTimeout(() => backupIfDue().catch(console.error), 15000); }
}
async function gStart() {
  await gLoad();
  await writeMarks();
  await backupIfDue();
}
// Name matching: sheet names land on a student by their name box or any other names you gave them.
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[.,()]/g, ' ').replace(/\s+/g, ' ').trim();
function nameKey(name) { // "Alex Rogers" -> { full: "alex rogers", first: "alex", ini: "r" }
  const w = norm(name).split(' ').filter(Boolean);
  return { full: w.join(' '), first: w[0] || '', ini: w.length > 1 ? w[w.length - 1][0] : '' };
}
const namesOf = s => [s.name, ...String(s.aka || '').split(',')].map(x => x.trim()).filter(Boolean);
const ignoreKey = (raw, cls) => norm(raw) + '|' + (cls || '');
// Exact name first, then first name + last initial, then first name alone when one side has no last name.
// If two students fit at a step, it's left for you to pick.
function matchName(raw, cls) {
  const w = nameKey(raw); if (!w.full) return null;
  const pool = students(settings().classes.includes(cls) ? cls : '');
  const tests = [
    k => k.full === w.full,
    k => k.first === w.first && k.ini && w.ini && k.ini === w.ini,
    k => k.first === w.first && (!k.ini || !w.ini),
  ];
  for (const t of tests) {
    const hits = pool.filter(s => namesOf(s).some(n => t(nameKey(n))));
    if (hits.length === 1) return hits[0].id;
    if (hits.length > 1) return null;
  }
  return null;
}
function rematch() {
  const ign = new Set(gconf().ignore || []), seen = new Map();
  const miss = (raw, cls, where) => {
    const k = ignoreKey(raw, cls); if (ign.has(k)) return;
    if (!seen.has(k)) seen.set(k, { raw, cls, where: new Set(), n: 0 });
    const x = seen.get(k); x.where.add(where); x.n++;
  };
  g.obs.forEach(o => { o.sid = matchName(o.raw, o.cls); if (!o.sid) miss(o.raw, o.cls, 'Observation Tracker'); });
  Object.entries(g.assess).forEach(([tab, t]) => t.rows.forEach(r => { r.sid = matchName(r.raw, ''); if (!r.sid) miss(r.raw, '', 'Assessment: ' + tab); }));
  g.unmatched = [...seen.values()].map(x => ({ ...x, where: [...x.where].join(', ') })).sort((a, b) => a.raw.localeCompare(b.raw));
}
const ALIAS = { 'phys ed': ['gym', 'pe', 'phys. ed', 'physical education', 'health and physical education'], language: ['language arts', 'ela', 'literacy'] };
function tabFor(subject) {
  const t = (gconf().tabs || {})[subject];
  if (t === '-') return '';
  if (t && g.tabs.some(x => x.title === t)) return t;
  if (t && !g.tabs.length) return t;
  const want = [norm(subject), ...(ALIAS[norm(subject)] || [])];
  return (g.tabs.find(x => want.includes(norm(x.title))) || {}).title || '';
}
const sameSubject = (a, b) => { const x = norm(a), y = norm(b); return x === y || (ALIAS[x] || []).includes(y) || (ALIAS[y] || []).includes(x); };
function isoOf(v) {
  const t = String(v || '').trim(); if (!t) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t); if (m) return m[0];
  const d = new Date(t); if (isNaN(d)) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// An Assessment sheet tab: the header row is the one that starts with "Student"; names are in column A below it.
function parseAssess(rows) {
  const hr = rows.findIndex((r, i) => i < 8 && /^(student|students|name)s?$/i.test(String(r?.[0] || '').trim()));
  if (hr < 0) return null;
  const head = rows[hr] || [];
  const cols = head.map((x, i) => {
    if (!i || !String(x || '').trim()) return null;
    const [title, ...rest] = String(x).split('\n'); const sub = rest.join(' ').trim();
    return { col: i, title: title.trim(), sub, hub: /(^|·)\s*hub\s*$/i.test(sub), head: String(x) };
  }).filter(Boolean);
  const data = [];
  for (let i = hr + 1; i < rows.length; i++) { const raw = String(rows[i]?.[0] || '').trim(); if (raw) data.push({ raw, row: i + 1, vals: rows[i] }); }
  return { hr: hr + 1, cols, rows: data, width: head.length, last: rows.length };
}
async function gLoad() {
  const c = gconf(); if (!G.connected() || !gReady()) return;
  g.state = 'loading'; g.err = ''; softRender();
  try {
    if (c.obsId) {
      const meta = await G.tabs(c.obsId); g.title.obs = meta.title;
      const want = ['Observations', 'Needs Review'].filter(t => meta.tabs.some(x => x.title === t));
      const r = await G.read(c.obsId, want);
      const rows = r.Observations || [], hd = (rows[0] || []).map(norm), ix = n => hd.indexOf(n);
      const I = { date: ix('date'), stu: ix('student'), cls: ix('class'), subj: ix('subject'), unit: ix('unit'), exp: ix('expectation'), obs: ix('observation'), orig: ix('original note') };
      g.obs = rows.slice(1).map(x => ({ date: isoOf(x[I.date]), raw: String(x[I.stu] || '').trim(), cls: String(x[I.cls] || '').trim(), subject: String(x[I.subj] || '').trim(),
        unit: String(x[I.unit] || '').trim(), exp: String(x[I.exp] || '').trim(), text: String(x[I.obs] || x[I.orig] || '').trim() })).filter(o => o.raw && o.text);
      const nr = r['Needs Review'] || [], st = (nr[0] || []).map(norm).indexOf('status');
      g.review = nr.slice(1).filter(x => x.some(v => String(v).trim()) && (st < 0 ? true : !/^(filed|done|resolved)$/i.test(String(x[st] || '').trim()))).length;
    }
    if (c.assessId) {
      const meta = await G.tabs(c.assessId); g.title.assess = meta.title; g.tabs = meta.tabs;
      const want = [...new Set(settings().subjects.map(tabFor).filter(Boolean))];
      const r = await G.read(c.assessId, want);
      g.assess = {};
      want.forEach(t => { const p = parseAssess(r[t] || []); if (p) g.assess[t] = p; });
    }
    rematch();
    g.state = 'ok'; g.at = Date.now();
  } catch (e) { console.error(e); g.state = 'error'; g.err = e.userMsg || 'Could not read your sheets.'; }
  softRender();
}

// ---------------- marks into your Assessment sheet ----------------
const scaleName = how => (how?.scale === 'egsn' ? 'E G S N' : 'Level 1–4');
// Each way you marked it becomes one column: score, each rubric criterion, overall level, checklist, comment.
function markParts(m) {
  const how = m.how || {}, out = [];
  const code = c => (c?.code ? CODES[c.code] : null);
  if (how.score) out.push({ key: 'score', label: how.score.out == 100 ? '' : 'Score', scale: how.score.out == 100 ? 'Percent' : `x/${how.score.out}`,
    val: c => code(c) ?? (c?.score === '' || c?.score == null ? '' : isMod(m, c) ? `${Number(c.score)}/${how.score.alt}` : Number(c.score)) });
  (how.rubric || []).forEach(r => out.push({ key: 'r:' + r.id, label: r.name, scale: scaleName(how), val: c => code(c) ?? (c?.rub?.[r.id] || '') }));
  if (how.level) out.push({ key: 'level', label: how.rubric?.length ? 'Overall' : '', scale: scaleName(how), val: c => code(c) ?? (c?.level || '') });
  if (how.check?.length) out.push({ key: 'chk', label: 'Checklist', scale: `done of ${how.check.length}`,
    val: c => code(c) ?? ((how.check || []).some(k => c?.chk?.[k.id]) ? `${how.check.filter(k => c?.chk?.[k.id]).length}/${how.check.length}` : '') });
  if (how.comment) out.push({ key: 'comment', label: 'Comment', scale: 'comment', val: c => code(c) ?? (c?.comment || '') });
  return out;
}
const shortDate = d => { const x = new Date(d + 'T12:00'); return isNaN(x) ? d : x.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }); };
function headerFor(m, p, many) {
  const top = m.title + (many && p.label ? ': ' + p.label : '');
  return `${top}\n${[KIND_OF[m.tag], p.scale, shortDate(m.date), 'hub'].filter(Boolean).join(' · ')}`;
}
function hashOf(m) {
  const t = JSON.stringify([m.title, m.date, m.tag, m.subject, m.classes, m.how, m.grid]);
  let x = 5381; for (let i = 0; i < t.length; i++) x = ((x << 5) + x + t.charCodeAt(i)) | 0;
  return String(x);
}
const wantsWrite = m => gconf().assessId && gconf().write !== false && tabFor(m.subject) && hashOf(m) !== m.sheetHash;
function marksWaiting() { return gconf().assessId && gconf().write !== false ? all('mark').filter(m => tabFor(m.subject) && hashOf(m) !== m.sheetHash).length : 0; }
async function writeMarks() {
  if (g.writing || !h.key || !G.connected() || !g.tabs.length) return;
  const list = all('mark').filter(wantsWrite).sort((a, b) => (a.made || 0) - (b.made || 0));
  if (!list.length) return;
  g.writing = true; g.writeErr = ''; ctx.header();
  try { for (const m of list) await writeMark(m); }
  catch (e) { console.error(e); g.writeErr = e.userMsg || 'Could not add marks to your sheet.'; }
  g.writing = false; ctx.header(); softRender();
}
async function writeMark(m0) {
  const id = gconf().assessId, tab = tabFor(m0.subject);
  const m = h.entries[m0.id]; if (!m) return;
  const sent = hashOf(m);
  const rows = (await G.read(id, [tab]))[tab] || [];
  const t = parseAssess(rows);
  if (!t) throw oops(`I couldn’t find the row that starts with “Student” in the ${tab} tab, so nothing was added there.`);
  const parts = markParts(m), many = parts.length > 1, old = m.sheet?.tab === tab ? (m.sheet.cols || {}) : {};
  const headRow = rows[t.hr - 1] || [];
  let next = Math.max(t.width, 1);
  const used = new Set();
  const placed = parts.map(p => {
    const hd = headerFor(m, p, many);
    let col = headRow.findIndex((x, i) => i > 0 && !used.has(i) && (x === old[p.key] || x === hd));
    if (col < 0) col = next++;
    used.add(col); return { p, hd, col };
  });
  // Rows: each student in this mark's classes, on the row with their name, or a new row at the bottom.
  const rowOf = {};
  t.rows.forEach(r => { const sid = matchName(r.raw, ''); if (sid && !rowOf[sid]) rowOf[sid] = r.row; });
  const kids = (m.classes || []).flatMap(c => students(c));
  let lastRow = Math.max(t.hr, ...t.rows.map(r => r.row));
  const added = [];
  kids.forEach(s => { if (!rowOf[s.id]) { rowOf[s.id] = ++lastRow; added.push(s.name); } });
  const sidAt = {}; Object.entries(rowOf).forEach(([sid, r]) => { sidAt[r] = sid; });
  const inMark = new Set(kids.map(s => s.id));
  const cols = placed.map(({ p, hd, col }) => {
    const values = [hd];
    for (let r = t.hr + 1; r <= lastRow; r++) {
      const sid = sidAt[r];
      values.push(sid && inMark.has(sid) ? p.val(m.grid?.[sid]) : (rows[r - 1]?.[col] ?? ''));
    }
    return { col, top: t.hr, values };
  });
  if (added.length) cols.push({ col: 0, top: lastRow - added.length + 1, values: added });
  await G.writeColumns(id, tab, cols);
  const now = h.entries[m.id]; if (!now) return;
  const sheet = { tab, cols: Object.fromEntries(placed.map(x => [x.p.key, x.hd])) };
  put({ ...now, sheet, sheetHash: hashOf(now) === sent ? sent : now.sheetHash });
  if (hashOf(now) !== sent) { clearTimeout(writeTimer); writeTimer = setTimeout(() => writeMarks().catch(console.error), 2000); }
  // Keep what's shown in step with the sheet.
  const fresh = await G.read(id, [tab]).catch(() => null);
  if (fresh) { const p2 = parseAssess(fresh[tab] || []); if (p2) { g.assess[tab] = p2; rematch(); } }
}

// ---------------- automatic locked backups to your Drive ----------------
const backupName = d => `teacher-hub-locked-backup-${d}.json`;
const backupText = () => JSON.stringify({ kind: 'dayplans-hub-backup', made: Date.now(), ring: h.ring, docs: cache.docs });
async function backupIfDue(force = false) {
  const c = gconf();
  if (g.backing || !h.key || !G.connected() || !c.clientId) return;
  if (!force && (c.backup === false || c.lastBackup === today())) return;
  g.backing = true;
  try {
    await queue; // everything typed so far is locked first
    const folder = await G.ensureFolder(c.folder);
    await G.saveBackup(folder, backupName(today()), backupText());
    setG({ folder, lastBackup: today(), lastBackupAt: Date.now() });
    if (force) ctx.toast('Locked backup saved to your Google Drive');
  } catch (e) { console.error(e); if (force) ctx.toast(e.userMsg || 'Could not save the backup to Drive.'); }
  g.backing = false; softRender();
}

// ---------------- views ----------------
// ---------------- one student: everything in one place ----------------
function profileOf(sid) { return h.entries['prof_' + sid] || {}; }
function longValue(m, c) {
  if (!c) return '';
  if (c.code) return CODES[c.code];
  const parts = markParts(m).map(p => {
    let v = p.val(c); if (v === '' || v == null) return '';
    if (p.key === 'score') v = scoreText(m, c, c.score);
    return p.key === 'comment' ? `Comment: ${v}` : p.label ? `${p.label} ${v}` : String(v);
  }).filter(Boolean);
  return parts.join(' · ');
}
// Everything on one student, for one subject or all, oldest to newest.
function evidence(sid, scope) {
  const s = h.entries[sid]; if (!s) return [];
  const subs = scope ? [scope] : settings().subjects;
  const out = subs.map(subject => {
    const marks = all('mark').filter(m => m.subject === subject && (m.classes || []).includes(s.cls))
      .map(m => ({ date: m.date, kind: 'mark', unit: m.unit || '', title: m.title, tag: m.tag, value: longValue(m, m.grid?.[sid]), id: m.id }))
      .filter(x => x.value);
    const tab = g.state === 'ok' ? tabFor(subject) : '';
    const t = tab && g.assess[tab];
    const row = t && t.rows.find(r => r.sid === sid);
    const sheet = row ? t.cols.filter(c => !c.hub && String(row.vals[c.col] ?? '').trim()).map(c => ({ title: c.title, sub: c.sub, value: String(row.vals[c.col]).trim() })) : [];
    const obs = g.obs.filter(o => o.sid === sid && sameSubject(o.subject, subject))
      .map(o => ({ date: o.date, kind: 'obs', src: 'tracker', unit: o.unit, exp: o.exp, text: o.text }));
    const notes = all('note').filter(n => n.sid === sid && n.subject === subject)
      .map(n => ({ date: n.date, kind: 'obs', src: 'hub', tag: n.tag || '', text: n.text, unit: '' }));
    const timeline = [...marks, ...obs, ...notes].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    return { subject, sheet, sheetTab: tab, timeline };
  }).filter(x => scope || x.sheet.length || x.timeline.length);
  const general = all('note').filter(n => n.sid === sid && !n.subject).map(n => ({ date: n.date, kind: 'obs', src: 'hub', tag: n.tag || '', text: n.text, unit: '' }))
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  if (general.length) out.push({ subject: '', sheet: [], timeline: general });
  return out;
}
// Group a subject's dated evidence by unit, in the order units first came up.
function byUnit(list) {
  const groups = new Map();
  list.forEach(x => { const u = x.unit || ''; if (!groups.has(u)) groups.set(u, []); groups.get(u).push(x); });
  const named = [...groups.entries()].filter(([u]) => u), rest = groups.get('') || [];
  return named.length ? [...named, ...(rest.length ? [['Other evidence', rest]] : [])] : [['', rest]];
}
const lineOf = x => x.kind === 'mark'
  ? `${x.date || ''} · Mark: ${x.title}${x.tag ? ` (${x.tag})` : ''} · ${x.value}`
  : `${x.date || ''} · ${x.src === 'tracker' ? 'Observation (tracker)' : x.tag ? OCP[x.tag][0] : 'Note'}${x.exp ? ` · ${x.exp}` : ''}: ${x.text}`;
const starterFor = scope => `Here is Grade 8 ${scope ? scope.toLowerCase() + ' ' : ''}evidence for one student. Write a short learning profile.`;
function copyText(sid, scope, withParents = h.withParents) {
  const s = h.entries[sid], prof = profileOf(sid), ev = evidence(sid, scope);
  const lines = [h.starter[sid + '|' + scope] ?? starterFor(scope), '', `Student: ${s.name} (${s.cls})`, `Subjects: ${scope || 'all'}`];
  const p = PROFILE.filter(([k]) => prof[k]);
  if (p.length) { lines.push('', 'PROFILE'); p.forEach(([k, t]) => lines.push(`${t}: ${prof[k]}`)); }
  ev.forEach(sec => {
    if (!sec.sheet.length && !sec.timeline.length) return;
    lines.push('', (sec.subject || 'General notes').toUpperCase());
    if (sec.sheet.length) { lines.push('From the Assessment sheet (no dates):'); sec.sheet.forEach(x => lines.push(`- ${x.title}${x.sub ? ` (${x.sub})` : ''}: ${x.value}`)); }
    byUnit(sec.timeline).forEach(([u, list]) => { if (u) lines.push(`Unit: ${u}`); list.forEach(x => lines.push('- ' + lineOf(x))); });
  });
  if (!ev.some(sec => sec.sheet.length || sec.timeline.length)) lines.push('', `No ${scope ? scope + ' ' : ''}marks or observations yet.`);
  if (withParents) lines.push(...parentLines(sid));
  return lines.join('\n');
}

function viewStudents() {
  const cl = settings().classes;
  if (!cl.includes(h.stuCls)) h.stuCls = cl[0];
  const list = students(h.stuCls);
  const subjOf = sid => all('mark').filter(m => (m.classes || []).includes(h.entries[sid]?.cls) && cellFilled(m, m.grid?.[sid])).length;
  const obsN = sid => g.obs.filter(o => o.sid === sid).length + all('note').filter(n => n.sid === sid).length;
  return gCard('students') + classChips(h.stuCls, 'stuCls', false) + (list.length ? unseenCard() : '') + (list.length
    ? `<div class="list">${list.map(s => `<div class="item" data-h="openStudent" data-id="${s.id}"><span class="grow"><b>${esc(s.name || '(no name)')}</b>
        <span class="small muted">${subjOf(s.id)} marks · ${obsN(s.id)} observations</span></span><span class="muted">›</span></div>`).join('')}</div>`
    : `<div class="empty">No students in ${esc(h.stuCls)} yet. Add them in Class lists.</div>`);
}
function viewStudent() {
  const s = h.entries[h.sid];
  if (!s || s.gone) { h.view = 'students'; return viewStudents(); }
  const prof = profileOf(s.id), scope = h.scope, ev = evidence(s.id, scope);
  const key = s.id + '|' + scope;
  const item = x => x.kind === 'mark'
    ? `<div class="tl mark"><span class="when">${esc(fmt(x.date))}</span><span class="grow"><b>${esc(x.title)}</b>${x.tag ? ` <span class="extra-tag">${esc(x.tag)}</span>` : ''}<br><span class="small">${esc(x.value)}</span></span></div>`
    : `<div class="tl obs"><span class="when">${esc(fmt(x.date))}</span><span class="grow">${x.src === 'tracker' ? '<span class="src">Tracker</span>' : x.tag ? ocpChip(x.tag) : '<span class="src">Note</span>'}${x.exp ? ` <span class="small muted">${esc(x.exp)}</span>` : ''}<br>${esc(x.text)}</span></div>`;
  const secs = ev.map(sec => `<div class="card"><h3>${esc(sec.subject || 'General notes')}</h3>
    ${sec.sheet.length ? `<details><summary class="small"><b>${sec.sheet.length}</b> from your Assessment sheet (${esc(sec.sheetTab)} tab)</summary><div class="small">${sec.sheet.map(x => `<div class="row"><span class="grow">${esc(x.title)} <span class="muted">${esc(x.sub)}</span></span><b>${esc(x.value)}</b></div>`).join('')}</div></details>` : ''}
    ${byUnit(sec.timeline).map(([u, list]) => (u ? `<div class="section-title" style="margin-left:0">${esc(u)}</div>` : '') + list.map(item).join('')).join('') || (sec.sheet.length ? '' : '<p class="small muted">Nothing yet.</p>')}</div>`).join('');
  return `<div class="card"><div class="row"><button class="btn ghost sm" data-h="view" data-v="${BACK[h.from] ? h.from : 'students'}">‹ ${BACK[h.from] || 'Students'}</button></div>
    <h3 style="margin-top:6px">${esc(s.name)} <span class="small muted">${esc(s.cls)}</span></h3>
    <label class="field">Other names in your sheets (optional, separated by commas)<input class="input" value="${esc(s.aka || '')}" data-hchg="aka" data-id="${s.id}" placeholder="Alexander, Alex Rogers"></label></div>
    <details class="card" ${PROFILE.some(([k]) => prof[k]) ? '' : 'open'}><summary><b>Profile</b></summary>
      ${PROFILE.map(([k, t]) => `<label class="field">${t}<textarea rows="2" data-hchg="profile" data-id="${s.id}" data-f="${k}">${esc(prof[k] || '')}</textarea></label>`).join('')}
      <p class="small muted">Fill these in yourself, or paste back a draft you made from Copy all.</p></details>
    ${familyCard(s)}
    <div class="chips"><button class="${!scope ? 'on' : ''}" data-h="scope" data-s="">All subjects</button>${settings().subjects.map(x => `<button class="${x === scope ? 'on' : ''}" data-h="scope" data-s="${esc(x)}">${esc(x)}</button>`).join('')}</div>
    <div class="card"><h3>Copy all</h3>
      <label class="field">Starter line (edit it if you like)<textarea rows="2" data-hchg="starter" data-k="${esc(key)}">${esc(h.starter[key] ?? starterFor(scope))}</textarea></label>
      <label class="check"><input type="checkbox" data-hchg="withParents" ${h.withParents ? 'checked' : ''}> Include parent contacts and conference notes</label>
      <div class="row wrap"><button class="btn primary" data-h="copyAll">📋 Copy all${scope ? ' ' + esc(scope) : ''}</button><button class="btn" data-h="printStudent">🖨 Print view</button></div>
      <p class="small muted">Copies the starter line, the profile, every mark with its date and type, observations and your notes, grouped by subject and unit, oldest to newest. Parent contacts and conference notes go in only when the box above is ticked. Paste it into the board’s Gemini or Claude. The name is copied as you typed it.</p></div>
    ${g.state === 'ok' ? '' : `<p class="small muted pad">${gconf().clientId ? 'Connect Google to see your sheets here too.' : 'Your Observation Tracker and Assessment sheet show here once Google is set up (⚙ Hub → Google).'}</p>`}
    ${secs || `<div class="empty">Nothing for ${esc(s.name)}${scope ? ' in ' + esc(scope) : ''} yet.</div>`}`;
}
const ocpChip = t => (OCP[t] ? `<span class="ocp ocp-${OCP[t][1]}">${OCP[t][0]}</span>` : '');

// ---------------- spreadsheet export ----------------
function csvCell(v) {
  let t = String(v ?? '');
  if (/^[=+\-@\t]/.test(t) && !/^-?\d/.test(t)) t = "'" + t; // never runs as a formula when opened
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
function exportMarks(subjects, cls) {
  const classes = cls ? [cls] : settings().classes;
  const marks = all('mark').filter(m => subjects.includes(m.subject) && (m.classes || []).some(c => classes.includes(c)))
    .sort((a, b) => subjects.indexOf(a.subject) - subjects.indexOf(b.subject) || (a.date || '').localeCompare(b.date || '') || (a.made || 0) - (b.made || 0));
  const cols = marks.flatMap(m => { const ps = markParts(m); return ps.map(p => ({ m, p, head: `${subjects.length > 1 ? m.subject + ': ' : ''}${m.title}${ps.length > 1 && p.label ? ': ' + p.label : ''} (${m.date}${p.scale && p.scale !== 'comment' ? ', ' + p.scale : ''})` })); });
  const rows = [['Class', 'Student', ...cols.map(c => c.head)]];
  classes.forEach(c => students(c).forEach(s => rows.push([c, s.name, ...cols.map(({ m, p }) => ((m.classes || []).includes(c) ? p.val(m.grid?.[s.id]) : ''))])));
  const text = '﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = `hub-marks-${(subjects.length > 1 ? 'all-subjects' : subjects[0]).replace(/[^\w-]+/g, '-')}-${cls || 'all-classes'}-${today()}.csv`;
  a.click();
  return { marks: marks.length, rows: rows.length - 1 };
}

// ---------------- Google card (Students tab and ⚙ Hub) ----------------
function gCard(where) {
  const c = gconf();
  if (!c.clientId) return where === 'students' ? `<div class="card small"><b>Your Google Sheets</b><br>Set up Google once in ⚙ Hub → Google to see your Observation Tracker and Assessment sheet here.</div>` : '';
  const wait = marksWaiting();
  if (!G.connected()) return `<div class="card hub-g"><div class="row wrap"><span class="grow"><b>Google:</b> not connected on this visit${wait ? ` · ${wait} mark${wait > 1 ? 's' : ''} waiting to go to your sheet` : ''}</span>
    <button class="btn primary sm" data-h="gConnect">🔗 Connect Google</button></div></div>`;
  if (!c.obsId && !c.assessId) return `<div class="card hub-g small"><b>Google is connected, but no sheet link is saved.</b> Paste your Observation Tracker link in ⚙ Hub → Google, then tap Save.</div>`;
  if (g.state === 'off') { g.state = 'loading'; setTimeout(() => gLoad().catch(console.error), 0); }
  const bits = [];
  if (g.state === 'loading') bits.push('Reading your sheets…');
  if (g.state === 'error') bits.push(`⚠ ${esc(g.err)}`);
  if (g.state === 'ok') bits.push(`Read at ${new Date(g.at).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' })}`);
  if (g.state === 'ok' && c.obsId) bits.push(`${g.obs.length} observations`);
  if (g.review) bits.push(`<b>${g.review}</b> waiting in Needs Review`);
  if (g.writing) bits.push('Adding marks to your sheet…'); else if (wait) bits.push(`${wait} mark${wait > 1 ? 's' : ''} waiting to go to your sheet`);
  if (g.writeErr) bits.push(`⚠ ${esc(g.writeErr)}`);
  const um = g.unmatched;
  return `<div class="card hub-g"><div class="row wrap"><span class="grow small">${bits.join(' · ')}</span><button class="btn sm" data-h="gRefresh">↻ Refresh</button></div>
    ${um.length ? `<details ${where === 'students' ? 'open' : ''}><summary class="small"><b>${um.length} name${um.length > 1 ? 's' : ''} in your sheets to match</b></summary>
      <p class="small muted">Pick the student each name belongs to. I remember it as one of their other names.</p>
      ${um.slice(0, 40).map((u, i) => `<div class="row wrap hub-match"><span class="grow"><b>${esc(u.raw)}</b> <span class="small muted">${esc(u.cls || '')} · ${esc(u.where)} · ${u.n} row${u.n > 1 ? 's' : ''}</span></span>
        <select class="hub-in" data-hchg="matchPick" data-i="${i}"><option value="">Pick a student…</option>${students(settings().classes.includes(u.cls) ? u.cls : '').map(s => `<option value="${s.id}">${esc(s.name)} (${esc(s.cls)})</option>`).join('')}</select>
        <button class="btn ghost sm" data-h="matchIgnore" data-i="${i}">Not one of mine</button></div>`).join('')}
      ${um.length > 40 ? `<p class="small muted">${um.length - 40} more after these.</p>` : ''}</details>` : ''}</div>`;
}
function viewGoogleSettings() {
  const c = gconf();
  const subj = settings().subjects;
  return `<div class="card" id="gset"><h3>Google: your sheets and backups</h3>
    <p class="small muted">The hub talks to Google straight from this page with your own Google sign-in. Setting it up needs a free Google Cloud project, once (README, step 6). Then paste the client ID here.</p>
    <label class="field">Google client ID<input id="gClient" class="input" value="${esc(c.clientId || '')}" placeholder="1234-abc.apps.googleusercontent.com" autocomplete="off" spellcheck="false"></label>
    <label class="field">Observation Tracker link<input id="gObs" class="input" value="${c.obsId ? `https://docs.google.com/spreadsheets/d/${esc(c.obsId)}/edit` : ''}" placeholder="Paste the sheet’s link"></label>
    <label class="field">Assessment sheet link<input id="gAssess" class="input" value="${c.assessId ? `https://docs.google.com/spreadsheets/d/${esc(c.assessId)}/edit` : ''}" placeholder="Paste the sheet’s link"></label>
    <label class="check"><input type="checkbox" id="gWrite" ${c.write === false ? '' : 'checked'}> Add new hub marks to the Assessment sheet, as new columns at the end of the subject’s tab</label>
    <label class="check"><input type="checkbox" id="gBackup" ${c.backup === false ? '' : 'checked'}> Save a locked backup to my Google Drive once a day when I use the hub</label>
    <div class="row wrap"><button class="btn" data-h="gSave">Save</button>
      ${c.clientId ? (G.connected() ? '<button class="btn ghost" data-h="gDisconnect">Disconnect Google on this device</button>' : '<button class="btn primary" data-h="gConnect">🔗 Connect Google</button>') : ''}</div>
    ${c.assessId && g.tabs.length ? `<div class="section-title" style="margin-left:0">Which tab each subject uses</div>
      ${g.title.assess ? `<p class="small muted">Sheet: ${esc(g.title.assess)}</p>` : ''}
      ${subj.map(x => `<label class="field">${esc(x)}<select class="hub-in" data-hchg="gTab" data-s="${esc(x)}"><option value="-">Not in the sheet</option>${g.tabs.map(t => `<option ${tabFor(x) === t.title ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select></label>`).join('')}` : ''}
    ${c.clientId ? `<div class="section-title" style="margin-left:0">Backups in Drive</div>
      <p class="small">${c.lastBackup ? `Last saved ${esc(fmt(c.lastBackup))} in the “${G.FOLDER}” folder.` : 'None saved yet.'} The last four weeks are kept.</p>
      <button class="btn" data-h="gBackupNow" ${G.connected() ? '' : 'disabled'}>Back up now</button>` : ''}
    </div>`;
}


export function title() { return 'Assessment'; }
export function headerExtra() {
  if (!h.key) return h.user && h.ring ? '<span class="sync">🔒 Locked</span>' : '';
  const n = waiting();
  const s = h.syncErr ? '⚠ Not synced yet' : n ? (navigator.onLine === false ? `Offline · ${n} waiting` : 'Saving…') : '✓ Synced';
  return `<span class="sync">${s}</span><button data-h="lock" aria-label="Lock the hub">🔒 Lock</button>`;
}
export function view() {
  document.body.classList.toggle('hub-wide', !!(h.key && h.view === 'mark' && !h.editSetup) || (h.key && h.view === 'marks' && h.marksView === 'grid'));
  if (!S.configured()) return `<div class="card"><h3>Turn on sync first</h3><p>The teacher hub keeps its locked data in your sync account, so it needs sync. See Settings → Sync.</p></div>`;
  if (!h.user) return `<div class="card"><h3>🔐 Teacher hub</h3><p>Sign in first, with the same email and password as your day plans.</p>
    <button class="btn primary" data-act="tab" data-tab="setup">Go to Settings → Sync</button></div>`;
  if (h.setup) return viewRecoveryCode();
  if (h.ringState === 'loading' || h.ringState === 'idle') return '<p class="muted pad">Loading…</p>';
  if (h.ringState === 'error') return `<div class="card"><h3>Can’t reach your hub</h3><p>Check the internet connection, then try again.</p><button class="btn" data-h="retry">Try again</button></div>`;
  if (!h.ring) return viewFirstSetup();
  if (!h.key) return h.mode === 'recover' ? viewRecover() : viewUnlock();
  const due = followUpsDue();
  const tabs = [['marks', 'Marks'], ['students', 'Students'], ['parents', `Parents${due ? ` (${due})` : ''}`], ['confs', 'Conferences'], ['classes', 'Class lists'], ['notes', 'Quick notes'], ['settings', '⚙ Hub']];
  const cur = h.view === 'mark' ? 'marks' : h.view === 'student' ? (BACK[h.from] ? h.from : 'students') : h.view === 'conf' ? 'confs' : h.view;
  let html = `<div class="chips hub-tabs">${tabs.map(([v, t]) => `<button class="${cur === v ? 'on' : ''}" data-h="view" data-v="${v}">${t}</button>`).join('')}</div>`;
  if (h.bad) html += `<div class="banner warn">${h.bad} saved item${h.bad > 1 ? 's' : ''} could not be opened on this device.</div>`;
  html += ({ marks: viewMarks, mark: viewMark, classes: viewClasses, notes: viewNotes, settings: viewSettings, students: viewStudents, student: viewStudent, parents: viewParents, confs: viewConfs, conf: viewConf })[h.view]();
  return html;
}
const errBox = () => (h.err ? `<div class="banner bad">${esc(h.err)}</div>` : '');
const busyBtn = (label, attrs, cls = 'primary') => `<button class="btn ${cls}" ${attrs} ${h.busy ? 'disabled' : ''}>${h.busy || label}</button>`;

function viewFirstSetup() {
  return `<div class="card"><h3>🔐 Set up your teacher hub</h3>
    <p>Your class lists and marks are locked on this device with a passphrase before they sync. Firebase, Google and I only ever see scrambled text.</p>
    <p class="small muted">Pick a passphrase only you know, different from your sign-in password. A few random words work well, like “maple kettle orbit tuesday”. You type it once on each device.</p>
    ${errBox()}
    <form data-hform="create">
      <label class="field">Passphrase<input id="hp1" type="password" autocomplete="new-password" minlength="${MIN_PASS}"></label>
      <label class="field">Passphrase again<input id="hp2" type="password" autocomplete="new-password"></label>
      ${busyBtn('Create my passphrase', 'type="submit"')}
    </form></div>`;
}
function viewRecoveryCode() {
  return `<div class="card"><h3>Your recovery code</h3>
    <p>If you ever forget your passphrase, this code is the only way back in. Nobody else can reset it, including me or Google.</p>
    <div class="hub-code" id="hubCode">${esc(h.setup.code)}</div>
    <div class="row wrap"><button class="btn" data-h="copyCode">Copy</button><button class="btn" data-h="printCode">🖨 Print</button></div>
    <p class="small muted">Print it or write it down and keep it at home, away from school. Don’t save it in the same place as your passphrase.</p>
    ${errBox()}
    <label class="check"><input type="checkbox" id="hubSaved" data-hchg="codeSaved"> I’ve written it down or printed it</label>
    ${busyBtn(h.setup.change ? 'Done, use this code' : 'Done, open my hub', 'data-h="finishSetup" id="hubFinish" disabled')}
    ${h.setup.change ? '<button class="btn ghost" data-h="cancelCode">Cancel, keep my old code</button>' : ''}</div>`;
}
function viewUnlock() {
  return `<div class="card"><h3>🔒 Unlock your teacher hub</h3>
    <p class="small muted">Type your hub passphrase. This device stays unlocked until you tap Lock or sign out.</p>
    ${errBox()}
    <form data-hform="unlock">
      <label class="field">Passphrase<input id="hpu" type="password" autocomplete="current-password" autofocus></label>
      ${busyBtn('Unlock', 'type="submit"')}
    </form>
    <button class="btn ghost" data-h="mode" data-m="recover">Forgot it? Use your recovery code</button></div>`;
}
function viewRecover() {
  return `<div class="card"><h3>Use your recovery code</h3>
    <p class="small muted">Type the code you printed or wrote down, then pick a new passphrase. Your recovery code stays the same.</p>
    ${errBox()}
    <form data-hform="recover">
      <label class="field">Recovery code<input id="hrc" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"></label>
      <label class="field">New passphrase<input id="hp1" type="password" autocomplete="new-password"></label>
      <label class="field">New passphrase again<input id="hp2" type="password" autocomplete="new-password"></label>
      ${busyBtn('Unlock and save new passphrase', 'type="submit"')}
    </form>
    <button class="btn ghost" data-h="mode" data-m="unlock">Back</button></div>`;
}

function subjectChips() {
  const subs = settings().subjects;
  if (!subs.includes(h.subject)) h.subject = subs[0];
  return `<div class="chips">${subs.map(s => `<button class="${s === h.subject ? 'on' : ''}" data-h="subject" data-s="${esc(s)}">${esc(s)}</button>`).join('')}</div>`;
}
function classChips(cur, act, withAll = true) {
  const cl = settings().classes;
  return `<div class="chips">${withAll ? `<button class="${!cur ? 'on' : ''}" data-h="${act}" data-c="">All classes</button>` : ''}${cl.map(c => `<button class="${c === cur ? 'on' : ''}" data-h="${act}" data-c="${esc(c)}">${esc(c)}</button>`).join('')}</div>`;
}

function viewMarks() {
  if (!students().length) return `<div class="card"><h3>Start with your class lists</h3><p>Add your students once in Class lists, and they show up in every mark.</p>
    <button class="btn primary" data-h="view" data-v="classes">Go to Class lists</button></div>`;
  let html = subjectChips() + classChips(h.cls, 'cls');
  const marks = marksFor(h.subject, h.cls);
  html += `<div class="row wrap hub-bar"><button class="btn primary" data-h="newMark">+ Add new mark</button>
    <button class="btn sm" data-h="exportCsv" title="Download this subject's marks as a spreadsheet">⬇ Spreadsheet</button>
    <span class="grow"></span>
    <div class="chips hub-mini"><button class="${h.marksView === 'list' ? 'on' : ''}" data-h="marksView" data-v="list">List</button><button class="${h.marksView === 'grid' ? 'on' : ''}" data-h="marksView" data-v="grid">Class view</button></div></div>`;
  // Follow up: Absent and Awaiting in this subject
  const follow = [];
  marks.forEach(m => (m.classes || []).filter(c => !h.cls || c === h.cls).flatMap(c => students(c)).forEach(s => {
    const code = m.grid?.[s.id]?.code; if (code === 'ABS' || code === 'AWT') follow.push({ m, s, code });
  }));
  if (follow.length) html += `<details class="card hub-follow"><summary><b>Follow up:</b> ${follow.filter(f => f.code === 'ABS').length} Absent, ${follow.filter(f => f.code === 'AWT').length} Awaiting in ${esc(h.subject)}</summary>
    <div class="list">${follow.map(f => `<div class="item" data-h="openMark" data-id="${f.m.id}"><span class="grow"><b>${esc(f.s.name)}</b> <span class="small muted">${esc(f.s.cls)}</span><br><span class="small">${esc(f.m.title)} · ${esc(fmt(f.m.date))}</span></span><span class="code-tag code-${f.code}">${CODES[f.code]}</span></div>`).join('')}</div></details>`;
  const tab = g.state === 'ok' ? tabFor(h.subject) : '', sheetCols = tab && g.assess[tab] ? g.assess[tab].cols.filter(c => !c.hub) : [];
  if (gconf().clientId && !G.connected() && marksWaiting()) html += `<div class="banner info small">${marksWaiting()} mark${marksWaiting() > 1 ? 's are' : ' is'} waiting to go to your Assessment sheet. <a href="#" data-h="gConnect">Connect Google</a></div>`;
  if (g.writeErr) html += `<div class="banner warn small">${esc(g.writeErr)}</div>`;
  if (h.marksView === 'grid' && (marks.length || sheetCols.length)) return html + classView(marks, tab, sheetCols);
  if (sheetCols.length) html += `<p class="small muted pad" style="padding-top:0">Plus ${sheetCols.length} mark${sheetCols.length > 1 ? 's' : ''} from the ${esc(tab)} tab of your Assessment sheet. Class view shows them.</p>`;
  if (!marks.length) return html + `<div class="empty">No ${esc(h.subject)} marks${h.cls ? ' for ' + esc(h.cls) : ''} added in the hub yet.</div>`;
  html += `<div class="list">${marks.map(m => {
    const n = markCounts(m);
    const bits = [`${n.marked}/${n.total} marked`];
    if (n.ABS) bits.push(`${n.ABS} Absent`); if (n.AWT) bits.push(`${n.AWT} Awaiting`); if (n.EXC) bits.push(`${n.EXC} Excused`);
    if (n.avg != null) bits.push(`average ${n.avg}%`);
    return `<div class="item" data-h="openMark" data-id="${m.id}"><div class="when">${esc(fmt(m.date))}</div><div class="grow">
      <div><b>${esc(m.title)}</b>${m.tag ? ` <span class="extra-tag">${esc(m.tag)}</span>` : ''} <span class="small muted">${esc((m.classes || []).join(', '))}</span></div>
      <div class="small muted">${esc(howText(m.how))}</div><div class="small">${bits.join(' · ')}</div></div></div>`;
  }).join('')}</div>`;
  return html;
}
function classView(marks, tab, sheetCols = []) {
  const cols = [...marks].reverse(); // oldest on the left
  const groups = (h.cls ? [h.cls] : settings().classes).map(c => [c, students(c)]).filter(([, l]) => l.length);
  const t = tab && g.assess[tab];
  const rowOf = sid => t && t.rows.find(r => r.sid === sid);
  const obsN = sid => g.obs.filter(o => o.sid === sid && sameSubject(o.subject, h.subject)).length + all('note').filter(n => n.sid === sid && n.subject === h.subject).length;
  const n = 1 + sheetCols.length + cols.length + 1;
  return `<div class="hub-scroll"><table class="hub-grid hub-overview"><thead><tr><th class="sticky">Student</th>${sheetCols.map(c => `<th class="sheet" title="${esc(c.sub)}">${esc(c.title)}<div class="small muted">sheet</div></th>`).join('')}${cols.map(m => `<th><a href="#" data-h="openMark" data-id="${m.id}">${esc(m.title)}</a><div class="small muted">${esc(fmt(m.date))}</div></th>`).join('')}<th>Obs.</th></tr></thead>
    <tbody>${groups.map(([c, list]) => `<tr class="grp"><td class="sticky" colspan="1">${esc(c)}</td><td colspan="${n - 1}"></td></tr>` + list.map(s => {
      const r = rowOf(s.id), k = obsN(s.id);
      return `<tr><td class="sticky"><a href="#" data-h="openStudent" data-id="${s.id}" data-from="marks">${esc(s.name)}</a></td>${sheetCols.map(sc => `<td class="sheet">${esc(r ? r.vals[sc.col] ?? '' : '')}</td>`).join('')}${cols.map(m => {
        if (!(m.classes || []).includes(s.cls)) return '<td class="na"></td>';
        const x = m.grid?.[s.id]; return `<td class="${x?.code ? 'code-' + x.code : ''}">${esc(summary(m, x))}</td>`;
      }).join('')}<td class="ctr">${k ? `<a href="#" data-h="openStudent" data-id="${s.id}" data-from="marks" data-scope="${esc(h.subject)}">${k}</a>` : '<span class="muted">0</span>'}</td></tr>`;
    }).join('')).join('')}</tbody></table></div>
    <p class="small muted pad" style="padding-top:0">${sheetCols.length ? 'Grey columns come from your Assessment sheet. ' : ''}Obs. counts observations and notes in ${esc(h.subject)}; tap a number or a name to see them.</p>`;
}
// Add new mark: the setup (draft) and the grid
let draft = null;
function blankDraft() {
  const cl = settings().classes;
  return { k: 'mark', id: newId(), subject: h.subject || settings().subjects[0], classes: h.cls ? [h.cls] : [...cl], title: '', date: today(), tag: '', exp: '', unit: '',
    how: { score: null, level: false, rubric: [], check: [], comment: false }, grid: {}, made: Date.now(), isNew: true, saveTpl: false, tplName: '' };
}
function viewMark() {
  const m = h.entries[h.markId];
  if (h.editSetup || !m) return viewMarkSetup();
  const how = m.how || {};
  const groups = (m.classes || []).map(c => [c, students(c)]).filter(([, l]) => l.length);
  const crit = how.rubric || [], chk = how.check || [];
  const head = ['<th class="sticky">Student</th>', '<th>Code</th>'];
  if (how.score) head.push(`<th>${how.score.out == 100 ? '%' : `Score /${esc(how.score.out)}`}</th>`);
  if (altOn(m)) head.push(`<th title="Wrote the ${esc(altLabel(m))} version, out of ${esc(how.score.alt)}">${esc(altLabel(m))} /${esc(how.score.alt)}</th>`);
  crit.forEach(r => head.push(`<th>${esc(r.name)}</th>`));
  if (how.level) head.push(`<th>${crit.length ? 'Overall' : 'Level'}</th>`);
  chk.forEach(r => head.push(`<th>${esc(r.name)}</th>`));
  if (how.comment) head.push('<th class="wide">Comment</th>');
  const lvlSel = (v, attrs) => `<select class="hub-in" ${attrs}><option value=""></option>${scaleOf(how).map(l => `<option ${l === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const row = s => {
    const c = m.grid?.[s.id] || {}, dis = c.code ? 'disabled' : '', a = f => `data-hchg="cell" data-s="${s.id}" data-f="${f}" ${dis}`;
    let r = `<tr class="${c.code ? 'coded code-' + c.code : ''}" data-row="${s.id}"><td class="sticky">${esc(s.name)}</td>
      <td><select class="hub-in code-sel" data-hchg="cell" data-s="${s.id}" data-f="code"><option value=""></option>${Object.entries(CODES).map(([k, t]) => `<option value="${k}" ${c.code === k ? 'selected' : ''}>${t}</option>`).join('')}</select></td>`;
    if (how.score) r += `<td class="nowrap"><input class="hub-in num" type="number" inputmode="decimal" step="any" min="0" value="${esc(c.score ?? '')}" ${a('score')}>${how.score.out != 100 || altOn(m) ? `<span class="small muted pctv">${c.score !== '' && c.score != null ? pct(c.score, outFor(m, c)) + '%' : ''}</span>` : ''}</td>`;
    if (altOn(m)) r += `<td class="ctr"><input type="checkbox" class="hub-chk" ${c.mod ? 'checked' : ''} ${a('mod')}></td>`;
    crit.forEach(k => { r += `<td>${lvlSel(c.rub?.[k.id] || '', a('rub') + ` data-r="${k.id}"`)}</td>`; });
    if (how.level) r += `<td>${lvlSel(c.level || '', a('level'))}</td>`;
    chk.forEach(k => { r += `<td class="ctr"><input type="checkbox" class="hub-chk" ${c.chk?.[k.id] ? 'checked' : ''} ${a('chk')} data-r="${k.id}"></td>`; });
    if (how.comment) r += `<td class="wide"><input class="hub-in" value="${esc(c.comment || '')}" ${a('comment')}></td>`;
    return r + '</tr>';
  };
  const n = markCounts(m);
  return `<div class="card"><div class="row"><button class="btn ghost sm" data-h="view" data-v="marks">‹ ${esc(m.subject)} marks</button><span class="grow"></span><button class="btn sm" data-h="editSetup">Edit setup</button></div>
    <h3 style="margin-top:6px">${esc(m.title)}${m.tag ? ` <span class="extra-tag">${esc(m.tag)}</span>` : ''}</h3>
    <div class="small muted">${esc(m.subject)} · ${esc((m.classes || []).join(', '))} · ${esc(fmt(m.date))} · ${esc(howText(how))}${m.exp ? ` · ${esc(m.exp)}` : ''}</div>
    <div class="small" id="hubCounts">${countsLine(n)}</div></div>
    <p class="small muted pad" style="padding-top:0;padding-bottom:6px">Blank means not marked yet. Absent and Awaiting show under Follow up. Excused is left out of the average.${altOn(m) ? ` Tick ${esc(altLabel(m))} for anyone who wrote the version out of ${esc(how.score.alt)}; their percent and the class average use that total.` : ''} Everything saves as you go.</p>
    ${groups.length ? quickBox(m) : ''}
    <div class="hub-scroll"><table class="hub-grid"><thead><tr>${head.join('')}</tr></thead>
    <tbody>${groups.map(([c, list]) => (groups.length > 1 ? `<tr class="grp"><td class="sticky">${esc(c)}</td><td colspan="${head.length - 1}"></td></tr>` : '') + list.map(row).join('')).join('')}</tbody></table></div>
    ${groups.length ? '' : '<div class="empty">No students in these classes yet. Add them in Class lists.</div>'}`;
}
// Quick entry: type the first letters of a name, then the mark, then Enter.
const quick = { sel: 0, log: [], markId: null, f: null };
const squash = x => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
function quickFields(m) {
  const how = m.how || {}, out = [];
  if (how.score) out.push({ f: 'score', label: how.score.out == 100 ? 'Percent' : `Score /${how.score.out}` });
  if (how.level) out.push({ f: 'level', label: how.rubric?.length ? 'Overall level' : 'Level' });
  (how.rubric || []).forEach(r => out.push({ f: 'rub', r: r.id, label: r.name }));
  if (how.comment) out.push({ f: 'comment', label: 'Comment' });
  return out;
}
const fieldKey = x => x.f + (x.r ? ':' + x.r : '');
function quickField(m) {
  const list = quickFields(m);
  if (quick.markId !== m.id) { quick.markId = m.id; quick.f = null; quick.log = []; quick.sel = 0; }
  return list.find(x => fieldKey(x) === quick.f) || list[0];
}
// "al 37", "al37", "alexr 4+", "al abs" -> name letters and the value
function quickParse(text) {
  const t = String(text || '').trim();
  const m = t.match(/^([^\s\d]+)\s*(.*)$/) || ['', '', t];
  return { q: squash(m[1]), v: m[2].trim() };
}
function quickMatches(m, q) {
  if (!q) return [];
  const kids = (m.classes || []).flatMap(c => students(c));
  return kids.filter(s => namesOf(s).some(n => squash(n).startsWith(q)));
}
// The student picked: unmarked ones first, then arrow keys move along the list.
function quickOrder(m, list) {
  const f = quickField(m), has = s => { const c = m.grid?.[s.id]; return !!(c && (c.code || (f && quickVal(m, c, f) !== ''))); };
  return [...list.filter(s => !has(s)), ...list.filter(has)];
}
function quickVal(m, c, f) {
  if (!c) return '';
  if (c.code) return CODES[c.code];
  if (f.f === 'score') return c.score === '' || c.score == null ? '' : scoreText(m, c, c.score, false);
  if (f.f === 'level') return c.level || '';
  if (f.f === 'rub') return c.rub?.[f.r] || '';
  if (f.f === 'comment') return c.comment || '';
  return '';
}
const CODE_WORDS = { ab: 'ABS', abs: 'ABS', absent: 'ABS', ex: 'EXC', exc: 'EXC', excused: 'EXC', aw: 'AWT', awt: 'AWT', awaiting: 'AWT' };
// What the typed value means for this field: { code } or { val } or { err }
function quickValue(m, f, v, c) {
  const code = CODE_WORDS[v.toLowerCase()];
  if (code) return { code };
  if (!v) return { err: 'Type the mark after the name.' };
  if (f.f === 'score') {
    // "12/20" picks the modified version, "37/43" the regular one; a bare number keeps whichever the student has.
    const tot = v.match(/\/\s*(\d+(?:\.\d+)?)\s*$/), sc = m.how.score;
    let mod;
    if (tot && altOn(m)) { const t = Number(tot[1]); if (t === Number(sc.alt)) mod = true; else if (t === Number(sc.out)) mod = false; }
    const out = mod === undefined ? outFor(m, c) : mod ? sc.alt : sc.out;
    const num = v.replace(/%$/, '').replace(new RegExp('\\s*/\\s*' + out + '$'), '');
    if (!/^\d+(\.\d+)?$/.test(num)) return { err: `“${v}” isn’t a number.` };
    const n = Number(num);
    return { val: n, mod, warn: n > out ? `That’s more than ${out}.` : '' };
  }
  if (f.f === 'level' || f.f === 'rub') {
    const want = v.replace(/\s+/g, '').toUpperCase(), lv = scaleOf(m.how).find(l => l.toUpperCase() === want);
    return lv ? { val: lv } : { err: `Use one of ${scaleOf(m.how).join(' ')}.` };
  }
  return { val: v };
}
function quickBox(m) {
  const list = quickFields(m), f = quickField(m);
  if (!f) return '';
  return `<div class="card hub-quick"><form data-hform="quick" autocomplete="off" class="row wrap">
    <label class="field grow" style="margin:0">Quick entry: first letters of a name, the mark, then Enter
      <input id="hubQuick" class="input" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done" placeholder="${f.f === 'score' ? 'al 37' : f.f === 'comment' ? 'al Great work' : 'al 3+'}"></label>
    ${list.length > 1 ? `<label class="field" style="margin:0">Goes into<select id="hubQuickF" class="hub-in" data-hchg="quickF">${list.map(x => `<option value="${esc(fieldKey(x))}" ${fieldKey(x) === fieldKey(f) ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>` : ''}
    </form>
    <div id="hubQuickOut" class="small hub-quick-out">${quickHint(m)}</div>
    <div id="hubQuickLog" class="small muted">${quickLogHtml()}</div></div>`;
}
const quickHint = m => `Type a few letters of a name. Up and down arrows pick between names that match. Type abs, exc or awt for Absent, Excused or Awaiting.${altOn(m) ? ` Type 12/${esc(m.how.score.alt)} to mark someone as ${esc(altLabel(m))}.` : ''}`;
const quickLogHtml = () => quick.log.slice(0, 5).map(x => `✓ ${esc(x)}`).join('<br>');
function quickPreview() {
  const m = h.entries[h.markId], inp = $('#hubQuick'), out = $('#hubQuickOut'); if (!m || !inp || !out) return;
  const { q, v } = quickParse(inp.value), f = quickField(m);
  if (!q) { out.innerHTML = quickHint(m); return; }
  const list = quickOrder(m, quickMatches(m, q));
  if (!list.length) { out.innerHTML = `<span class="warn">No student starts with “${esc(q)}”.</span>`; return; }
  quick.sel = Math.min(Math.max(quick.sel, 0), list.length - 1);
  const s = list[quick.sel], now = quickVal(m, m.grid?.[s.id], f), val = v ? quickValue(m, f, v, m.grid?.[s.id]) : null;
  let line = `<b>${esc(s.name)}</b>${(m.classes || []).length > 1 ? ` <span class="muted">${esc(s.cls)}</span>` : ''}`;
  if (val?.err) line += ` · <span class="warn">${esc(val.err)}</span>`;
  else if (val) line += ` → <b>${esc(val.code ? CODES[val.code] : f.f === 'score' ? scoreText(m, val.mod === undefined ? m.grid?.[s.id] : { mod: val.mod }, val.val) : val.val)}</b>${val.warn ? ` <span class="warn">${esc(val.warn)}</span>` : ''}`;
  if (now) line += ` <span class="muted">(now ${esc(now)}${val && !val.err ? ', Enter replaces it' : ''})</span>`;
  if (list.length > 1) line += `<div class="muted">Also: ${list.filter((x, i) => i !== quick.sel).slice(0, 6).map(x => esc(x.name)).join(', ')}${list.length > 7 ? '…' : ''}</div>`;
  out.innerHTML = line;
}
// Put the value into the grid's own control, so it saves exactly as if typed there.
function quickSet(m, s, f, val) {
  const row = document.querySelector(`tr[data-row="${s.id}"]`); if (!row) return false;
  const codeSel = row.querySelector('[data-f="code"]');
  const fire = el => CHG.cell({ ...el.dataset }, el);
  if (val.code) { codeSel.value = val.code; fire(codeSel); }
  else {
    if (codeSel.value) { codeSel.value = ''; fire(codeSel); }
    const el = row.querySelector(`[data-hchg="cell"][data-f="${f.f}"]${f.r ? `[data-r="${f.r}"]` : ''}`); if (!el) return false;
    el.value = val.val; fire(el);
    const modBox = val.mod === undefined ? null : row.querySelector('[data-hchg="cell"][data-f="mod"]');
    if (modBox && modBox.checked !== val.mod) { modBox.checked = val.mod; fire(modBox); }
  }
  row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
  return true;
}
function quickEnter() {
  const m = h.entries[h.markId], inp = $('#hubQuick'); if (!m || !inp) return;
  const { q, v } = quickParse(inp.value), f = quickField(m);
  const list = quickOrder(m, quickMatches(m, q));
  if (!q || !list.length) return quickPreview();
  const s = list[Math.min(quick.sel, list.length - 1)], val = quickValue(m, f, v, m.grid?.[s.id]);
  if (val.err) return quickPreview();
  if (!quickSet(m, s, f, val)) return;
  quick.log.unshift(`${s.name}: ${quickVal(m, m.grid?.[s.id], f)}`);
  inp.value = ''; quick.sel = 0;
  const log = $('#hubQuickLog'); if (log) log.innerHTML = quickLogHtml();
  quickPreview(); inp.focus();
}
function onQuickKey(e) {
  if (e.target?.id !== 'hubQuick') return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); quick.sel += e.key === 'ArrowDown' ? 1 : -1; if (quick.sel < 0) quick.sel = 0; quickPreview(); }
}
function onQuickInput(e) { if (e.target?.id === 'hubQuick') { quick.sel = 0; quickPreview(); } }

const countsLine = n => [`${n.marked}/${n.total} marked`, n.ABS && `${n.ABS} Absent`, n.AWT && `${n.AWT} Awaiting`, n.EXC && `${n.EXC} Excused`, n.avg != null && `class average ${n.avg}%`].filter(Boolean).join(' · ');

function viewMarkSetup() {
  if (!draft) draft = h.entries[h.markId] ? JSON.parse(JSON.stringify(h.entries[h.markId])) : blankDraft();
  const d = draft, how = d.how, s = settings(), tpls = [LS_TPL, ...all('template').sort((a, b) => a.name.localeCompare(b.name))];
  const subjects = s.subjects.includes(d.subject) ? s.subjects : [...s.subjects, d.subject];
  const lines = list => (list || []).map(x => x.name).join('\n');
  return `<div class="card"><div class="row"><button class="btn ghost sm" data-h="cancelSetup">‹ Cancel</button></div>
    <h3>${d.isNew ? 'Add new mark' : 'Edit setup'}</h3>
    ${d.isNew ? `<label class="field">Start from a template<select data-hchg="useTpl"><option value="">None</option>${tpls.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></label>` : ''}
    <form data-hform="markSetup" id="markSetup">
    <label class="field">Subject<select id="mSubject">${subjects.map(x => `<option ${x === d.subject ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
    <div class="field">Class<div class="row wrap">${s.classes.map(c => `<label class="check"><input type="checkbox" class="mCls" value="${esc(c)}" ${d.classes.includes(c) ? 'checked' : ''}> ${esc(c)}</label>`).join('')}</div></div>
    <label class="field">Name<input id="mTitle" value="${esc(d.title)}" placeholder="Unit 3 test"></label>
    <div class="row wrap"><label class="field grow">Date<input id="mDate" type="date" value="${esc(d.date)}"></label>
      <label class="field grow">Kind (optional)<select id="mTag"><option value=""></option>${TAGS.map(t => `<option ${t === d.tag ? 'selected' : ''}>${t}</option>`).join('')}</select></label></div>
    <label class="field">Expectations it covers (optional)<input id="mExp" value="${esc(d.exp)}" placeholder="B2.1, B2.3"></label>
    <label class="field">Unit (optional)<input id="mUnit" value="${esc(d.unit || '')}" placeholder="Unit 5: Proportional reasoning"></label>
    <div class="section-title" style="margin-left:0">How you marked it (pick one or more)</div>
    <label class="check"><input type="checkbox" id="hScore" ${how.score ? 'checked' : ''}> Percent, or a score out of <input id="hOut" class="input inl" type="number" min="1" step="any" value="${esc(how.score?.out ?? 100)}"></label>
    <div class="field sub"><label class="check" style="margin:0"><input type="checkbox" id="hAlt" ${how.score?.alt ? 'checked' : ''}> Some students write a modified version out of <input id="hAltOut" class="input inl" type="number" min="1" step="any" value="${esc(how.score?.alt ?? '')}" placeholder="20"></label>
      <label class="field" style="margin:4px 0 0">Call it<input id="hAltLabel" value="${esc(how.score?.altLabel || 'Modified')}" placeholder="Modified"></label>
      <span class="small muted">You tick who wrote it on the marks page. Their percent uses this total.</span></div>
    <label class="field">Scale for levels and rubrics<select id="hScale"><option value="">Levels (R, 1- to 4+)</option><option value="egsn" ${how.scale === 'egsn' ? 'selected' : ''}>Learning skills (E, G, S, N)</option></select></label>
    <label class="check"><input type="checkbox" id="hLevel" ${how.level ? 'checked' : ''}> Level. With a rubric, this is the overall level</label>
    <label class="check"><input type="checkbox" id="hRubric" ${how.rubric?.length ? 'checked' : ''}> Rubric, one level per criterion</label>
    <label class="field sub">Criteria, one per line<textarea id="hCrit" rows="4" placeholder="Knowledge\nThinking\nCommunication\nApplication">${esc(lines(how.rubric))}</textarea></label>
    <label class="check"><input type="checkbox" id="hCheck" ${how.check?.length ? 'checked' : ''}> Checklist of done or not yet</label>
    <label class="field sub">Items, one per line<textarea id="hItems" rows="3" placeholder="Title page\nLabelled diagram">${esc(lines(how.check))}</textarea></label>
    <label class="check"><input type="checkbox" id="hComment" ${how.comment ? 'checked' : ''}> A comment box</label>
    ${d.isNew ? `<div class="section-title" style="margin-left:0">Template</div>
    <label class="check"><input type="checkbox" id="mSaveTpl" ${d.saveTpl ? 'checked' : ''}> Save this setup as a template</label>
    <label class="field sub">Template name<input id="mTplName" value="${esc(d.tplName)}" placeholder="Unit test, 4 criteria"></label>` : ''}
    ${errBox()}
    <div class="row wrap"><button class="btn primary" type="submit">${d.isNew ? 'Next: fill in marks' : 'Save setup'}</button>
    ${d.isNew ? '' : '<span class="grow"></span><button class="btn danger" type="button" data-h="delMark">Delete this mark</button>'}</div>
    </form></div>`;
}
// Keep criterion ids when names stay the same, or when a line is reworded in the same spot, so marks already given aren't lost.
function linesToItems(text, old) {
  const prev = old || [], used = new Set();
  const names = String(text || '').split('\n').map(x => x.trim()).filter(Boolean);
  const out = names.map(name => {
    const p = prev.find(x => !used.has(x.id) && x.name.toLowerCase() === name.toLowerCase());
    if (p) { used.add(p.id); return { id: p.id, name }; }
    return { id: null, name };
  });
  out.forEach((x, i) => {
    if (x.id) return;
    const p = prev[i] && !used.has(prev[i].id) && !names.some(n => n.toLowerCase() === prev[i].name.toLowerCase()) ? prev[i] : null;
    if (p) { used.add(p.id); x.id = p.id; } else x.id = newId().slice(0, 8);
  });
  return out;
}
function readSetup() {
  const d = draft;
  d.subject = $('#mSubject').value; d.classes = [...document.querySelectorAll('.mCls:checked')].map(x => x.value);
  d.title = $('#mTitle').value.trim(); d.date = $('#mDate').value || today(); d.tag = $('#mTag').value; d.exp = $('#mExp').value.trim(); d.unit = $('#mUnit').value.trim();
  const out = Number($('#hOut').value) || 100;
  d.how = {
    score: $('#hScore').checked ? { out } : null, level: $('#hLevel').checked,
    rubric: $('#hRubric').checked ? linesToItems($('#hCrit').value, d.how.rubric) : [],
    check: $('#hCheck').checked ? linesToItems($('#hItems').value, d.how.check) : [],
    comment: $('#hComment').checked,
  };
  if ($('#hScale').value === 'egsn') d.how.scale = 'egsn';
  const alt = Number($('#hAltOut').value);
  if (d.how.score && $('#hAlt').checked && alt > 0) Object.assign(d.how.score, { alt, altLabel: $('#hAltLabel').value.trim() || 'Modified' });
  if (d.isNew) { d.saveTpl = $('#mSaveTpl').checked; d.tplName = $('#mTplName').value.trim(); }
}
async function saveSetup() {
  readSetup();
  const d = draft;
  if (!d.title) throw oops('Give the mark a name, like “Unit 3 test”.');
  if (!d.classes.length) throw oops('Pick at least one class.');
  if (!hasHow(d.how)) throw oops('Pick at least one way you marked it.');
  if ($('#hRubric').checked && !d.how.rubric.length) throw oops('Type the rubric criteria, one per line.');
  if ($('#hCheck').checked && !d.how.check.length) throw oops('Type the checklist items, one per line.');
  const s = settings();
  if (!s.subjects.includes(d.subject)) put({ k: 'settings', id: 'settings', classes: s.classes, subjects: [...s.subjects, d.subject] });
  if (d.isNew && d.saveTpl) {
    const name = d.tplName || `${d.tag || d.subject}: ${howText(d.how)}`;
    put({ k: 'template', id: newId(), name, subject: d.subject, tag: d.tag, how: d.how });
    ctx.toast(`Template “${name}” saved`);
  }
  const { isNew, saveTpl, tplName, ...mark } = d;
  if (isNew && h.entries[mark.id]) throw oops('That mark already exists.');
  put(mark);
  h.markId = mark.id; h.subject = mark.subject; h.view = 'mark'; h.editSetup = false; draft = null;
}

function viewClasses() {
  const cl = settings().classes;
  if (!cl.includes(h.listCls)) h.listCls = cl[0];
  const list = students(h.listCls);
  return classChips(h.listCls, 'listCls', false) + `<div class="card">
    <p class="small muted" style="margin-top:0">One name box per student. Use whatever works for you, like first name and last initial. No medical or IEP details.</p>
    ${list.length ? list.map(s => `<div class="row hub-name"><input class="input" value="${esc(s.name)}" data-hchg="name" data-id="${s.id}" placeholder="Name" ${h.newRow === s.id ? 'data-focus="1"' : ''}>
      <button class="btn ghost sm danger" data-h="rmStudent" data-id="${s.id}" aria-label="Remove ${esc(s.name)}">✕</button></div>`).join('') : `<p class="muted">No students in ${esc(h.listCls)} yet.</p>`}
    <div class="row wrap" style="margin-top:8px"><button class="btn" data-h="addStudent">+ Add a student</button>
      ${list.length > 1 ? '<button class="btn ghost" data-h="sortAZ">Sort A–Z</button>' : ''}<span class="grow"></span><span class="small muted">${list.length} student${list.length === 1 ? '' : 's'}</span></div></div>
    <details class="card"><summary><b>Paste a list</b></summary>
      <p class="small muted">One name per line, from a spreadsheet or a document. They’re added to ${esc(h.listCls)}.</p>
      <form data-hform="paste"><textarea id="hPaste" rows="6"></textarea><button class="btn primary" type="submit">Add to ${esc(h.listCls)}</button></form></details>
    <p class="small muted pad">Removing a student takes them off your lists. Marks already given to them stay saved but stop showing.</p>`;
}

function viewNotes() {
  const cl = settings().classes;
  if (!cl.includes(h.notesCls)) h.notesCls = cl[0];
  const list = students(h.notesCls);
  const notes = all('note').filter(n => h.entries[n.sid]?.cls === h.notesCls).sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.t - a.t);
  return classChips(h.notesCls, 'notesCls', false) + (list.length ? `<form class="card" data-hform="note">
    <div class="row wrap"><label class="field grow">Student<select id="nStudent">${list.map(s => `<option value="${s.id}" ${s.id === h.noteSid ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
    <label class="field grow">Subject<select id="nSubject"><option value="">Any</option>${settings().subjects.map(s => `<option>${esc(s)}</option>`).join('')}</select></label></div>
    <label class="field">Note<textarea id="nText" rows="3" placeholder="Explained the strategy to a partner using a number line"></textarea></label>
    <div class="field">Kind (optional)<div class="chips ocp-pick">${Object.entries(OCP).map(([k, [t, c]]) => `<label class="ocp-opt ocp-${c}"><input type="radio" name="nTag" value="${k}"> ${t}</label>`).join('')}<label class="ocp-opt"><input type="radio" name="nTag" value="" checked> None</label></div></div>
    <button class="btn primary" type="submit">Save note</button></form>` : `<div class="card"><p>Add students to ${esc(h.notesCls)} in Class lists first.</p></div>`) +
    (notes.length ? `<div class="list">${notes.map(n => `<div class="item"><div class="when">${esc(fmt(n.date))}</div><div class="grow"><a href="#" data-h="openStudent" data-id="${n.sid}" data-from="students"><b>${esc(nameOf(n.sid))}</b></a>${n.subject ? ` <span class="small muted">${esc(n.subject)}</span>` : ''} <button class="ocp-btn" data-h="noteTag" data-id="${n.id}" title="Tap to change the kind">${n.tag ? ocpChip(n.tag) : '<span class="ocp ocp-none">+ kind</span>'}</button><div class="note">${esc(n.text)}</div></div>
      <button class="btn ghost sm danger" data-h="rmNote" data-id="${n.id}" aria-label="Delete note">✕</button></div>`).join('')}</div>` : '<div class="empty">No notes for this class yet.</div>');
}

function viewSettings() {
  const s = settings(), tpls = all('template').sort((a, b) => a.name.localeCompare(b.name));
  return `<div class="card"><h3>🔓 Unlocked on this device</h3><p class="small muted">It stays unlocked until you tap Lock or sign out, so keep your phone and laptop locked.</p>
    <button class="btn" data-h="lock">🔒 Lock now</button></div>
    ${viewGoogleSettings()}
    <div class="card"><h3>Classes and subjects</h3>
      <label class="field">Classes, separated by commas<input id="sClasses" value="${esc(s.classes.join(', '))}"></label>
      <label class="field">Subjects, separated by commas<input id="sSubjects" value="${esc(s.subjects.join(', '))}"></label>
      <button class="btn" data-h="saveSettings">Save</button></div>
    <div class="card"><h3>Templates</h3>${tpls.length ? tpls.map(t => `<div class="row"><span class="grow">${esc(t.name)} <span class="small muted">${esc(howText(t.how))}</span></span><button class="btn ghost sm danger" data-h="rmTpl" data-id="${t.id}" aria-label="Delete template">✕</button></div>`).join('') : '<p class="small muted">None yet. Tick “Save this setup as a template” when you add a mark.</p>'}</div>
    <div class="card"><h3>Passphrase and recovery code</h3>${errBox()}
      <form data-hform="changePass"><label class="field">Current passphrase<input id="hpc" type="password" autocomplete="current-password"></label>
      <label class="field">New passphrase<input id="hp1" type="password" autocomplete="new-password"></label>
      <label class="field">New passphrase again<input id="hp2" type="password" autocomplete="new-password"></label>
      ${busyBtn('Change passphrase', 'type="submit"', '')}</form>
      <form data-hform="newCode" style="margin-top:12px"><p class="small muted">Lost your recovery code? Make a new one. The old one stops working.</p>
      <label class="field">Current passphrase<input id="hpc2" type="password" autocomplete="current-password"></label>
      ${busyBtn('Make a new recovery code', 'type="submit"', '')}</form></div>
    <div class="card"><h3>Sync and backup</h3>
      <p class="small">${waiting() ? `${waiting()} change${waiting() > 1 ? 's' : ''} waiting to sync.` : 'Everything is synced.'}</p>
      <div class="row wrap"><button class="btn" data-h="backup">Download locked backup</button>
      <label class="btn">Restore locked backup<input type="file" accept=".json,application/json" hidden data-hchg="restore"></label>
      <button class="btn ghost" data-h="resync">Reload everything from sync</button></div>
      <p class="small muted">The backup file is locked: it opens only in this hub with your passphrase. With Google connected, a copy also goes to your Drive once a day.</p></div>
    <div class="card"><h3>Export marks</h3><p class="small muted">A spreadsheet file (.csv) with a row per student and a column per mark, codes included. Opens in Excel or Google Sheets.</p>
      <button class="btn" data-h="exportAll">⬇ All subjects, all classes</button></div>
    ${eoyCard()}`;
}

// ---------------- parent contacts and conference notes (phase 3) ----------------
// Entries: 'contact' (one call, email or meeting), 'fam_<sid>' (who to contact),
// 'confev' (a round of conferences), 'conf_<round>_<sid>' (one student's conference page).
const WAYS = ['Call', 'Email', 'Meeting', 'Message', 'Note home', 'In person'];
const CONF_STATUS = { booked: ['Booked', 'blue'], came: ['Came', 'green'], missed: ['Didn’t come', 'orange'], moved: ['Moved', 'none'] };
const CONF_FIELDS = [
  ['shared', 'What they showed and talked about', 'Their lab write-up, the Lottery response, a math game'],
  ['strengths', 'Strengths you named', ''],
  ['next', 'Next steps or a goal', ''],
  ['family', 'What the family said or asked', ''],
  ['notes', 'Other notes', ''],
];
const BACK = { marks: 'Marks', students: 'Students', parents: 'Parents', confs: 'Conferences', notes: 'Quick notes' };
const newest = (a, b) => (b.date || '').localeCompare(a.date || '') || (b.t || 0) - (a.t || 0);
const live = sid => !!(h.entries[sid] && !h.entries[sid].gone);
function familyOf(sid) { return h.entries['fam_' + sid] || {}; }
const contactsOf = sid => all('contact').filter(c => c.sid === sid).sort(newest);
function confRounds() { return all('confev').sort((a, b) => (b.made || 0) - (a.made || 0)); }
function curRound() { const r = confRounds(); return r.find(x => x.id === h.round) || r[0] || null; }
const confId = (ev, sid) => 'conf_' + ev + '_' + sid;
const confOf = (ev, sid) => h.entries[confId(ev, sid)];
function roundName() { const d = E.parseISO(today()); return `${d.getMonth() >= 7 ? 'Fall' : 'Spring'} conferences ${d.getFullYear()}`; }
const confHasNotes = c => !!(c && (CONF_FIELDS.some(([k]) => String(c[k] || '').trim()) || c.who || c.follow));
const contactLine = c => `${c.way || 'Contact'}${c.with ? ' with ' + c.with : ''}${c.dir === 'in' ? ' · they reached out' : ''}`;
const timeText = t => { if (!t) return ''; const [hh, mm] = t.split(':').map(Number); return isNaN(hh) ? t : `${hh % 12 || 12}:${String(mm || 0).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`; };
const statusChip = st => (CONF_STATUS[st] ? `<span class="ocp ocp-${CONF_STATUS[st][1]}">${CONF_STATUS[st][0]}</span>` : '');

// Every open follow-up, from contacts and conference pages, soonest first.
function followUps() {
  const out = [];
  all('contact').forEach(c => { if (c.follow && !c.done && live(c.sid)) out.push({ id: c.id, sid: c.sid, date: c.follow, what: c.followText || c.about || `${c.way || 'Contact'} follow-up` }); });
  all('conf').forEach(c => { if (c.follow && !c.done && live(c.sid)) out.push({ id: c.id, sid: c.sid, date: c.follow, what: c.followText || `${h.entries[c.ev]?.name || 'Conference'} follow-up` }); });
  return out.sort((a, b) => a.date.localeCompare(b.date) || nameOf(a.sid).localeCompare(nameOf(b.sid)));
}
// Count only (no names), so the Today page can show it.
export function followUpsDue() { if (!h.key) return 0; const t = today(); return followUps().filter(f => f.date <= t).length; }

function contactItem(c, withName) {
  return `<div class="item"><div class="when">${esc(fmt(c.date))}</div><div class="grow">
    ${withName ? `<a href="#" data-h="openStudent" data-id="${c.sid}" data-from="parents"><b>${esc(nameOf(c.sid))}</b></a> · ` : ''}<span class="small">${esc(contactLine(c))}</span>
    ${c.about ? `<div><b>${esc(c.about)}</b></div>` : ''}${c.text ? `<div class="note">${esc(c.text)}</div>` : ''}
    ${c.follow ? `<div class="small ${c.done ? 'muted' : 'pf-open'}">${c.done ? '✓ Followed up' : 'Follow up ' + esc(fmt(c.follow))}${c.followText ? ': ' + esc(c.followText) : ''}</div>` : ''}</div>
    <button class="btn ghost sm" data-h="editContact" data-id="${c.id}">Edit</button>
    <button class="btn ghost sm danger" data-h="rmContact" data-id="${c.id}" aria-label="Delete contact">✕</button></div>`;
}
function followCard(cls) {
  const t = today(), fu = followUps().filter(f => !cls || h.entries[f.sid]?.cls === cls);
  if (!fu.length) return '';
  return `<div class="card hub-pf"><h3>Follow-ups</h3>${fu.map(f => `<div class="row pf-row ${f.date < t ? 'late' : f.date === t ? 'due' : ''}">
    <span class="when">${f.date < t ? 'Was due ' + esc(fmt(f.date)) : f.date === t ? 'Today' : esc(fmt(f.date))}</span>
    <span class="grow"><a href="#" data-h="openStudent" data-id="${f.sid}" data-from="parents"><b>${esc(nameOf(f.sid))}</b></a> <span class="small muted">${esc(h.entries[f.sid]?.cls || '')}</span><br><span class="small">${esc(f.what)}</span></span>
    <button class="btn sm" data-h="followDone" data-id="${f.id}">✓ Done</button></div>`).join('')}</div>`;
}
function viewParents() {
  const cl = settings().classes;
  const e = h.editContact && h.entries[h.editContact];
  if (e && h.entries[e.sid]) h.parCls = h.entries[e.sid].cls;
  if (!cl.includes(h.parCls)) h.parCls = cl[0];
  const list = students(h.parCls), pick = e ? e.sid : h.parSid;
  const form = list.length ? `<form class="card" data-hform="contact" id="hubContact">
    <h3>${e ? 'Edit this contact' : 'Log a contact'}</h3>
    <div class="row wrap"><label class="field grow">Student<select id="cStudent">${list.map(s => `<option value="${s.id}" ${pick === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
      <label class="field">Date<input id="cDate" type="date" class="input" value="${esc(e?.date || today())}"></label></div>
    <div class="row wrap"><label class="field">How<select id="cWay">${WAYS.map(w => `<option ${(e?.way || 'Call') === w ? 'selected' : ''}>${w}</option>`).join('')}</select></label>
      <label class="field grow">With<input id="cWith" class="input" value="${esc(e?.with || '')}" placeholder="Mom, Dad, Grandma"></label></div>
    <div class="field">Who reached out<div class="chips ocp-pick"><label class="ocp-opt"><input type="radio" name="cDir" value="out" ${e?.dir !== 'in' ? 'checked' : ''}> I did</label><label class="ocp-opt"><input type="radio" name="cDir" value="in" ${e?.dir === 'in' ? 'checked' : ''}> They did</label></div></div>
    <label class="field">About<input id="cAbout" class="input" value="${esc(e?.about || '')}" placeholder="Missing math work, a great week in drama"></label>
    <label class="field">What was said<textarea id="cText" rows="3">${esc(e?.text || '')}</textarea></label>
    <div class="row wrap"><label class="field">Follow up on (optional)<input id="cFollow" type="date" class="input" value="${esc(e?.follow || '')}"></label>
      <label class="field grow">What to follow up<input id="cFollowText" class="input" value="${esc(e?.followText || '')}" placeholder="Check the missing work came in"></label></div>
    ${e?.follow ? `<label class="check"><input type="checkbox" id="cDone" ${e.done ? 'checked' : ''}> Followed up</label>` : ''}
    <div class="row wrap"><button class="btn primary" type="submit">${e ? 'Save changes' : 'Save contact'}</button>${e ? '<button class="btn ghost" type="button" data-h="cancelContact">Cancel</button>' : ''}</div>
    <p class="small muted">Locked like the rest of the hub. Leave out medical or IEP details.</p></form>`
    : `<div class="card"><p>Add students to ${esc(h.parCls)} in Class lists first.</p></div>`;
  const cs = all('contact').filter(c => h.entries[c.sid]?.cls === h.parCls).sort(newest);
  return followCard('') + classChips(h.parCls, 'parCls', false) + form +
    (cs.length ? `<div class="section-title">${esc(h.parCls)} contacts, newest first</div><div class="list">${cs.map(c => contactItem(c, true)).join('')}</div>
      <div class="row wrap pad"><button class="btn" data-h="exportContacts">⬇ ${esc(h.parCls)} contacts (.csv)</button></div>`
      : `<div class="empty">No contacts logged for ${esc(h.parCls)} yet.</div>`);
}

// Students in a round, booked ones by date and time first, then the rest in class order.
function confOrder(r, cls) {
  const list = students(cls).map(s => ({ s, c: confOf(r.id, s.id) || {} }));
  const slot = x => (x.c.date || '') + ' ' + (x.c.time || '');
  return list.sort((a, b) => {
    const A = a.c.time || a.c.date, B = b.c.time || b.c.date;
    if (A && B) return slot(a).localeCompare(slot(b));
    return A ? -1 : B ? 1 : 0;
  });
}
function viewConfs() {
  const rounds = confRounds();
  const startForm = (first) => `<form class="${first ? 'card' : ''}" data-hform="newRound">${first ? '<h3>Conferences</h3><p>Start a round of conferences to keep a page of notes for each student: their time, who came, what they showed, and what to follow up.</p>' : ''}
    <label class="field">Name<input id="rName" class="input" value="${esc(roundName())}"></label><button class="btn ${first ? 'primary' : ''}" type="submit">Start${first ? '' : ' this round'}</button></form>`;
  if (!rounds.length) return startForm(true);
  const r = curRound();
  const cl = settings().classes;
  if (!cl.includes(h.confCls)) h.confCls = cl[0];
  const rows = confOrder(r, h.confCls);
  const n = k => rows.filter(x => x.c.status === k).length;
  const extra = rows.filter(x => x.c.extra).length;
  const line = [`${rows.filter(x => x.c.time || x.c.date).length}/${rows.length} with a time`, n('came') && `${n('came')} came`, n('missed') && `${n('missed')} didn’t come`, extra && `${extra} to invite for extra time`].filter(Boolean).join(' · ');
  return `${rounds.length > 1 ? `<div class="chips">${rounds.map(x => `<button class="${x.id === r.id ? 'on' : ''}" data-h="round" data-id="${x.id}">${esc(x.name)}</button>`).join('')}</div>` : ''}
    <div class="card"><div class="row wrap"><input class="input grow" value="${esc(r.name)}" data-hchg="roundName" data-id="${r.id}" aria-label="Name of this round"></div>
      <details><summary class="small">+ Start a new round</summary>${startForm(false)}</details></div>
    ${classChips(h.confCls, 'confCls', false)}
    ${rows.length ? `<p class="small muted pad">${line}</p><div class="list">${rows.map(({ s, c }) => `<div class="item" data-h="openConf" data-id="${s.id}">
        <span class="when">${esc([c.date ? fmt(c.date) : '', timeText(c.time)].filter(Boolean).join(' ') || 'No time')}</span>
        <span class="grow"><b>${esc(s.name || '(no name)')}</b> ${statusChip(c.status)}${c.extra ? ' <span class="ocp ocp-orange">Extra time</span>' : ''}${confHasNotes(c) ? ' <span class="small muted">✎ notes</span>' : ''}${c.follow && !c.done ? ' <span class="small pf-open">follow-up</span>' : ''}</span><span class="muted">›</span></div>`).join('')}</div>
      <div class="row wrap pad"><button class="btn" data-h="printSchedule">🖨 Print ${esc(h.confCls)} schedule</button><button class="btn" data-h="exportConf">⬇ ${esc(h.confCls)} notes (.csv)</button></div>`
      : `<div class="empty">No students in ${esc(h.confCls)} yet. Add them in Class lists.</div>`}`;
}
function viewConf() {
  const s = h.entries[h.sid], r = curRound();
  if (!s || s.gone || !r) { h.view = 'confs'; return viewConfs(); }
  const c = confOf(r.id, s.id) || {}, prof = profileOf(s.id);
  const order = confOrder(r, s.cls).map(x => x.s.id), i = order.indexOf(s.id);
  const prev = order[i - 1], next = order[i + 1];
  const recent = contactsOf(s.id).slice(0, 3);
  const pts = [['strengths', 'Strengths'], ['goals', 'Goals']].filter(([k]) => prof[k]);
  const f = (k, label, ph, rows = 2) => `<label class="field">${label}<textarea rows="${rows}" data-hchg="conf" data-f="${k}" placeholder="${esc(ph)}">${esc(c[k] || '')}</textarea></label>`;
  return `<div class="card"><div class="row wrap"><button class="btn ghost sm" data-h="view" data-v="confs">‹ Conferences</button><span class="grow"></span>
      ${prev ? `<button class="btn ghost sm" data-h="openConf" data-id="${prev}">‹ ${esc(nameOf(prev))}</button>` : ''}${next ? `<button class="btn ghost sm" data-h="openConf" data-id="${next}">${esc(nameOf(next))} ›</button>` : ''}</div>
    <h3 style="margin-top:6px">${esc(s.name)} <span class="small muted">${esc(s.cls)} · ${esc(r.name)}</span></h3>
    <div class="row wrap"><label class="field">Day<input type="date" class="input" value="${esc(c.date || '')}" data-hchg="conf" data-f="date"></label>
      <label class="field">Time<input type="time" class="input" value="${esc(c.time || '')}" data-hchg="conf" data-f="time"></label></div>
    <div class="chips">${Object.entries(CONF_STATUS).map(([k, [t]]) => `<button class="${c.status === k ? 'on' : ''}" data-h="confStatus" data-v="${k}">${t}</button>`).join('')}</div>
    <label class="field">Who came<input class="input" value="${esc(c.who || '')}" data-hchg="conf" data-f="who" placeholder="Mom and Grandpa"></label>
    <label class="check"><input type="checkbox" ${c.extra ? 'checked' : ''} data-hchg="confExtra"> Invite this family for extra time</label></div>
    ${pts.length || recent.length ? `<div class="card hub-talk"><h3>Before you start</h3>
      ${pts.map(([k, t]) => `<div class="small"><b>${t}:</b> ${esc(prof[k])}</div>`).join('')}
      ${recent.length ? `<div class="small" style="margin-top:6px"><b>Recent parent contacts</b></div>${recent.map(x => `<div class="small">${esc(fmt(x.date))} · ${esc(contactLine(x))}${x.about ? ': ' + esc(x.about) : ''}</div>`).join('')}` : ''}
      <button class="btn ghost sm" data-h="openStudent" data-id="${s.id}" data-from="confs">Open ${esc(s.name)}’s page</button></div>` : ''}
    <div class="card"><h3>Notes</h3>${CONF_FIELDS.map(([k, t, ph]) => f(k, t, ph, k === 'shared' || k === 'family' ? 3 : 2)).join('')}
      <div class="row wrap"><label class="field">Follow up on (optional)<input type="date" class="input" value="${esc(c.follow || '')}" data-hchg="conf" data-f="follow"></label>
        <label class="field grow">What to follow up<input class="input" value="${esc(c.followText || '')}" data-hchg="conf" data-f="followText" placeholder="Send the reading list home"></label></div>
      ${c.follow ? `<label class="check"><input type="checkbox" ${c.done ? 'checked' : ''} data-hchg="confDone"> Followed up</label>` : ''}
      <div class="row wrap"><button class="btn" data-h="printConf">🖨 Print this page</button></div>
      <p class="small muted">Saves as you type. Locked like the rest of the hub. Leave out medical or IEP details.</p></div>`;
}
// The family part of a student's page.
function familyCard(s) {
  const fam = familyOf(s.id), cs = contactsOf(s.id);
  const confs = confRounds().map(r => ({ r, c: confOf(r.id, s.id) })).filter(x => x.c && (x.c.status || confHasNotes(x.c)));
  return `<details class="card" ${h.from === 'parents' || h.from === 'confs' ? 'open' : ''}><summary><b>Parents and conferences</b> <span class="small muted">${cs.length} contact${cs.length === 1 ? '' : 's'}${confs.length ? ` · ${confs.length} conference${confs.length === 1 ? '' : 's'}` : ''}</span></summary>
    <label class="field">Who to contact and how<textarea rows="2" data-hchg="family" data-id="${s.id}" placeholder="Mom, email is best. Dad, calls after 4.">${esc(fam.who || '')}</textarea></label>
    <div class="row wrap"><button class="btn sm" data-h="logContactFor" data-id="${s.id}">+ Log a contact</button></div>
    ${cs.length ? `<div class="list" style="margin-top:8px">${cs.map(c => contactItem(c, false)).join('')}</div>` : '<p class="small muted">No contacts logged yet.</p>'}
    ${confs.map(({ r, c }) => `<div class="tl"><span class="when">${esc(r.name)}</span><span class="grow">${statusChip(c.status)} ${c.who ? esc('With ' + c.who) : ''}${CONF_FIELDS.filter(([k]) => c[k]).map(([k, t]) => `<div class="small"><b>${t}:</b> ${esc(c[k])}</div>`).join('')}
      <button class="btn ghost sm" data-h="openConf" data-id="${s.id}" data-r="${r.id}">Open</button></span></div>`).join('')}</details>`;
}
// Lines for Copy all and Print view, only when you tick "Include parent contacts and conference notes".
function parentLines(sid) {
  const lines = [], cs = contactsOf(sid).slice().reverse();
  if (cs.length) {
    lines.push('', 'PARENT CONTACTS');
    cs.forEach(c => lines.push(`- ${c.date || ''} · ${contactLine(c)}${c.about ? ` · ${c.about}` : ''}${c.text ? `: ${c.text}` : ''}${c.follow ? ` (follow-up ${c.done ? 'done' : 'due ' + c.follow}${c.followText ? ': ' + c.followText : ''})` : ''}`));
  }
  const confs = confRounds().slice().reverse().map(r => ({ r, c: confOf(r.id, sid) })).filter(x => x.c && (x.c.status || confHasNotes(x.c)));
  if (confs.length) {
    lines.push('', 'CONFERENCE NOTES');
    confs.forEach(({ r, c }) => {
      lines.push(`${r.name}${c.date ? ' · ' + c.date : ''}${c.status ? ' · ' + CONF_STATUS[c.status][0] : ''}${c.who ? ' · with ' + c.who : ''}`);
      CONF_FIELDS.forEach(([k, t]) => { if (c[k]) lines.push(`- ${t}: ${c[k]}`); });
    });
  }
  return lines;
}
function download(name, text, type = 'text/csv;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
}
const csvText = rows => '﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
function exportContacts(cls) {
  const rows = [['Class', 'Student', 'Date', 'How', 'With', 'Who reached out', 'About', 'What was said', 'Follow up on', 'What to follow up', 'Followed up']];
  const cs = all('contact').filter(c => h.entries[c.sid]?.cls === cls).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  cs.forEach(c => rows.push([cls, nameOf(c.sid), c.date, c.way, c.with, c.dir === 'in' ? 'They did' : 'I did', c.about, c.text, c.follow, c.followText, c.follow ? (c.done ? 'Yes' : 'No') : '']));
  download(`hub-parent-contacts-${cls}-${today()}.csv`.replace(/[^\w.-]+/g, '-'), csvText(rows));
  return cs.length;
}
function exportConf(r, cls) {
  const rows = [['Class', 'Student', 'Day', 'Time', 'Status', 'Who came', 'Extra time', ...CONF_FIELDS.map(([, t]) => t), 'Follow up on', 'What to follow up', 'Followed up']];
  confOrder(r, cls).forEach(({ s, c }) => rows.push([cls, s.name, c.date, timeText(c.time), CONF_STATUS[c.status]?.[0] || '', c.who, c.extra ? 'Yes' : '', ...CONF_FIELDS.map(([k]) => c[k]), c.follow, c.followText, c.follow ? (c.done ? 'Yes' : 'No') : '']));
  download(`hub-conference-notes-${r.name}-${cls}-${today()}.csv`.replace(/[^\w.-]+/g, '-'), csvText(rows));
  return rows.length - 1;
}
function printPage(title, body) {
  const w = window.open('', '_blank'); if (!w) return ctx.toast('Allow pop-ups to print.');
  w.document.write(`<title>${esc(title)}</title><body style="font:14px/1.45 sans-serif;padding:28px;max-width:800px">${body}</body>`);
  w.document.close(); w.focus(); w.print();
}
function saveConf(patch) {
  const r = curRound(), sid = h.sid; if (!r || !h.entries[sid]) return;
  const id = confId(r.id, sid), c = h.entries[id] || { k: 'conf', id, ev: r.id, sid };
  const next = { ...c, ...patch };
  if (patch.follow !== undefined && patch.follow !== c.follow) next.done = false;
  put(next);
}

// ---------------- phase 4: who haven't I seen, end of year ----------------
// Last time each student showed up in an observation (hub quick notes, plus your Observation Tracker when connected).
function lastSeen(sid, subject) {
  const fits = x => !subject || !x.subject || sameSubject(x.subject, subject);
  const dates = [...all('note').filter(n => n.sid === sid && (!subject || n.subject === subject || !n.subject)).map(n => n.date),
    ...g.obs.filter(o => o.sid === sid && fits(o)).map(o => o.date)].filter(Boolean).sort();
  return dates.at(-1) || '';
}
function unseen(cls, days, subject) {
  const since = E.addDays(today(), -days);
  return students(cls).map(s => ({ s, last: lastSeen(s.id, subject) })).filter(x => !x.last || x.last < since)
    .sort((a, b) => (a.last || '').localeCompare(b.last || '') || a.s.name.localeCompare(b.s.name));
}
function unseenCard() {
  if (!h.unseen) return `<div class="row wrap pad"><button class="btn" data-h="unseenOpen">👀 Who haven’t I seen lately?</button></div>`;
  const { days, subject } = h.unseen, list = unseen(h.stuCls, days, subject), n = students(h.stuCls).length;
  return `<div class="card hub-unseen"><div class="row wrap"><h3 class="grow" style="margin:0">Not seen in ${days === 7 ? 'a week' : 'two weeks'}</h3><button class="btn ghost sm" data-h="unseenClose">Hide</button></div>
    <div class="chips">${[[7, '1 week'], [14, '2 weeks']].map(([d, t]) => `<button class="${days === d ? 'on' : ''}" data-h="unseenDays" data-d="${d}">${t}</button>`).join('')}
      <select class="hub-in" data-hchg="unseenSubject" aria-label="Subject"><option value="">Any subject</option>${settings().subjects.map(x => `<option ${x === subject ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></div>
    <p class="small muted" style="margin:0 0 6px">${list.length} of ${n} in ${esc(h.stuCls)}${subject ? ` for ${esc(subject)}` : ''}. Counts your quick notes${g.state === 'ok' ? ' and Observation Tracker' : ' (connect Google to count your Observation Tracker too)'}.</p>
    ${list.length ? list.map(({ s, last }) => `<div class="row pf-row"><span class="grow"><a href="#" data-h="openStudent" data-id="${s.id}"><b>${esc(s.name)}</b></a><br><span class="small muted">${last ? 'Last seen ' + esc(fmt(last)) : 'No observations yet'}</span></span>
      <button class="btn sm" data-h="noteFor" data-id="${s.id}">+ Note</button></div>`).join('') : '<p class="small">Everyone has an observation in that time. 👍</p>'}</div>`;
}

// End of year: everything on one class, as one spreadsheet, then a clear-out.
const classStudents = cls => all('student').filter(s => s.cls === cls);
function everythingRows(cls) {
  const rows = [['Class', 'Student', 'Date', 'Kind', 'Subject', 'Unit', 'Title', 'Details']];
  const rounds = Object.fromEntries(all('confev').map(r => [r.id, r.name]));
  classStudents(cls).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).forEach(s => {
    const name = s.name + (s.gone ? ' (removed)' : ''), add = (...r) => rows.push([cls, name, ...r]);
    const prof = profileOf(s.id);
    PROFILE.forEach(([k, t]) => { if (prof[k]) add('', 'Profile', '', '', t, prof[k]); });
    const fam = familyOf(s.id); if (fam.who) add('', 'Who to contact', '', '', '', fam.who);
    const items = [];
    all('mark').filter(m => (m.classes || []).includes(cls)).forEach(m => {
      const v = longValue(m, m.grid?.[s.id]); if (!v) return;
      items.push([m.date, 'Mark' + (m.tag ? ` (${m.tag})` : ''), m.subject, m.unit || '', m.title, v]);
    });
    all('note').filter(n => n.sid === s.id).forEach(n => items.push([n.date, n.tag && OCP[n.tag] ? OCP[n.tag][0] : 'Note', n.subject || '', '', '', n.text]));
    g.obs.filter(o => o.sid === s.id).forEach(o => items.push([o.date, 'Observation (tracker)', o.subject || '', o.unit || '', o.exp || '', o.text]));
    all('contact').filter(c => c.sid === s.id).forEach(c => items.push([c.date, 'Parent contact', '', '', c.about || '',
      [contactLine(c), c.text, c.follow && `Follow-up ${c.done ? 'done' : 'due ' + c.follow}${c.followText ? ': ' + c.followText : ''}`].filter(Boolean).join(' · ')]));
    all('conf').filter(c => c.sid === s.id && (c.status || confHasNotes(c))).forEach(c => items.push([c.date || '', 'Conference', '', '', rounds[c.ev] || 'Conference',
      [c.status && CONF_STATUS[c.status]?.[0], c.who && 'With ' + c.who, ...CONF_FIELDS.filter(([k]) => c[k]).map(([k, t]) => `${t}: ${c[k]}`)].filter(Boolean).join(' · ')]));
    items.sort((a, b) => (a[0] || '').localeCompare(b[0] || '')).forEach(r => add(...r));
  });
  return rows;
}
function exportEverything(cls) {
  const rows = everythingRows(cls);
  download(`hub-everything-${cls}-${today()}.csv`.replace(/[^\w.-]+/g, '-'), csvText(rows));
  h.eoyDone[cls] = true;
  return rows.length - 1;
}
// Takes one class's students and everything about them out of the hub. Marks shared with another class keep that class.
function clearClass(cls) {
  const sids = new Set(classStudents(cls).map(s => s.id));
  let n = 0;
  const drop = id => { if (h.entries[id]) { remove(id); n++; } };
  sids.forEach(sid => { drop(sid); drop('prof_' + sid); drop('fam_' + sid); });
  all('note').concat(all('contact'), all('conf')).filter(e => sids.has(e.sid)).forEach(e => drop(e.id));
  all('mark').filter(m => (m.classes || []).includes(cls)).forEach(m => {
    const rest = m.classes.filter(c => c !== cls);
    if (!rest.length) return drop(m.id);
    const grid = Object.fromEntries(Object.entries(m.grid || {}).filter(([sid]) => !sids.has(sid)));
    put({ ...m, classes: rest, grid }); n++;
  });
  delete h.eoyDone[cls];
  return { students: sids.size, items: n };
}
function eoyCard() {
  const cl = settings().classes;
  if (!cl.includes(h.eoyCls)) h.eoyCls = cl[0];
  const cls = h.eoyCls, n = classStudents(cls).length, done = !!h.eoyDone[cls];
  return `<div class="card hub-eoy"><h3>End of year</h3>
    <p class="small muted">Download everything on a class first, then clear it out so last year’s students don’t stay in your account.</p>
    ${classChips(cls, 'eoyCls', false)}
    <div class="row wrap"><button class="btn" data-h="eoyExport">⬇ Everything for ${esc(cls)} (.csv)</button><button class="btn ghost" data-h="eoyMarks">⬇ ${esc(cls)} marks spreadsheet</button></div>
    <p class="small muted">One row per mark, note, observation, parent contact and conference, by student and date, plus profiles.</p>
    <details ${done ? 'open' : ''}><summary class="small"><b>Clear out ${esc(cls)}</b></summary>
      ${done ? `<form data-hform="eoyClear"><p class="small">This removes ${n} student${n === 1 ? '' : 's'} in ${esc(cls)} and everything about them: marks, notes, profiles, parent contacts and conference notes, on every device. Marks you gave to more than one class stay for the other class. Your Google Sheets aren’t touched. Locked backups made before today still hold them (your own downloads, and Drive copies until they age out after four weeks).</p>
        <label class="field">Type ${esc(cls)} to confirm<input id="eoyConfirm" class="input" autocomplete="off"></label>
        <button class="btn danger" type="submit">Clear out ${esc(cls)}</button></form>`
        : `<p class="small">Download everything for ${esc(cls)} first (the button above). Then the clear-out opens here.</p>`}</details></div>`;
}

// ---------------- actions ----------------
const H = {
  unseenOpen: () => { h.unseen = { days: 14, subject: '' }; ctx.render(); },
  unseenClose: () => { h.unseen = null; ctx.render(); },
  unseenDays: d => { h.unseen.days = Number(d.d); ctx.render(); },
  noteFor: d => { const s = h.entries[d.id]; if (!s) return; h.notesCls = s.cls; h.noteSid = s.id; h.view = 'notes'; ctx.render(); window.scrollTo(0, 0); if (h.unseen?.subject && $('#nSubject')) $('#nSubject').value = h.unseen.subject; $('#nText')?.focus(); },
  eoyCls: d => { h.eoyCls = d.c; ctx.render(); },
  eoyExport: () => { const n = exportEverything(h.eoyCls); ctx.toast(`Downloaded ${n} row${n === 1 ? '' : 's'} for ${h.eoyCls}`); ctx.render(); },
  eoyMarks: () => { const r = exportMarks(settings().subjects, h.eoyCls); ctx.toast(r.marks ? `Downloaded ${r.marks} mark${r.marks > 1 ? 's' : ''}` : 'No marks to export yet'); },
  retry: () => onUser(h.user),
  lock: () => lock(),
  mode: d => { h.mode = d.m; h.err = ''; ctx.render(); },
  view: d => { h.view = d.v; h.editSetup = false; draft = null; h.err = ''; ctx.render(); window.scrollTo(0, 0); },
  subject: d => { h.subject = d.s; ctx.render(); },
  cls: d => { h.cls = d.c; ctx.render(); },
  listCls: d => { h.listCls = d.c; ctx.render(); },
  notesCls: d => { h.notesCls = d.c; ctx.render(); },
  marksView: d => { h.marksView = d.v; ctx.render(); },
  newMark: () => { draft = blankDraft(); h.view = 'mark'; h.markId = draft.id; h.editSetup = true; h.err = ''; ctx.render(); window.scrollTo(0, 0); },
  openMark: d => { h.markId = d.id; h.view = 'mark'; h.editSetup = false; draft = null; ctx.render(); window.scrollTo(0, 0); },
  editSetup: () => { h.editSetup = true; draft = null; h.err = ''; ctx.render(); },
  cancelSetup: () => { const had = h.entries[h.markId]; draft = null; h.editSetup = false; h.err = ''; h.view = had ? 'mark' : 'marks'; ctx.render(); },
  delMark: (d, el) => {
    if (!el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Tap again to delete it'; return; }
    const m = h.entries[h.markId]; remove(h.markId); draft = null; h.editSetup = false; h.view = 'marks'; ctx.render(); ctx.toast(`Deleted “${m?.title || 'mark'}”`);
  },
  addStudent: () => {
    const list = students(h.listCls);
    const s = { k: 'student', id: newId(), cls: h.listCls, name: '', order: list.length ? Math.max(...list.map(x => x.order ?? 0)) + 1 : 0 };
    put(s); h.newRow = s.id; ctx.render();
    const inp = document.querySelector('[data-focus="1"]'); if (inp) inp.focus(); h.newRow = null;
  },
  rmStudent: (d, el) => {
    const s = h.entries[d.id]; if (!s) return;
    if (s.name && !el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Remove?'; return; }
    if (!s.name) remove(s.id); else put({ ...s, gone: true });
    ctx.render();
  },
  sortAZ: () => { students(h.listCls).sort((a, b) => a.name.localeCompare(b.name)).forEach((s, i) => { if (s.order !== i) put({ ...s, order: i }); }); ctx.render(); },
  rmNote: d => { remove(d.id); ctx.render(); },
  rmTpl: d => { remove(d.id); ctx.render(); },
  saveSettings: () => {
    const split = v => [...new Set(String(v).split(',').map(x => x.trim()).filter(Boolean))];
    const classes = split($('#sClasses').value), subjects = split($('#sSubjects').value);
    if (!classes.length || !subjects.length) return ctx.toast('Keep at least one class and one subject.');
    put({ k: 'settings', id: 'settings', classes, subjects }); ctx.render(); ctx.toast('Saved');
  },
  copyCode: async () => { try { await navigator.clipboard.writeText(h.setup.code); ctx.toast('Copied. Paste it somewhere safe, away from school.'); } catch { ctx.toast('Could not copy. Write it down instead.'); } },
  printCode: () => {
    const w = window.open('', '_blank'); if (!w) return ctx.toast('Allow pop-ups to print, or write it down.');
    w.document.write(`<title>Teacher hub recovery code</title><body style="font:18px sans-serif;padding:40px"><h2>Teacher hub recovery code</h2>
      <p style="font:28px monospace;letter-spacing:2px">${esc(h.setup.code)}</p><p>Made ${esc(new Date().toLocaleDateString('en-CA', { dateStyle: 'long' }))}.</p>
      <p>Use it on the Day Plans hub if you forget your passphrase. Keep it at home.</p></body>`);
    w.document.close(); w.focus(); w.print();
  },
  cancelCode: () => { h.setup = null; ctx.render(); },
  finishSetup: () => busy('Saving…', async () => {
    const st = h.setup;
    if (st.change) { // new recovery code for an existing hub
      const ring = { ...h.ring, rec: st.rec };
      await S.hubSetRing(ring); h.ring = ring; cache.ring = ring; saveCache(); h.setup = null; ctx.toast('New recovery code saved. The old one no longer works.'); return;
    }
    const remote = await S.hubGetRing();
    if (remote) { h.ring = remote; cache.ring = remote; saveCache(); h.setup = null; throw oops('Your hub was already set up on another device. Unlock it with that passphrase.'); }
    await S.hubSetRing(st.ring);
    h.ring = st.ring; cache.ring = st.ring; saveCache();
    const key = await useKey(st.raw); st.raw.fill(0); h.setup = null;
    await unlocked(key);
    h.view = 'classes';
  }),
  backup: () => {
    const data = { kind: 'dayplans-hub-backup', made: Date.now(), ring: h.ring, docs: cache.docs };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    a.download = `teacher-hub-locked-backup-${today()}.json`; a.click();
  },
  resync: () => { S.hubUnwatch(); cache.since = 0; saveCache(); startWatch(); ctx.toast('Reloading from sync…'); },
  stuCls: d => { h.stuCls = d.c; ctx.render(); },
  openStudent: d => { h.sid = d.id; h.from = d.from || 'students'; h.scope = d.scope || ''; h.view = 'student'; ctx.render(); window.scrollTo(0, 0); },
  scope: d => { h.scope = d.s; ctx.render(); },
  copyAll: async () => {
    const text = copyText(h.sid, h.scope);
    try { await navigator.clipboard.writeText(text); ctx.toast('Copied. Paste it into the board’s Gemini or Claude.'); }
    catch { ctx.toast('Could not copy here. Use Print view instead.'); }
  },
  printStudent: () => {
    const s = h.entries[h.sid]; if (!s) return;
    const w = window.open('', '_blank'); if (!w) return ctx.toast('Allow pop-ups to print.');
    const body = copyText(h.sid, h.scope).split('\n').slice(2).map(l => /^[A-Z][A-Z &]+$/.test(l) ? `<h3>${esc(l)}</h3>` : l.startsWith('Unit: ') ? `<h4>${esc(l.slice(6))}</h4>` : l ? `<div>${esc(l)}</div>` : '').join('');
    w.document.write(`<title>${esc(s.name)}</title><body style="font:14px/1.45 sans-serif;padding:28px;max-width:800px">${body}</body>`);
    w.document.close(); w.focus(); w.print();
  },
  noteTag: d => { const n = h.entries[d.id]; if (!n) return; const order = ['', 'O', 'C', 'P']; put({ ...n, tag: order[(order.indexOf(n.tag || '') + 1) % 4] }); ctx.render(); },
  exportCsv: () => { const r = exportMarks([h.subject], h.cls); ctx.toast(r.marks ? `Downloaded ${r.marks} mark${r.marks > 1 ? 's' : ''}` : 'No marks to export yet'); },
  exportAll: () => { const r = exportMarks(settings().subjects, ''); ctx.toast(r.marks ? `Downloaded ${r.marks} mark${r.marks > 1 ? 's' : ''}` : 'No marks to export yet'); },
  gSave: () => {
    const clientId = $('#gClient').value.trim();
    const obsRaw = $('#gObs').value.trim(), asRaw = $('#gAssess').value.trim();
    const obsId = obsRaw ? G.sheetIdOf(obsRaw) : '', assessId = asRaw ? G.sheetIdOf(asRaw) : '';
    if (clientId && !/\.apps\.googleusercontent\.com$/.test(clientId)) return ctx.toast('That doesn’t look like a client ID. It ends in .apps.googleusercontent.com');
    if ((obsRaw && !obsId) || (asRaw && !assessId)) return ctx.toast('Paste each sheet’s full link, from the address bar or Share → Copy link.');
    setG({ clientId, obsId, assessId, write: $('#gWrite').checked, backup: $('#gBackup').checked });
    ctx.toast('Saved'); if (G.connected()) gLoad().catch(console.error); ctx.render();
  },
  gConnect: async () => {
    try { await G.connect(gconf().clientId); ctx.toast('Google connected'); }
    catch (e) { console.error(e); return ctx.toast(e.userMsg || 'Google sign-in didn’t finish.'); }
    ctx.render(); gStart().catch(console.error);
  },
  gDisconnect: () => { G.disconnect(); gClear(); ctx.render(); ctx.toast('Google disconnected on this device'); },
  gRefresh: () => { gLoad().then(() => writeMarks()).catch(console.error); },
  gBackupNow: () => backupIfDue(true),
  parCls: d => { h.parCls = d.c; h.parSid = ''; h.editContact = null; ctx.render(); },
  confCls: d => { h.confCls = d.c; ctx.render(); },
  editContact: d => { h.editContact = d.id; h.view = 'parents'; ctx.render(); document.getElementById('hubContact')?.scrollIntoView?.(); },
  cancelContact: () => { h.editContact = null; ctx.render(); },
  rmContact: (d, el) => {
    if (!el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Delete?'; return; }
    if (h.editContact === d.id) h.editContact = null;
    remove(d.id); ctx.render(); ctx.toast('Contact deleted');
  },
  logContactFor: d => { const s = h.entries[d.id]; if (!s) return; h.parCls = s.cls; h.parSid = s.id; h.editContact = null; h.view = 'parents'; ctx.render(); window.scrollTo(0, 0); },
  followDone: d => { const x = h.entries[d.id]; if (!x) return; put({ ...x, done: true, doneOn: today() }); ctx.render(); ctx.toast('Marked as followed up'); },
  exportContacts: () => { const n = exportContacts(h.parCls); ctx.toast(n ? `Downloaded ${n} contact${n > 1 ? 's' : ''}` : 'No contacts to export yet'); },
  round: d => { h.round = d.id; ctx.render(); },
  openConf: d => { if (d.r) h.round = d.r; h.sid = d.id; const s = h.entries[d.id]; if (s) h.confCls = s.cls; h.view = 'conf'; ctx.render(); window.scrollTo(0, 0); },
  confStatus: d => { const c = confOf(curRound()?.id, h.sid) || {}; saveConf({ status: c.status === d.v ? '' : d.v }); ctx.render(); },
  printConf: () => {
    const s = h.entries[h.sid], r = curRound(); if (!s || !r) return;
    const c = confOf(r.id, s.id) || {};
    const head = [c.date && fmt(c.date), timeText(c.time), CONF_STATUS[c.status]?.[0], c.who && 'With ' + c.who, c.extra && 'Invite for extra time'].filter(Boolean).join(' · ');
    printPage(s.name, `<h2>${esc(s.name)} <small>${esc(s.cls)} · ${esc(r.name)}</small></h2>${head ? `<p>${esc(head)}</p>` : ''}
      ${CONF_FIELDS.map(([k, t]) => `<h4 style="margin:14px 0 4px">${t}</h4><div style="white-space:pre-wrap;min-height:${c[k] ? 0 : 56}px;${c[k] ? '' : 'border-bottom:1px solid #bbb'}">${esc(c[k] || '')}</div>`).join('')}
      ${c.follow ? `<h4 style="margin:14px 0 4px">Follow up ${esc(fmt(c.follow))}</h4><div>${esc(c.followText || '')}</div>` : ''}`);
  },
  printSchedule: () => {
    const r = curRound(); if (!r) return;
    const rows = confOrder(r, h.confCls);
    printPage(`${r.name} ${h.confCls}`, `<h2>${esc(r.name)} · ${esc(h.confCls)}</h2><table style="border-collapse:collapse;width:100%">
      <tr>${['Day', 'Time', 'Student', 'Status', 'Notes'].map(t => `<th style="text-align:left;border-bottom:2px solid #333;padding:4px">${t}</th>`).join('')}</tr>
      ${rows.map(({ s, c }) => `<tr>${[c.date ? fmt(c.date) : '', timeText(c.time), s.name + (c.extra ? ' (extra time)' : ''), CONF_STATUS[c.status]?.[0] || ''].map(v => `<td style="border-bottom:1px solid #ccc;padding:6px 4px">${esc(v)}</td>`).join('')}<td style="border-bottom:1px solid #ccc;width:40%"></td></tr>`).join('')}</table>`);
  },
  exportConf: () => { const r = curRound(); if (!r) return; const n = exportConf(r, h.confCls); ctx.toast(n ? `Downloaded ${n} row${n > 1 ? 's' : ''}` : 'No students to export yet'); },
  matchIgnore: d => { const u = g.unmatched[+d.i]; if (!u) return; setG({ ignore: [...(gconf().ignore || []), ignoreKey(u.raw, u.cls)] }); rematch(); ctx.render(); },
};
function onClick(e) {
  const el = e.target.closest('[data-h]'); if (!el) return;
  if (el.tagName === 'A') e.preventDefault();
  const fn = H[el.dataset.h]; if (fn) fn({ ...el.dataset }, el, e);
}

const FORMS = {
  eoyClear: () => {
    const cls = h.eoyCls, typed = ($('#eoyConfirm')?.value || '').trim();
    if (!h.eoyDone[cls]) return ctx.toast(`Download everything for ${cls} first.`);
    if (typed.toLowerCase() !== cls.toLowerCase()) return ctx.toast(`Type ${cls} to confirm.`);
    const r = clearClass(cls);
    ctx.toast(`Cleared ${r.students} student${r.students === 1 ? '' : 's'} from ${cls}`); ctx.render();
  },
  quick: () => quickEnter(),
  create: () => { const p1 = $('#hp1').value, p2 = $('#hp2').value; return busy('Locking…', async () => {
    checkNewPass(p1, p2);
    const raw = rand(32), code = makeCode(), key = await useKey(raw);
    const ring = { v: 1, made: Date.now(), pass: await lockWithPass(raw, p1), rec: await lockWithCode(raw, code), chk: await seal(key, te.encode('ok'), 'check') };
    h.setup = { code, raw, ring };
  }); },
  unlock: () => { const pass = $('#hpu').value; return busy('Unlocking…', async () => {
    let raw;
    try { raw = await openWithPass(h.ring, pass); } catch { throw oops('That passphrase doesn’t match. Check caps lock and try again.'); }
    const key = await useKey(raw); raw.fill(0);
    await unlocked(key);
  }); },
  recover: () => { const p1 = $('#hp1').value, p2 = $('#hp2').value, code = $('#hrc').value; return busy('Unlocking…', async () => {
    checkNewPass(p1, p2);
    let raw;
    try { raw = await openWithCode(h.ring, code); } catch { throw oops('That recovery code doesn’t match. Check each group of four.'); }
    const ring = { ...h.ring, pass: await lockWithPass(raw, p1) };
    await S.hubSetRing(ring); h.ring = ring; cache.ring = ring; saveCache();
    const key = await useKey(raw); raw.fill(0);
    await unlocked(key);
    ctx.toast('Unlocked. Use your new passphrase from now on.');
  }); },
  changePass: () => { const p1 = $('#hp1').value, p2 = $('#hp2').value, cur = $('#hpc').value; return busy('Saving…', async () => {
    let raw;
    try { raw = await openWithPass(h.ring, cur); } catch { throw oops('Your current passphrase doesn’t match.'); }
    checkNewPass(p1, p2);
    const ring = { ...h.ring, pass: await lockWithPass(raw, p1) }; raw.fill(0);
    await S.hubSetRing(ring); h.ring = ring; cache.ring = ring; saveCache();
    ctx.toast('Passphrase changed. Your other devices stay unlocked.');
  }); },
  newCode: () => { const cur = $('#hpc2').value; return busy('Making…', async () => {
    let raw;
    try { raw = await openWithPass(h.ring, cur); } catch { throw oops('Your current passphrase doesn’t match.'); }
    const code = makeCode(), rec = await lockWithCode(raw, code); raw.fill(0);
    h.setup = { code, rec, change: true };
  }); },
  markSetup: async () => { h.err = ''; try { await saveSetup(); } catch (e) { h.err = e.userMsg || 'Could not save.'; } ctx.render(); window.scrollTo(0, 0); },
  paste: () => {
    const names = $('#hPaste').value.split('\n').map(x => x.replace(/\t.*$/, '').trim()).filter(Boolean);
    if (!names.length) return;
    let o = Math.max(-1, ...students(h.listCls).map(x => x.order ?? 0));
    names.forEach(name => put({ k: 'student', id: newId(), cls: h.listCls, name, order: ++o }));
    ctx.render(); ctx.toast(`Added ${names.length} to ${h.listCls}`);
  },
  contact: () => {
    const sid = $('#cStudent').value; if (!h.entries[sid]) return;
    const old = h.editContact && h.entries[h.editContact];
    const follow = $('#cFollow').value;
    const c = { ...(old || { k: 'contact', id: newId() }), sid, date: $('#cDate').value || today(), way: $('#cWay').value, with: $('#cWith').value.trim(),
      dir: document.querySelector('input[name="cDir"]:checked')?.value || 'out', about: $('#cAbout').value.trim(), text: $('#cText').value.trim(),
      follow, followText: $('#cFollowText').value.trim() };
    if (!c.about && !c.text && !c.follow) return $('#cAbout').focus();
    c.done = follow ? ($('#cDone') ? $('#cDone').checked : (old && old.follow === follow ? !!old.done : false)) : false;
    put(c); h.editContact = null; h.parSid = sid; ctx.render(); ctx.toast(old ? 'Contact saved' : `Contact saved for ${nameOf(sid)}`);
  },
  newRound: () => {
    const name = ($('#rName').value || '').trim() || roundName();
    const r = { k: 'confev', id: newId(), name, made: Date.now() };
    put(r); h.round = r.id; ctx.render(); ctx.toast(`Started ${name}`);
  },
  note: () => {
    const text = $('#nText').value.trim(); if (!text) return $('#nText').focus();
    put({ k: 'note', id: newId(), sid: $('#nStudent').value, subject: $('#nSubject').value, date: today(), text, tag: document.querySelector('input[name="nTag"]:checked')?.value || '' });
    const keep = [$('#nStudent').value, $('#nSubject').value];
    ctx.render(); $('#nStudent').value = keep[0]; $('#nSubject').value = keep[1]; ctx.toast('Note saved');
  },
};
function onSubmit(e) {
  const f = e.target.closest('form[data-hform]'); if (!f) return;
  e.preventDefault();
  const fn = FORMS[f.dataset.hform]; if (fn) fn(f);
}

const CHG = {
  unseenSubject: (d, el) => { h.unseen.subject = el.value; ctx.render(); },
  quickF: (d, el) => { quick.f = el.value; const m = h.entries[h.markId]; const f = m && quickField(m); const inp = $('#hubQuick'); if (inp && f) inp.placeholder = f.f === 'score' ? 'al 37' : f.f === 'comment' ? 'al Great work' : 'al 3+'; quickPreview(); inp?.focus(); },
  codeSaved: (d, el) => { const b = $('#hubFinish'); if (b) b.disabled = !el.checked; },
  useTpl: (d, el) => {
    const t = el.value === LS_TPL.id ? LS_TPL : h.entries[el.value]; if (!t || !draft) return;
    readSetup();
    draft.how = JSON.parse(JSON.stringify(t.how)); draft.tag = t.tag || draft.tag;
    if (t.how?.rubric) draft.how.rubric = t.how.rubric.map(r => ({ ...r, id: newId().slice(0, 8) }));
    const subj = t.subject && settings().subjects.find(x => x.toLowerCase() === t.subject.toLowerCase());
    if (subj) draft.subject = subj;
    else if (t === LS_TPL) draft.subject = t.subject;
    if (t === LS_TPL && !draft.title) draft.title = 'Learning skills';
    ctx.render();
  },
  aka: (d, el) => { const s = h.entries[d.id]; const v = el.value.split(',').map(x => x.trim()).filter(Boolean).join(', '); if (s && (s.aka || '') !== v) { put({ ...s, aka: v }); rematch(); } },
  profile: (d, el) => { const id = 'prof_' + d.id, p = h.entries[id] || { k: 'profile', id, sid: d.id }; if ((p[d.f] || '') !== el.value) put({ ...p, [d.f]: el.value }); },
  starter: (d, el) => { h.starter[d.k] = el.value; },
  withParents: (d, el) => { h.withParents = el.checked; },
  family: (d, el) => { const id = 'fam_' + d.id, f = h.entries[id] || { k: 'family', id, sid: d.id }; if ((f.who || '') !== el.value) put({ ...f, who: el.value }); },
  conf: (d, el) => { const c = confOf(curRound()?.id, h.sid) || {}; if ((c[d.f] || '') !== el.value) { saveConf({ [d.f]: el.value }); if (['date', 'time', 'follow'].includes(d.f)) softRender(); } },
  confExtra: (d, el) => saveConf({ extra: el.checked }),
  confDone: (d, el) => saveConf({ done: el.checked }),
  roundName: (d, el) => { const r = h.entries[d.id], v = el.value.trim(); if (r && v && r.name !== v) put({ ...r, name: v }); },
  matchPick: (d, el) => {
    const u = g.unmatched[+d.i], s = h.entries[el.value]; if (!u || !s) return;
    const names = namesOf(s).slice(1); if (!names.some(n => norm(n) === norm(u.raw))) names.push(u.raw);
    put({ ...s, aka: names.join(', ') }); rematch(); ctx.render(); ctx.toast(`“${u.raw}” now goes to ${s.name}`);
  },
  gTab: (d, el) => { setG({ tabs: { ...(gconf().tabs || {}), [d.s]: el.value } }); if (G.connected()) gLoad().catch(console.error); },
  name: (d, el) => { const s = h.entries[d.id]; if (s && s.name !== el.value.trim()) { put({ ...s, name: el.value.trim() }); if (g.state === 'ok') rematch(); } },
  cell: (d, el) => {
    const m = h.entries[h.markId]; if (!m) return;
    m.grid = m.grid || {};
    const c = m.grid[d.s] = { ...(m.grid[d.s] || {}) };
    if (d.f === 'code') c.code = el.value;
    else if (d.f === 'score') c.score = el.value === '' ? '' : Number(el.value);
    else if (d.f === 'level') c.level = el.value;
    else if (d.f === 'comment') c.comment = el.value;
    else if (d.f === 'rub') c.rub = { ...(c.rub || {}), [d.r]: el.value };
    else if (d.f === 'chk') c.chk = { ...(c.chk || {}), [d.r]: el.checked };
    else if (d.f === 'mod') c.mod = el.checked;
    put(m);
    const row = el.closest('tr');
    if (d.f === 'code' && row) {
      row.className = c.code ? 'coded code-' + c.code : '';
      row.querySelectorAll('[data-hchg="cell"]').forEach(x => { if (x.dataset.f !== 'code') x.disabled = !!c.code; });
    }
    if ((d.f === 'score' || d.f === 'mod') && row) { const p = row.querySelector('.pctv'); if (p) p.textContent = c.score !== '' && c.score != null ? pct(c.score, outFor(m, c)) + '%' : ''; }
    const cnt = $('#hubCounts'); if (cnt) cnt.innerHTML = countsLine(markCounts(m));
  },
  restore: async (d, el) => {
    const f = el.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.kind !== 'dayplans-hub-backup' || !data.ring?.chk) throw 0;
      if (!(await keyFits(h.key, data.ring))) return ctx.toast('That backup was made with a different hub key, so it can’t be opened here.');
      let n = 0;
      for (const [id, rec] of Object.entries(data.docs || {})) { cache.docs[id] = rec; cache.pending[id] = 1; await openDoc(id, rec); n++; }
      saveCache(); flushSoon(); ctx.render(); ctx.toast(`Restored ${n} items`);
    } catch { ctx.toast('That file is not a teacher hub backup.'); }
  },
};
function onChange(e) {
  const el = e.target.closest('[data-hchg]'); if (!el) return;
  const fn = CHG[el.dataset.hchg]; if (fn) fn({ ...el.dataset }, el, e);
}

// For tests only.
export const _test = { lastSeen, unseen, everythingRows, clearClass, followUps, exportContacts, exportConf, parentLines, confOrder, quick, quickParse, h, g, cache: () => cache, makeCode, normCode, openWithPass, openWithCode, keyFits, flush, onRemote, matchName, parseAssess, copyText, exportMarks, writeMarks, backupIfDue, gLoad, markParts, hashOf };
