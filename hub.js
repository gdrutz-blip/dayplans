// Teacher hub: class lists, marks and quick notes, behind your sign-in and a passphrase.
//
// How it stays private:
// - A random 256-bit hub key locks every entry (AES-GCM) on this device before it is saved or synced.
// - The hub key is itself locked twice: by your passphrase and by your recovery code (PBKDF2 + AES-GCM).
//   Only those locked copies are synced (users/{uid}/hubmeta/ring). Nobody can open them without one of the two.
// - Once unlocked, the key stays on this device (IndexedDB, not readable as text) until you tap Lock or sign out.
// - Supply plans, supply links and the day planner backup never include hub data.
// The code holds no student data. Test with made-up names.
import * as S from './sync.js?v=21';
import * as E from './engine.js?v=21';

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
};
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
}
async function onUser(u) {
  if (u && h.user && u.uid === h.user.uid && h.ringState !== 'error') return; // same person again: nothing to do
  S.hubUnwatch();
  h.key = null; h.entries = {}; h.setup = null; h.err = '';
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
}
export async function lock() {
  S.hubUnwatch();
  if (h.user) await dropKey(h.user.uid);
  h.key = null; h.entries = {}; h.mode = 'unlock';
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
  if (how.score && c.score !== '' && c.score != null) return how.score.out == 100 ? `${c.score}%` : `${c.score}/${how.score.out} (${pct(c.score, how.score.out)}%)`;
  const rub = (how.rubric || []).map(r => c.rub?.[r.id] || '–');
  if (rub.some(x => x !== '–')) return rub.join(' · ');
  const chk = how.check || [];
  if (chk.some(r => c.chk?.[r.id])) return `${chk.filter(r => c.chk?.[r.id]).length}/${chk.length} done`;
  if (how.comment && c.comment) return '💬';
  return '';
}
function howText(how) {
  const out = [];
  if (how?.score) out.push(how.score.out == 100 ? 'Percent' : `Score out of ${how.score.out}`);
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
    else if (cellFilled(m, c)) { n.marked++; if (m.how?.score && c.score !== '' && c.score != null) n.scores.push(pct(c.score, m.how.score.out)); }
  });
  n.avg = n.scores.length ? Math.round(n.scores.reduce((a, b) => a + b, 0) / n.scores.length) : null;
  return n;
}

// ---------------- views ----------------
export function title() { return 'Teacher hub'; }
export function headerExtra() {
  if (!h.key) return h.user && h.ring ? '<span class="sync">🔒 Locked</span>' : '';
  const n = waiting();
  const s = h.syncErr ? '⚠ Not synced yet' : n ? (navigator.onLine === false ? `Offline · ${n} waiting` : 'Saving…') : '✓ Synced';
  return `<span class="sync">${s}</span><button data-h="lock" aria-label="Lock the hub">🔒 Lock</button>`;
}
export function view() {
  document.body.classList.toggle('hub-wide', !!(h.key && h.view === 'mark' && !h.editSetup) || (h.key && h.view === 'marks' && h.marksView === 'grid'));
  if (!S.configured()) return `<div class="card"><h3>Turn on sync first</h3><p>The teacher hub keeps its locked data in your sync account, so it needs sync. See Setup → Sync.</p></div>`;
  if (!h.user) return `<div class="card"><h3>🔐 Teacher hub</h3><p>Sign in first, with the same email and password as your day plans.</p>
    <button class="btn primary" data-act="tab" data-tab="setup">Go to Setup → Sync</button></div>`;
  if (h.setup) return viewRecoveryCode();
  if (h.ringState === 'loading' || h.ringState === 'idle') return '<p class="muted pad">Loading…</p>';
  if (h.ringState === 'error') return `<div class="card"><h3>Can’t reach your hub</h3><p>Check the internet connection, then try again.</p><button class="btn" data-h="retry">Try again</button></div>`;
  if (!h.ring) return viewFirstSetup();
  if (!h.key) return h.mode === 'recover' ? viewRecover() : viewUnlock();
  const tabs = [['marks', 'Marks'], ['classes', 'Class lists'], ['notes', 'Quick notes'], ['settings', '⚙ Hub']];
  const cur = h.view === 'mark' ? 'marks' : h.view;
  let html = `<div class="chips hub-tabs">${tabs.map(([v, t]) => `<button class="${cur === v ? 'on' : ''}" data-h="view" data-v="${v}">${t}</button>`).join('')}</div>`;
  if (h.bad) html += `<div class="banner warn">${h.bad} saved item${h.bad > 1 ? 's' : ''} could not be opened on this device.</div>`;
  html += ({ marks: viewMarks, mark: viewMark, classes: viewClasses, notes: viewNotes, settings: viewSettings })[h.view]();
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
    <span class="grow"></span>
    <div class="chips hub-mini"><button class="${h.marksView === 'list' ? 'on' : ''}" data-h="marksView" data-v="list">List</button><button class="${h.marksView === 'grid' ? 'on' : ''}" data-h="marksView" data-v="grid">Class view</button></div></div>`;
  // Follow up: Absent and Awaiting in this subject
  const follow = [];
  marks.forEach(m => (m.classes || []).filter(c => !h.cls || c === h.cls).flatMap(c => students(c)).forEach(s => {
    const code = m.grid?.[s.id]?.code; if (code === 'ABS' || code === 'AWT') follow.push({ m, s, code });
  }));
  if (follow.length) html += `<details class="card hub-follow"><summary><b>Follow up:</b> ${follow.filter(f => f.code === 'ABS').length} Absent, ${follow.filter(f => f.code === 'AWT').length} Awaiting in ${esc(h.subject)}</summary>
    <div class="list">${follow.map(f => `<div class="item" data-h="openMark" data-id="${f.m.id}"><span class="grow"><b>${esc(f.s.name)}</b> <span class="small muted">${esc(f.s.cls)}</span><br><span class="small">${esc(f.m.title)} · ${esc(fmt(f.m.date))}</span></span><span class="code-tag code-${f.code}">${CODES[f.code]}</span></div>`).join('')}</div></details>`;
  if (!marks.length) return html + `<div class="empty">No ${esc(h.subject)} marks${h.cls ? ' for ' + esc(h.cls) : ''} yet.</div>`;
  if (h.marksView === 'grid') return html + classView(marks);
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
function classView(marks) {
  const cols = [...marks].reverse(); // oldest on the left
  const groups = (h.cls ? [h.cls] : settings().classes).map(c => [c, students(c)]).filter(([, l]) => l.length);
  return `<div class="hub-scroll"><table class="hub-grid hub-overview"><thead><tr><th class="sticky">Student</th>${cols.map(m => `<th><a href="#" data-h="openMark" data-id="${m.id}">${esc(m.title)}</a><div class="small muted">${esc(fmt(m.date))}</div></th>`).join('')}</tr></thead>
    <tbody>${groups.map(([c, list]) => `<tr class="grp"><td class="sticky" colspan="1">${esc(c)}</td><td colspan="${cols.length}"></td></tr>` + list.map(s => `<tr><td class="sticky">${esc(s.name)}</td>${cols.map(m => {
      if (!(m.classes || []).includes(s.cls)) return '<td class="na"></td>';
      const c = m.grid?.[s.id]; return `<td class="${c?.code ? 'code-' + c.code : ''}">${esc(summary(m, c))}</td>`;
    }).join('')}</tr>`).join('')).join('')}</tbody></table></div>`;
}

// Add new mark: the setup (draft) and the grid
let draft = null;
function blankDraft() {
  const cl = settings().classes;
  return { k: 'mark', id: newId(), subject: h.subject || settings().subjects[0], classes: h.cls ? [h.cls] : [...cl], title: '', date: today(), tag: '', exp: '',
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
  crit.forEach(r => head.push(`<th>${esc(r.name)}</th>`));
  if (how.level) head.push(`<th>${crit.length ? 'Overall' : 'Level'}</th>`);
  chk.forEach(r => head.push(`<th>${esc(r.name)}</th>`));
  if (how.comment) head.push('<th class="wide">Comment</th>');
  const lvlSel = (v, attrs) => `<select class="hub-in" ${attrs}><option value=""></option>${scaleOf(how).map(l => `<option ${l === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const row = s => {
    const c = m.grid?.[s.id] || {}, dis = c.code ? 'disabled' : '', a = f => `data-hchg="cell" data-s="${s.id}" data-f="${f}" ${dis}`;
    let r = `<tr class="${c.code ? 'coded code-' + c.code : ''}"><td class="sticky">${esc(s.name)}</td>
      <td><select class="hub-in code-sel" data-hchg="cell" data-s="${s.id}" data-f="code"><option value=""></option>${Object.entries(CODES).map(([k, t]) => `<option value="${k}" ${c.code === k ? 'selected' : ''}>${t}</option>`).join('')}</select></td>`;
    if (how.score) r += `<td class="nowrap"><input class="hub-in num" type="number" inputmode="decimal" step="any" min="0" value="${esc(c.score ?? '')}" ${a('score')}>${how.score.out != 100 ? `<span class="small muted pctv">${c.score !== '' && c.score != null ? pct(c.score, how.score.out) + '%' : ''}</span>` : ''}</td>`;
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
    <p class="small muted pad" style="padding-top:0;padding-bottom:6px">Blank means not marked yet. Absent and Awaiting show under Follow up. Excused is left out of the average. Everything saves as you go.</p>
    <div class="hub-scroll"><table class="hub-grid"><thead><tr>${head.join('')}</tr></thead>
    <tbody>${groups.map(([c, list]) => (groups.length > 1 ? `<tr class="grp"><td class="sticky">${esc(c)}</td><td colspan="${head.length - 1}"></td></tr>` : '') + list.map(row).join('')).join('')}</tbody></table></div>
    ${groups.length ? '' : '<div class="empty">No students in these classes yet. Add them in Class lists.</div>'}`;
}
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
    <div class="section-title" style="margin-left:0">How you marked it (pick one or more)</div>
    <label class="check"><input type="checkbox" id="hScore" ${how.score ? 'checked' : ''}> Percent, or a score out of <input id="hOut" class="input inl" type="number" min="1" step="any" value="${esc(how.score?.out ?? 100)}"></label>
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
  d.title = $('#mTitle').value.trim(); d.date = $('#mDate').value || today(); d.tag = $('#mTag').value; d.exp = $('#mExp').value.trim();
  const out = Number($('#hOut').value) || 100;
  d.how = {
    score: $('#hScore').checked ? { out } : null, level: $('#hLevel').checked,
    rubric: $('#hRubric').checked ? linesToItems($('#hCrit').value, d.how.rubric) : [],
    check: $('#hCheck').checked ? linesToItems($('#hItems').value, d.how.check) : [],
    comment: $('#hComment').checked,
  };
  if ($('#hScale').value === 'egsn') d.how.scale = 'egsn';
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
    <div class="row wrap"><label class="field grow">Student<select id="nStudent">${list.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
    <label class="field grow">Subject<select id="nSubject"><option value="">Any</option>${settings().subjects.map(s => `<option>${esc(s)}</option>`).join('')}</select></label></div>
    <label class="field">Note<textarea id="nText" rows="3" placeholder="Explained the strategy to a partner using a number line"></textarea></label>
    <button class="btn primary" type="submit">Save note</button></form>` : `<div class="card"><p>Add students to ${esc(h.notesCls)} in Class lists first.</p></div>`) +
    (notes.length ? `<div class="list">${notes.map(n => `<div class="item"><div class="when">${esc(fmt(n.date))}</div><div class="grow"><b>${esc(nameOf(n.sid))}</b>${n.subject ? ` <span class="small muted">${esc(n.subject)}</span>` : ''}<div class="note">${esc(n.text)}</div></div>
      <button class="btn ghost sm danger" data-h="rmNote" data-id="${n.id}" aria-label="Delete note">✕</button></div>`).join('')}</div>` : '<div class="empty">No notes for this class yet.</div>');
}

function viewSettings() {
  const s = settings(), tpls = all('template').sort((a, b) => a.name.localeCompare(b.name));
  return `<div class="card"><h3>🔓 Unlocked on this device</h3><p class="small muted">It stays unlocked until you tap Lock or sign out, so keep your phone and laptop locked.</p>
    <button class="btn" data-h="lock">🔒 Lock now</button></div>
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
      <p class="small muted">The backup file is locked: it opens only in this hub with your passphrase. Automatic backups to your Google Drive come in a later step.</p></div>`;
}

// ---------------- actions ----------------
const H = {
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
};
function onClick(e) {
  const el = e.target.closest('[data-h]'); if (!el) return;
  if (el.tagName === 'A') e.preventDefault();
  const fn = H[el.dataset.h]; if (fn) fn({ ...el.dataset }, el, e);
}

const FORMS = {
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
  note: () => {
    const text = $('#nText').value.trim(); if (!text) return $('#nText').focus();
    put({ k: 'note', id: newId(), sid: $('#nStudent').value, subject: $('#nSubject').value, date: today(), text });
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
  name: (d, el) => { const s = h.entries[d.id]; if (s && s.name !== el.value.trim()) put({ ...s, name: el.value.trim() }); },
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
    put(m);
    const row = el.closest('tr');
    if (d.f === 'code' && row) {
      row.className = c.code ? 'coded code-' + c.code : '';
      row.querySelectorAll('[data-hchg="cell"]').forEach(x => { if (x.dataset.f !== 'code') x.disabled = !!c.code; });
    }
    if (d.f === 'score' && row) { const p = row.querySelector('.pctv'); if (p) p.textContent = c.score !== '' ? pct(c.score, m.how.score.out) + '%' : ''; }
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
export const _test = { h, cache: () => cache, makeCode, normCode, openWithPass, openWithCode, keyFits, flush, onRemote };
