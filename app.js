import * as E from './engine.js?v=43';
import * as S from './sync.js?v=43';
import { fetchSheet } from './sheets.js?v=43';
import * as T from './timetable.js?v=43';
import * as D from './daysheet.js?v=43';
import * as G from './guides.js?v=43';
import { qrSvg } from './qr.js?v=43';

const LS_KEY = 'dayplans.v1';
const EARLIER = '2000-01-01'; // "done before I started using the app"
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let st = loadLocal();
// Saturday and Sunday never show: a weekend date moves to the weekday in that direction (Monday going forward).
const weekdayOf = (d, dir = 1) => { while ([0, 6].includes(E.weekday(d))) d = E.addDays(d, dir); return d; };
// The app opens on Week, Monday to Friday (his ask, Dec 11).
const ui = { tab: 'ahead', date: weekdayOf(E.todayISO()), cls: st.classes[0]?.id, showDone: false, ahead: 'day', weekFrom: null, setupDay: 1, open: new Set(), daySheet: false, supplyDays: 1, importMode: 'list', remOpen: null };
let syncState = 'local';
let pushTimer = null, shareTimer = null, retryTimer = null;
// Undo: the saved state before each change, newest last (Ctrl+Z / Cmd+Z, or Undo on the message).
const undoStack = [];
let lastSnap = null, lastKey = null;
const keyOf = E.contentKey;
function remember() { lastSnap = JSON.stringify(st); lastKey = keyOf(st); }

// ---------------- storage ----------------
function migrate(s) {
  const d = E.defaultState();
  const out = { ...d, ...s };
  out.supply = { ...d.supply, ...(s.supply || {}) };
  out.supply.dayNotes = { ...(out.supply.dayNotes || {}) };
  out.timetable = { ...d.timetable, ...(s.timetable || {}) };
  out.cycle = { ...d.cycle, ...(s.cycle || {}) };
  out.sheet = { ...d.sheet, ...(s.sheet || {}) };
  out.dayNotes = { ...(s.dayNotes || {}) };
  out.extraBlocks = { ...(s.extraBlocks || {}) };
  out.reminders = { ...(s.reminders || {}) };
  out.orderTweaks = { ...(s.orderTweaks || {}) };
  out.dayPlans = { ...(s.dayPlans || {}) };
  out.dayMore = { ...(s.dayMore || {}) };
  out.dayTop = { ...(s.dayTop || {}) };
  out.weekTop = { ...(s.weekTop || {}) };
  out.dutyDay = { ...(s.dutyDay || {}) };
  return E.migrateKinds(out);
}
function loadLocal() {
  try { const raw = localStorage.getItem(LS_KEY); if (raw) return migrate(JSON.parse(raw)); } catch (e) { console.warn(e); }
  return migrate(E.defaultState());
}
function saveLocal() { localStorage.setItem(LS_KEY, JSON.stringify(st)); }
function save(msg) {
  const changed = lastKey !== null && keyOf(st) !== lastKey;
  if (changed) { undoStack.push(lastSnap); if (undoStack.length > 40) undoStack.shift(); }
  st.updatedAt = Date.now();
  saveLocal(); remember();
  render();
  if (msg) toast(msg, changed);
  syncOut();
}
function undo() {
  if (!undoStack.length) return toast('Nothing to undo');
  // When the Sheet was last read, and the codes on printed supply plans, aren't changes to take back.
  const { sheet: { lastSync, lastError }, supply: { prints } } = st;
  st = migrate(JSON.parse(undoStack.pop()));
  Object.assign(st.sheet, { lastSync, lastError }); if (prints) st.supply.prints = prints;
  st.updatedAt = Date.now();
  saveLocal(); remember();
  closeSheet(); render(); toast('Undone');
  syncOut();
}
function syncOut() {
  if (S.currentUser()) {
    clearTimeout(pushTimer); syncState = 'saving'; renderHeader();
    pushTimer = setTimeout(syncNow, 800);
    shareOut(); printsOut();
  }
}
// Keep the live supply link up to date: after every change, and when the app opens or a new day starts.
function shareOut() {
  if (!S.currentUser() || !st.supply.live || !st.supply.shareId) return;
  clearTimeout(shareTimer);
  shareTimer = setTimeout(() => S.publishShare(st.supply.shareId, liveSnapshot()).catch(console.error), 2500);
}
// Printed supply plans with a QR code: the page behind each code follows the plan until that day starts.
let printTimer = null;
function printsOut() {
  clearTimeout(printTimer);
  const list = Object.values(st.supply.prints || {}).filter(p => p.dates[0] >= today());
  if (S.currentUser() && list.length) printTimer = setTimeout(() => list.forEach(p => S.publishShare(p.id, D.supplySnapshot(st, p.dates)).catch(console.error)), 3000);
}

// ---------------- sync: putting two devices together ----------------
// base: the plan as it was when this device last matched the account. Comparing both sides with it shows what
// each device changed since, so an older copy opened on one device never replaces newer work from the other.
const BASE_KEY = 'dayplans.base';
let base = null; // { uid, state }
function loadBase(uid) {
  if (base?.uid === uid) return base.state;
  try { const b = JSON.parse(localStorage.getItem(BASE_KEY)); if (b?.uid === uid) { base = { uid, state: migrate(b.state) }; return base.state; } } catch (e) { console.warn(e); }
  return null;
}
function saveBase(uid, state) {
  base = { uid, state: structuredClone(state) };
  try { localStorage.setItem(BASE_KEY, JSON.stringify(base)); } catch (e) { console.warn(e); localStorage.removeItem(BASE_KEY); }
}
// Show a plan that includes the other device's changes. When this device last read the Sheet stays its own.
function adopt(state) {
  const { lastSync, lastError } = st.sheet;
  st = migrate(state); Object.assign(st.sheet, { lastSync, lastError });
  saveLocal(); remember(); undoStack.length = 0;
}
let syncBusy = false, syncAgain = false;
async function syncNow() {
  const u = S.currentUser(); if (!u) return;
  if (syncBusy) { syncAgain = true; return; }
  syncBusy = true; clearTimeout(retryTimer);
  try {
    const was = loadBase(u.uid), sent = structuredClone(st), sentKey = keyOf(sent);
    const saved = await S.exchange(raw => {
      if (!raw) return sent;
      const theirs = migrate(raw), k = keyOf(theirs);
      if (k === sentKey) return null;
      if (!was) return sent.updatedAt > theirs.updatedAt ? sent : null; // never matched on this device: the newer one
      const wasKey = keyOf(was);
      if (k === wasKey) return sent;
      return sentKey === wasKey ? null : E.mergeStates(was, sent, theirs);
    });
    if (saved && S.currentUser()?.uid === u.uid) {
      const now = migrate(saved), nowKey = keyOf(now), cur = keyOf(st);
      saveBase(u.uid, now);
      if (cur !== sentKey) { // something was changed here while saving: keep it, and save again
        if (nowKey !== sentKey) { adopt(E.mergeStates(sent, st, now)); render(); }
        syncAgain = true;
      } else if (nowKey !== cur) { adopt(now); render(); toast('Updated from your other device'); }
    }
    syncState = 'synced';
  } catch (e) {
    console.error(e); syncState = 'error';
    retryTimer = setTimeout(syncNow, 30000);
  }
  syncBusy = false; renderHeader();
  if (syncAgain) { syncAgain = false; syncOut(); }
}
function toast(msg, canUndo = false) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${canUndo ? '<button class="toast-undo" data-act="undo">Undo</button>' : ''}`;
  t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, Math.max(canUndo ? 6000 : 2600, msg.length * 55));
}

// ---------------- small builders ----------------
const today = () => E.todayISO();
// Before school / After school on Today: shown like a period, tap to change.
function extraCard(head, text, date, edit) {
  const open = edit ? `data-act="dayExtras" data-date="${date}"` : '';
  return `<div class="card block extra-card"><div class="row"><span class="chip chip-extra">${head}</span><span class="grow"></span>${edit ? `<button class="btn ghost sm" ${open} aria-label="Options">⋯</button>` : ''}</div>
    <div class="lesson-title" ${open}>${esc(text)}</div></div>`;
}
function extraRow(head, text, date, past) {
  return `<div class="wrow cls extra-row" style="--c:var(--extrac)" ${past ? '' : `data-act="dayExtras" data-date="${date}"`}><span class="wtime"></span>
    <div class="grow"><div class="wcls">${head}</div><div class="wtitle"><b>${esc(text)}</b></div></div></div>`;
}
// Note for the day, and before / after school: one sheet.
function dayExtrasSheet(date) {
  const x = E.dayExtras(st, date), wd = E.WEEKDAYS[E.weekday(date)], day = E.fmtDate(date);
  const box = (k, lab, ph) => `<label class="field">${lab}<input id="dx_${k}" value="${esc(x[k])}" placeholder="${ph}" enterkeyhint="done"></label>
      <div class="row wrap small">${x.cycleKey != null ? `<label class="check"><input type="checkbox" class="dxEvery" id="dx_${k}Cycle" ${x[k + 'Cycle'] ? 'checked' : ''}> Every Day ${x.cycleKey}</label>` : ''}
      <label class="check"><input type="checkbox" class="dxEvery" id="dx_${k}Every" ${x[k + 'Weekly'] ? 'checked' : ''}> Every ${wd}</label></div>`;
  openSheet(`<h2>${esc(E.fmtDate(date, true))}</h2>
    <form data-form="dayExtras" data-date="${date}">
    <label class="field">Note for the day<input id="dx_note" value="${esc(x.note)}" placeholder="Alex at field trip" enterkeyhint="done"></label>
    <p class="small muted" style="margin:-4px 0 10px">Shows at the top of ${esc(day)}. Only you see these; they don't go in supply plans.</p>
    ${box('before', 'Before school', 'Staff meeting 8:15')}
    ${box('after', 'After school', 'Staff meeting 3:45')}
    <p class="small muted">Leave the Every boxes unticked for this day only. Clear a box to remove it.</p>
    <div class="actions"><button type="button" class="btn" data-act="closeSheet">Cancel</button><button class="btn primary">Save</button></div></form>`);
  if (typeReady()) $('#dx_note')?.focus();
}
function saveDayExtras(f) {
  const v = k => $('#dx_' + k)?.value || '', c = k => !!$('#dx_' + k)?.checked;
  const ev = k => c(k + 'Cycle') ? 'cycle' : c(k + 'Every') ? 'weekday' : '';
  E.setDayExtras(st, f.dataset.date, { note: v('note'), before: v('before'), after: v('after'), beforeEvery: ev('before'), afterEvery: ev('after') });
  closeSheet(); save('Saved');
}

// Prep and Other blocks show like a class: a "Prep" or "Other" heading, then what's typed for it
// (a meeting, Class Celebration) in bold. Breaks stay one quiet line.
const kindChip = k => `<span class="chip chip-${k}">${E.KINDS[k]}</span>`;
const dutyChip = '<span class="chip chip-duty">Duty</span>';
// A duty that's off this day (swapped or cancelled): struck through, so he sees it isn't his today.
const dutyOffLine = b => `<span class="duty-off"><s>${esc(b.dutyOff)}</s> off this day${b.dutyNote ? `: ${esc(b.dutyNote)}` : ''}</span>`;
const otherChip = kindChip('other');
const titled = k => k === 'prep' || k === 'other';
const kindTitle = (k, name) => name && name !== E.KINDS[k] ? name : '';
const otherTitle = name => kindTitle('other', name);
const ink = c => esc(E.readableColor(c || '#475467'));
const chip = cid => { const c = E.getClass(st, cid); return c ? `<span class="chip" style="background:${ink(c.color)}">${esc(c.subject)} ${esc(c.section)}</span>` : ''; };
// Unit names often come from file names, so show underscores as spaces.
const niceName = t => String(t || '').replace(/_+/g, ' ').trim();
const unitTitle = l => niceName(l?.unitId && st.units[l.unitId]?.title);
const linksHtml = links => links?.length ? `<div class="links">${links.map(k => `<a href="${esc(k.url)}" target="_blank" rel="noopener">📎 ${esc(k.label || E.linkLabel(k.url))}</a>`).join('')}</div>` : '';
// Notes text with its web addresses as tappable links (named Slides, Doc, … where we can tell).
// Catches full links (https://…), www.… and bare addresses like yahoo.ca or bit.ly/abc.
const WEB_RE = /(?<![@\w.\/-])(?:https?:\/\/[^\s<]+|www\.[^\s<]+|(?:[a-z0-9-]+\.)+(?:com|ca|org|net|edu|gov|io|ly|co|me|app|ai|tv|info|us|uk|link|page|site|dev)\b(?:\/[^\s<]*)?)/gi;
const linkify = t => esc(t).replace(WEB_RE, m => {
  const trail = (m.match(/[.,;:!?)]+$/) || [''])[0], u = m.slice(0, m.length - trail.length);
  const href = /^https?:\/\//i.test(u) ? u : 'https://' + u;
  const raw = href.replace(/&amp;/g, '&'), name = E.linkLabel(raw);
  return `<a href="${href}" target="_blank" rel="noopener">🔗 ${esc(name && name !== raw ? name : u.replace(/&amp;/g, '&'))}</a>${trail}`;
}).replace(/\n/g, '<br>');
const shortDate = d => d && d > EARLIER ? E.fmtDate(d) : '';
const waitText = id => { const l = st.lessons[id]; if (!l) return ''; const u = unitTitle(l);
  return `${u ? `${u}: ` : ''}“${l.title}” starts ${E.fmtDate(l.startOn)}`; };
const holdTag = l => l && !l.done && l.startOn && l.startOn > today() ? `<span class="start-tag">📅 from ${esc(E.fmtDate(l.startOn))}</span>` : '';

// The "Start on a date" box, used in the lesson and unit sheets. firstId: the lesson that gets the date.
function startDateBox(firstId, act, extra = '') {
  const l = st.lessons[firstId]; if (!l) return '';
  const c = E.getClass(st, l.classId);
  const also = E.matchingLessons(st, firstId, { wholeUnit: act === 'uStartOn' });
  return `<div class="section-title">Start on a date</div>
    <p class="small muted">${act === 'uStartOn' ? 'This unit' : 'This lesson'} and every lesson after it in ${esc(c.subject)} ${esc(c.section)} wait until this date. Earlier lessons stay where they are.</p>
    ${l.startOn ? `<div class="banner info">Starts ${esc(E.fmtDate(l.startOn, true))} or the next ${esc(c.subject)} ${esc(c.section)} class after it.</div>` : ''}
    <div class="row"><input class="input grow" type="date" id="startDate" min="${today()}" value="${esc(l.startOn || '')}" aria-label="Start date">
      <button class="btn primary" data-act="${act}" data-id="${firstId}" ${extra}>Set date</button></div>
    ${also.length ? `<label class="check"><input type="checkbox" id="startAlso" checked> Same date for ${also.map(id => esc(E.className(st, st.lessons[id].classId))).join(', ')}</label>` : ''}
    ${l.startOn ? `<button class="btn ghost sm" data-act="startClear" data-id="${firstId}" data-unit="${act === 'uStartOn' ? 1 : 0}">Remove the date (start as soon as it's next)</button>` : ''}`;
}

// Lesson details with their labels ("Prep:", "Steps:") in bold and the steps' part headings in bold.
function detailsHtml(text) {
  return String(text || '').split('\n').map(line => {
    const m = /^([A-Za-z][A-Za-z &-]{1,28}):(?:\s(.*))?$/.exec(line);
    if (m && !/^\s/.test(line)) return `<b>${esc(m[1])}:</b> ${esc(m[2] || '')}`;
    const t = line.trim();
    if (/^\d+\.\s.+\(\d+ min\)$/.test(t)) return `<b>${esc(line)}</b>`;
    const r = /^(\s*)((?:\d+\s*[–-]\s*\d+ min|all)):(.*)$/.exec(line);
    if (r) return `${esc(r[1])}<b>${esc(r[2])}:</b>${esc(r[3])}`;
    return esc(line);
  }).join('\n');
}

function lessonBody(l, key, { showLinks = true, more = '' } = {}) {
  if (!l) return '';
  const open = ui.open.has(key);
  return `
    <div class="lesson-title">${esc(l.title)}${l.extra ? '<span class="extra-tag">extra</span>' : ''}</div>
    ${unitTitle(l) ? `<div class="unit-name">${esc(unitTitle(l))}</div>` : ''}
    ${l.note ? `<div class="note">${linkify(l.note)}</div>` : ''}
    ${more ? `<div class="note more-note">${linkify(more)}</div>` : ''}
    ${showLinks ? linksHtml(l.links) : ''}
    ${l.details ? `<button class="btn ghost sm" data-act="toggle" data-key="${esc(key)}">${open ? 'Hide' : 'Show'} full instructions ${open ? '▴' : '▾'}</button>
      ${open ? `<div class="details">${detailsHtml(l.details)}</div>` : ''}` : ''}`;
}

// ---------------- render ----------------
function render() {
  renderHeader();
  document.querySelectorAll('#tabs button').forEach(b => {
    const on = (b.dataset.group || b.dataset.tab).split(' ').includes(ui.tab);
    b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  const had = document.activeElement?.closest?.('#main [data-act]'), hadKey = had && JSON.stringify(had.dataset);
  const main = $('#main');
  const y = window.scrollY;
  main.innerHTML = ui.supplyPage ? viewSupplyPage() : planSwitch() + (({ today: viewToday, ahead: viewAhead, plans: viewPlans, setup: viewSetup })[ui.tab] || viewAhead)();
  document.body.classList.toggle('wide', ui.tab === 'ahead' && ui.ahead !== 'class');
  if (ui.supplyPage) fitSupplyPages();
  keyable(main);
  // Someone using the keyboard stays on the button they just pressed.
  if (hadKey) [...main.querySelectorAll('[data-act]')].find(x => JSON.stringify(x.dataset) === hadKey)?.focus({ preventScroll: true });
  window.scrollTo(0, y);
}
// Rows and titles that open something when tapped also work with Tab and Enter, and are read out as buttons.
// A card with its own ⋯ button already has a way in.
function keyable(root) {
  for (const el of root.querySelectorAll('div[data-act], b[data-act]')) {
    if (el.classList.contains('card') || el.parentElement.closest('.card.tap')) continue;
    const at = el.querySelector('a, button, input, .grip') ? el.querySelector('.wtitle, .slot-name') || el.querySelector('.grow') : el;
    if (at && !at.hasAttribute('role')) { at.setAttribute('role', 'button'); at.tabIndex = 0; }
  }
}
document.addEventListener('keydown', e => {
  if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.matches?.('div[role="button"], b[role="button"], span[role="button"]')) return;
  e.preventDefault(); e.target.click();
});
// The Plans tab holds three views: this week (opens first), today, and the unit plans.
function planSwitch() {
  if (!['ahead', 'today', 'plans'].includes(ui.tab)) return '';
  return `<div class="plan-switch" role="tablist">${[['ahead', 'This week'], ['today', 'Today'], ['plans', 'Unit plans']]
    .map(([t, label]) => `<button class="${ui.tab === t ? 'on' : ''}" data-act="tab" data-tab="${t}" role="tab" aria-selected="${ui.tab === t}">${label}</button>`).join('')}</div>`;
}
function syncLabel() {
  if (navigator.onLine === false) return '📴 Offline · saved plans';
  return ({ local: '', 'signed-out': 'Not synced', syncing: 'Syncing…', saving: 'Saving…', synced: '✓ Synced', error: '⚠ Sync error' })[syncState] || '';
}
function renderHeader() {
  const h = $('#top');
  if (ui.tab === 'today') {
    const isToday = ui.date === today();
    h.innerHTML = `<button data-act="day" data-n="-1" aria-label="Previous day">‹</button>
      <h1>${isToday ? 'Today · ' : ''}${esc(E.fmtDate(ui.date))}${st.cycle.on && E.dayKey(st, ui.date) ? ` · Day ${E.dayKey(st, ui.date)}` : ''}</h1>
      ${ui.date === weekdayOf(today()) ? '' : '<button data-act="goToday">Today</button>'}
      <button data-act="day" data-n="1" aria-label="Next day">›</button>`;
  } else {
    const title = { ahead: 'This week', plans: 'Unit plans', setup: 'Settings' }[ui.tab];
    h.innerHTML = `<h1>${title}</h1><span class="sync">${syncLabel()}</span>`;
  }
}

// ---------------- small lines at the top: the Sheet, lessons behind, backup ----------------
const stamp = ms => { const d = new Date(ms), t = d.toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
  return E.iso(d) === today() ? t : `${E.fmtDate(E.iso(d))}, ${t}`; };
// When the plans were last read from the Sheet, or what went wrong. The last good plans stay either way.
function sheetStatus() {
  const sh = st.sheet; if (!sh.url) return '';
  const as = sh.lastSync ? ` These are your plans from ${esc(stamp(sh.lastSync)).replace(/\.$/, '')}.` : '';
  const again = '<button class="btn sm" data-act="sheetSync">Try again</button>';
  let html;
  if (sheetBusy) html = '<p class="sheet-line">Checking your Sheet…</p>';
  else if (navigator.onLine === false) html = `<p class="sheet-line">Offline.${as}</p>`;
  else if (sh.lastError && !sh.lastError.startsWith(SKIPPED)) html = `<div class="banner bad row"><span class="grow"><b>Your Sheet didn’t load.</b> ${esc(sh.lastError)}${as}</span>${again}</div>`;
  else html = `${sh.lastError ? `<div class="banner warn">${esc(sh.lastError)}</div>` : ''}<p class="sheet-line">${sh.lastSync ? `Updated ${esc(stamp(sh.lastSync))}` : 'Not read from your Sheet yet'} <button class="btn ghost sm" data-act="sheetSync" aria-label="Update from your Sheet now">↻ Sheet</button></p>`;
  return `<div id="sheetStat">${html}</div>`;
}
const SKIPPED = 'Skipped some rows: ';
function refreshSheetStatus() { const el = $('#sheetStat'); if (el) el.outerHTML = sheetStatus(); }

// Classes that won't reach a date anchor in time. Tap one for its unit plan.
function behindBanner(list) {
  return list.map(({ a, by }) => `<div class="banner bad behind" data-act="plansFor" data-cls="${a.classId}">⚠ <b>${esc(E.className(st, a.classId))}</b> is behind by ${by} class${by === 1 ? '' : 'es'} for ${esc(a.label)} (${esc(E.fmtDate(a.date))}) ›</div>`).join('');
}

// Signed in, the plan is kept in the account. Without that the ticks are only on this device, so once a month
// it offers a backup. Kept outside the plan because each device has its own.
const BACKUP_KEY = 'dayplans.backup';
let accountKnown = !S.configured(); // false until we know whether someone is signed in
const backupInfo = () => { try { return JSON.parse(localStorage.getItem(BACKUP_KEY)) || {}; } catch { return {}; } };
function backupBanner() {
  if (!accountKnown || S.currentUser() || !Object.keys(st.lessons).length) return '';
  const { at, later } = backupInfo(), now = Date.now();
  if (now < (later || 0) || (at && now - at < 30 * 864e5)) return '';
  return `<div class="banner info"><b>💾 ${at ? `Last backup: ${esc(stamp(at)).replace(/\.$/, '')}.` : 'No backup yet.'}</b> Your ticks and changes are only on this device.
    <div class="row wrap" style="margin-top:8px"><button class="btn sm" data-act="exportJson">Download backup</button><button class="btn ghost sm" data-act="backupLater">Remind me in a week</button></div></div>`;
}

// ---------------- Today ----------------
function anchorBanner(a, s) {
  const cls = s.spare > 0 ? 'ok' : s.spare === 0 ? 'warn' : 'bad';
  const verdict = !a.lastLessonId ? 'Pick the last lesson before it' : s.spare > 0 ? `On track, ${s.spare} spare class${s.spare === 1 ? '' : 'es'}` : s.spare === 0 ? 'On track, no spare classes' : `Behind by ${-s.spare} class${s.spare === -1 ? '' : 'es'}`;
  return `<div class="banner ${a.lastLessonId ? cls : 'info'}">
    <b>${esc(E.fmtDate(a.date))} · ${esc(a.label)}</b> ${chip(a.classId)}<br>
    ${verdict}. ${s.needed} lesson${s.needed === 1 ? '' : 's'} + ${s.review} review left, ${s.avail} class${s.avail === 1 ? '' : 'es'} before it.
    ${s.held ? `<br>${s.held} class${s.held === 1 ? ' is' : 'es are'} left free before it, waiting for a lesson that starts ${esc(E.fmtDate(s.heldUntil))}.` : ''}
    ${s.endBy ? `<br>Instruction must end by <b>${esc(E.fmtDate(s.endBy))}</b>.` : ''}</div>`;
}

// The earliest recent school day with lessons not ticked (ticking in order keeps the guesses right).
// ✕ puts it away for that day.
const MISSED_KEY = 'dayplans.missedOk';
function missedBanner() {
  const m = E.missedLessons(st, today()), ok = localStorage.getItem(MISSED_KEY) || '';
  const d = Object.keys(m).sort().find(x => x > ok);
  if (!d) return '';
  const n = Object.keys(m[d]).length;
  return `<div class="banner warn row"><span class="grow">${esc(E.fmtDate(d))}: ${n} lesson${n === 1 ? '' : 's'} not ticked.</span>
    <button class="btn sm" data-act="openDay" data-date="${d}">Tick them</button><button class="btn ghost sm" data-act="missedOk" data-date="${d}" aria-label="Dismiss">✕</button></div>`;
}

const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
// "· 14 min left" for the block that's on.
function nowLeft(entries) {
  const ph = E.dayPhases(entries.map(e => e.block), nowMin()), i = ph ? ph.indexOf('now') : -1; if (i < 0) return '';
  const end = E.timeRange(entries[i].block.time)[1] ?? E.timeRange(entries[i + 1]?.block.time)[0];
  return end !== 9999 ? `· ${end - nowMin()} min left` : '';
}
// Each minute: move on when a period starts or ends, unless something is open or being typed.
let phaseKey = '';
function tickToday() {
  if (ui.tab !== 'today' || ui.date !== today() || ui.daySheet || ui.supplyPage) return;
  const entries = E.blocksFor(st, today()).map(b => ({ block: b }));
  const key = JSON.stringify(E.dayPhases(entries.map(e => e.block), nowMin()));
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || sheet().open;
  if (key !== phaseKey && !typing) { phaseKey = key; render(); return; }
  const el = $('#nowLeft'); if (el) el.textContent = nowLeft(entries);
}

function viewToday() {
  const t = today(), d = ui.date;
  const hasTimetable = Object.values(st.timetable).some(b => b.length);
  const hasLessons = Object.keys(st.lessons).length > 0;
  let html = '';
  if (!hasTimetable || !hasLessons) {
    html += `<div class="card"><h2>Welcome 👋</h2><p>Two quick steps and this page fills itself every day:</p>
      <ol><li>${hasTimetable ? '✅ ' : ''}Enter your timetable in <a href="#" data-act="tab" data-tab="setup">Settings</a>, or tap <a href="#" data-act="ttImport">Import timetable</a>.</li>
      <li>${hasLessons ? '✅ ' : ''}Import a unit for each class in <a href="#" data-act="tab" data-tab="plans">Unit plans</a> (paste your lesson list, links included).</li></ol></div>`;
  }
  const closed = E.noSchoolLabel(st, d);
  if (closed) return html + `<div class="empty">🌤️ ${esc(closed)}. No lessons.</div>`;
  html += backupBanner() + sheetStatus();
  html += `<div class="today-tools">
    <button class="btn sm ${ui.daySheet ? 'on' : ''}" data-act="daySheet">${ui.daySheet ? '‹ Back to cards' : '📄 Day sheet'}</button>
    <button class="btn sm" data-act="supplySheet" data-date="${d}">🧑‍🏫 Supply plan</button></div>`;
  if (ui.daySheet) return html + viewDaySheet(d);
  const pl = E.plan(st, t);
  if (d === t) {
    for (const a of st.anchors.filter(a => a.date >= t).sort((x, y) => x.date.localeCompare(y.date))) {
      const s = E.anchorStatus(st, a, t, pl);
      if (s.daysAway <= 21) html += anchorBanner(a, s);
    }
  }
  if (d === t || d === weekdayOf(t)) {
    html += missedBanner();
  }
  const entries = d < t ? E.pastDay(st, d) : (pl.days[d] || []);
  if (!entries.length) return html + `<div class="empty">No blocks on this day's timetable.</div>`;
  const interactive = d === t;
  // A recent day that wasn't ticked: each period shows the lesson it most likely was, ready to tick.
  if (d < t) { const m = E.missedLessons(st, t)[d] || {}; for (const e of entries) if (m[e.block.id]) Object.assign(e, { lessonId: m[e.block.id], result: undefined, missed: true }); }
  const x = E.dayExtras(st, d), edit = d >= t;
  html += x.note ? `<div class="banner day-note" ${edit ? `data-act="dayExtras" data-date="${d}"` : ''}>📌 ${esc(x.note)}</div>` : '';
  let pastHtml = '';
  const ph = interactive ? E.dayPhases(entries.map(e => e.block), nowMin()) : null;
  const before = x.before ? extraCard('Before school', x.before, d, edit) : '';
  const card = e => blockCard(e, d, interactive, d < t);
  if (!ph) html += before + entries.map(card).join('');
  else { // during the day: what's on now, what's next, then the rest. What has passed goes last, in grey.
    const group = (k, title, lead = '') => { const list = entries.filter((e, i) => ph[i] === k);
      return list.length || lead ? `<section class="tg tg-${k}"><h2 class="tg-title">${title}</h2>${lead}${list.map(card).join('')}</section>` : ''; };
    const started = ph.includes('past') || ph.includes('now');
    html += (started ? '' : before) + group('now', `Now <span id="nowLeft">${nowLeft(entries)}</span>`) + group('next', 'Next') + group('later', 'Later today');
    if (started) pastHtml = group('past', 'Earlier today', before);
  }
  if (x.after) html += extraCard('After school', x.after, d, edit);
  html += pastHtml;
  if (edit) html += `<button class="btn full-w" data-act="dayExtras" data-date="${d}">📌 Note for the day, before or after school</button>`;
  if (d >= t) html += `<button class="btn full-w" data-act="addSheet" data-date="${d}">+ Add a class or change for ${d === t ? 'today' : esc(E.fmtDate(d))}</button>`;
  if (d < t && entries.some(e => e.missed)) html += `<p class="muted small" style="text-align:center">These weren’t ticked that day. If a lesson wasn’t taught, tap Not done and it comes back next class.</p>`;
  if (interactive) {
    const teach = entries.filter(e => e.lessonId);
    const marked = teach.filter(e => e.result).length;
    const left = teach.length - marked;
    if (left) html += `<button class="btn full-w" data-act="markAll">✓ Mark ${left === 1 ? 'the last lesson' : left === teach.length ? `all ${left}` : `the other ${left}`} Done</button>`;
    html += `<p class="muted small" style="text-align:center">${marked} of ${teach.length} lessons marked.
      ${marked === teach.length && teach.length ? 'All set for today ✔' : 'Tap Done or Not done at the end of the day.'}<br>
      Not done lessons simply come back next class.</p>`;
  }
  return html;
}

// ---------------- Day sheet: one page for the day ----------------
const dsRems = (d, blockId) => { const list = E.remindersFor(st, d, blockId);
  return list.length ? `<ul class="ds-rems">${list.map(r => `<li class="${r.done ? 'done' : ''}">${r.done ? '☑' : '☐'} ${esc(r.text)}</li>`).join('')}</ul>` : ''; };
function viewDaySheet(d) {
  const t = today(), pl = E.plan(st, t);
  const entries = D.dayEntries(st, d, pl);
  if (!entries.length) return `<div class="empty">No blocks on this day's timetable.</div>`;
  const key = E.dayKey(st, d);
  let html = `<div class="card daysheet"><div class="row"><h2 class="grow">${esc(E.fmtDate(d, true))}${st.cycle.on && key ? ` · Day ${key}` : ''}</h2>
    <button class="btn ghost sm noprint" onclick="print()">🖨 Print</button></div>`;
  const soon = st.anchors.filter(a => a.date >= d && a.date <= E.addDays(d, 7)).sort((x, y) => x.date.localeCompare(y.date));
  if (soon.length) html += `<div class="ds-soon">${soon.map(a => `📍 <b>${esc(E.fmtDate(a.date))}</b> ${esc(a.label)} (${esc(E.className(st, a.classId))})`).join('<br>')}</div>`;
  const prep = D.prepFor(entries);
  if (prep.length) html += `<div class="ds-title">Get ready</div><ul class="ds-prep">${prep.map(p => `<li>☐ <b>${esc(p.cls)}</b> · ${esc(p.prep)}</li>`).join('')}</ul>`;
  const dx = E.dayExtras(st, d);
  if (dx.note) html += `<div class="ds-soon">📌 <b>${esc(dx.note)}</b></div>`;
  const xRow = (h, v) => `<tr class="ds-extra"><td class="time"></td><td><span class="chip chip-extra">${h}</span><div><b>${esc(v)}</b></div></td></tr>`;
  html += `<div class="ds-title">The day</div><table class="ds-day">${dx.before ? xRow('Before school', dx.before) : ''}${entries.map(e => {
    if (e.dutyOff) return `<tr><td class="time">${esc(e.time)}</td><td>${esc(e.name)} <span class="small">${dutyOffLine(e)}</span></td></tr>`;
    if (e.duty) return `<tr class="ds-duty"><td class="time">${esc(e.time)}</td><td>${dutyChip} <span class="small muted">${esc(e.name)}</span><div><b>${esc(e.duty)}</b></div>${e.notes.length ? `<div class="small">${esc(e.notes.join(' · '))}</div>` : ''}</td></tr>`;
    if (titled(e.kind)) return `<tr class="ds-${e.kind}"><td class="time">${esc(e.time)}</td><td>${kindChip(e.kind)}${e.changed ? ' <span class="small muted">changed</span>' : ''}${kindTitle(e.kind, e.name) ? `<div><b>${esc(e.name)}</b></div>` : ''}${e.notes.length ? `<div class="small">${esc(e.notes.join(' · '))}</div>` : ''}</td></tr>`;
    if (e.kind !== 'class') return `<tr class="ds-${e.kind}"><td class="time">${esc(e.time)}</td><td><b>${esc(e.name)}</b>${e.notes.length ? `<div class="small">${esc(e.notes.join(' · '))}</div>` : ''}</td></tr>`;
    const l = e.lesson;
    return `<tr><td class="time">${esc(e.time)}</td><td>${chip(e.classId)}${e.changed ? ' <span class="small muted">changed</span>' : ''}${e.result === 'done' ? ' ✅' : e.result === 'notdone' ? ' ↻' : ''}
      <div><b>${esc(l ? l.title : e.empty)}</b>${e.typed ? ' <span class="small muted">(typed for this day)</span>' : ''}</div>
      ${l?.note ? `<div class="small muted">${esc(l.note)}</div>` : ''}
      ${l?.parts.exit ? `<div class="small"><b>Exit ticket:</b> ${esc(l.parts.exit)}</div>` : ''}
      ${dsRems(d, e.blockId)}
      ${l ? linksHtml(l.links) : ''}</td></tr>`;
  }).join('')}${dx.after ? xRow('After school', dx.after) : ''}</table>`;
  const next = E.nextSchoolDays(st, d, 1)[0];
  if (next && d >= t) {
    const ne = D.dayEntries(st, next, pl).filter(e => e.kind === 'class');
    const np = D.prepFor(ne);
    html += `<div class="ds-title">Next: ${esc(E.fmtDate(next, true))}</div>
      <ul class="ds-next">${ne.map(e => `<li><span class="time">${esc(e.time)}</span> <b>${esc(e.cls)}</b> · ${esc(e.lesson ? e.lesson.title : e.empty)}${dsRems(next, e.blockId)}</li>`).join('')}</ul>
      ${np.length ? `<div class="small"><b>To prepare:</b> ${np.map(p => `${esc(p.cls)}: ${esc(p.prep)}`).join(' · ')}</div>` : ''}`;
  }
  return html + `</div><p class="small muted noprint" style="text-align:center">This sheet follows your plan, so it changes when lessons move or you mark Done and Not done.</p>`;
}

// Prep, Other and Break blocks: the name, a "changed" tag, every-week notes, then notes for this day only.
function slotCard(e, date, past) {
  const b = e.block, kind = E.kindOf(b);
  const dn = st.dayNotes[date]?.[b.id];
  const name = E.blockName(b, dn);
  const weekly = b.notes || '', daily = dn?.notes || '';
  const edit = !past && date >= today();
  const btn = !edit ? '' : b.oneOff ? `<button class="btn ghost sm" data-act="blockMenu" data-block="${b.id}" data-date="${date}" aria-label="Options">⋯</button>`
    : `<button class="btn ghost sm" data-act="slotSheet" data-block="${b.id}" data-date="${date}">${weekly || daily ? '✎ Notes' : '+ Note'}</button>`;
  if (b.dutyOff) {
    const open = edit ? `data-act="slotSheet" data-block="${b.id}" data-date="${date}"` : '';
    return `<div class="card block duty-card is-off${edit ? ' tap' : ''}" ${open}><div class="row"><span class="time">${esc(b.time)}</span>${dutyChip}<span class="small muted">${esc(name)}</span><span class="grow"></span>${edit ? `<button class="btn ghost sm" ${open} aria-label="Options">⋯</button>` : ''}</div>
    <div class="lesson-title" ${open}>${dutyOffLine(b)}</div></div>`;
  }
  if (b.duty) { // a duty here every week (yard duty at recess): shows like a period, so it isn't missed
    const open = edit ? `data-act="slotSheet" data-block="${b.id}" data-date="${date}"` : '';
    return `<div class="card block duty-card${edit ? ' tap' : ''}" ${open}>
    <div class="row"><span class="time">${esc(b.time)}</span>${dutyChip}<span class="small muted">${esc(name)}</span><span class="grow"></span>${edit ? `<button class="btn ghost sm" ${open} aria-label="Options">⋯</button>` : ''}</div>
    <div class="lesson-title" ${open}>${esc(b.duty)}${b.dutyOneDay ? ' <span class="small muted">(this day only)</span>' : ''}</div>
    ${weekly ? `<div class="note">${linkify(weekly)}</div>` : ''}${daily ? `<div class="note">${linkify(daily)}</div>` : ''}</div>`;
  }
  if (titled(kind)) {
    const title = kindTitle(kind, name), open = edit ? `data-act="${b.oneOff ? 'blockMenu' : 'slotSheet'}" data-block="${b.id}" data-date="${date}"` : '';
    return `<div class="card block ${kind}-card${edit ? ' tap' : ''}" ${open}>
    <div class="row"><span class="time">${esc(b.time)}</span>${kindChip(kind)}${b.changed ? '<span class="small muted">changed</span>' : ''}${b.oneOff ? '<span class="small muted">this day only</span>' : ''}<span class="grow"></span>${edit ? `<button class="btn ghost sm" ${open} aria-label="Options">⋯</button>` : ''}</div>
    ${title ? `<div class="lesson-title" ${open}>${esc(title)}</div>` : edit ? `<button class="btn plan-type w100" ${open}>✎ ${kind === 'prep' ? 'Add a note (a meeting, marking)' : 'What is it? Name it (like Class Celebration)'}</button>` : ''}
    ${weekly ? `<div class="note">${linkify(weekly)}</div>` : ''}
    ${daily ? `<div class="note">${weekly ? '<b>This day:</b> ' : ''}${linkify(daily)}</div>` : ''}
  </div>`;
  }
  if (kind === 'break' && !weekly && !daily && !b.changed) return `<div class="break"><span class="time">${esc(b.time)}</span><span class="grow">${esc(name)}</span>${btn}</div>`;
  return `<div class="slot kind-${kind}">
    <div class="row"><span class="time">${esc(b.time)}</span><span class="slot-name">${esc(name)}</span>${b.changed ? '<span class="small muted">changed</span>' : ''}${b.oneOff ? '<span class="small muted">this day only</span>' : ''}<span class="grow"></span>${btn}</div>
    ${weekly ? `<div class="note">${linkify(weekly)}</div>` : ''}
    ${daily ? `<div class="note">${weekly ? '<b>This day:</b> ' : ''}${linkify(daily)}</div>` : ''}
  </div>`;
}

// Private reminders on a class for one day: tick them off, delete them, add more. Never in supply plans.
// open: show the add box. edit: allow add and delete (not on past days).
function remindersHtml(date, blockId, { edit = true, open = false } = {}) {
  const list = E.remindersFor(st, date, blockId);
  const k = `${date}|${blockId}`, where = `data-date="${date}" data-block="${blockId}"`;
  if (!list.length && !edit) return '';
  return `<div class="rems" data-rems="${k}">${list.map(r => `<div class="rem ${r.done ? 'done' : ''}">
      <button class="rem-tick" data-act="remTick" ${where} data-id="${r.id}" aria-label="${r.done ? 'Mark not done' : 'Tick off'}">${r.done ? '☑' : '☐'}</button>
      <span class="grow rem-text">${esc(r.text)}</span>
      ${edit ? `<button class="btn ghost sm rem-x" data-act="remDel" ${where} data-id="${r.id}" aria-label="Delete reminder">✕</button>` : ''}</div>`).join('')}
    ${!edit ? '' : open ? `<form class="rem-add" data-form="remAdd" ${where}><input class="input" name="t" maxlength="200" autocomplete="off" enterkeyhint="done" placeholder="Remember to…"><button class="btn sm primary">Add</button></form>`
      : `<button class="btn ghost sm rem-open" data-act="remOpen" ${where}>📝 ${list.length ? 'Add another reminder' : 'Add a reminder'}</button>`}</div>`;
}
// Redraw a reminders box in the open sheet (the main view redraws itself on save).
function refreshRems(date, blockId, focus) {
  const k = `${date}|${blockId}`;
  const box = $('#sheetBody')?.querySelector(`[data-rems="${k}"]`);
  if (box && sheet().open) box.outerHTML = remindersHtml(date, blockId, { open: true });
  if (!focus) return;
  const scope = sheet().open && box ? $('#sheetBody') : $('#main');
  scope.querySelector(`[data-rems="${k}"] input`)?.focus();
}

function blockCard(e, date, interactive, past) {
  const b = e.block;
  if (!e.classId) return slotCard(e, date, past);
  const l = st.lessons[e.lessonId];
  const stateCls = e.result === 'done' ? 'is-done' : e.result === 'notdone' ? 'is-notdone' : '';
  const key = `${date}:${b.id}`;
  const tap = !past ? ` tap" data-act="blockMenu" data-block="${b.id}" data-date="${date}" data-lesson="${e.lessonId || ''}` : '';
  return `<div class="card block ${stateCls}${tap}">
    <div class="row"><span class="time">${esc(b.time)}</span>${chip(e.classId)}${b.changed ? '<span class="small muted">changed</span>' : ''}${b.oneOff ? `<span class="small muted">${b.joined ? 'joined, this day only' : 'this day only'}</span>` : ''}<span class="grow"></span>
      ${!past ? `<button class="btn ghost sm" data-act="blockMenu" data-block="${b.id}" data-date="${date}" data-lesson="${e.lessonId || ''}" aria-label="Options">⋯</button>` : ''}</div>
    ${e.typed ? `<div class="lesson-title" data-act="blockMenu" data-block="${b.id}" data-date="${date}" data-lesson="">${esc(e.typed)}</div><div class="small muted">Typed for this day${!past ? ' · tap to change' : ''}</div>${(m => m ? `<div class="note more-note">${linkify(m)}</div>` : '')(E.moreFor(st, date, b.id, ''))}`
      : l ? lessonBody(l, key, { more: E.moreFor(st, date, b.id, l.id) }) : !past && date >= today() ? `<button class="btn plan-type w100" data-act="blockMenu" data-block="${b.id}" data-date="${date}" data-lesson="">✎ ${e.waitingFor ? 'Free period. Type a plan for it' : 'Type a plan for this period'}</button>${e.waitingFor ? `<div class="small muted" style="margin-top:4px">📅 ${esc(waitText(e.waitingFor))}.</div>`
        : `<div class="small muted" style="margin-top:4px">${E.getClass(st, e.classId)?.order.length ? 'No lessons left in this plan.' : 'No lessons added yet.'} <a href="#" data-act="${st.sheet.url ? 'sheetSync' : 'import'}" data-cls="${e.classId}">${st.sheet.url ? 'Check my Sheet' : 'Import a unit'}</a></div>`}` : e.waitingFor ? `<div class="lesson-title muted">No lesson planned</div><div class="small muted">📅 ${esc(waitText(e.waitingFor))}.</div>` : `<div class="lesson-title muted">${past ? 'Not recorded' : E.getClass(st, e.classId)?.order.length ? 'No lessons left in this plan.' : 'No lessons added yet.'}</div>
      ${!past ? `<button class="btn sm" data-act="${st.sheet.url ? 'sheetSync' : 'import'}" data-cls="${e.classId}">${st.sheet.url ? '↻ Check my Sheet' : 'Import a unit'}</button>` : ''}`}
    ${remindersHtml(date, b.id, { edit: !past, open: ui.remOpen === `${date}|${b.id}` })}
    ${past && l && !e.missed ? `<div class="small" style="margin-top:6px">${e.result === 'done' ? '✅ Done' : e.result === 'notdone' ? '↻ Not done (repeated next class)' : ''}</div>` : ''}
    ${(interactive || e.missed) && l ? `<div class="seg">
      <button class="btn done ${e.result === 'done' ? 'on' : ''}" data-act="mark" data-block="${b.id}" data-lesson="${l.id}" data-r="done">✓ Done</button>
      <button class="btn notdone ${e.result === 'notdone' ? 'on' : ''}" data-act="mark" data-block="${b.id}" data-lesson="${l.id}" data-r="notdone">↻ Not done</button></div>` : ''}
  </div>`;
}

// ---------------- Ahead ----------------
// The days the Week tab shows: 5 school days from ui.weekFrom (today unless moved with the arrows).
// Or, in Mon–Fri mode, Monday to Friday of the week (next week on a weekend), school or not.
// Every time the app opens: Mon–Fri on a laptop (wide screen, one column a day), the next 5 school days from
// today on a phone. The chips switch it for this visit.
ui.weekMode = matchMedia('(min-width: 900px)').matches ? 'monfri' : 'next5';
function monday(d) { const wd = E.weekday(d); return E.addDays(d, wd === 0 ? 1 : wd === 6 ? 2 : 1 - wd); }
function weekDays() {
  const from = ui.weekFrom || today();
  if (ui.weekMode === 'monfri') { const m = monday(from); return [0, 1, 2, 3, 4].map(i => E.addDays(m, i)); }
  return E.nextSchoolDays(st, from, 5, true);
}
// ---------------- Week sheet: Monday to Friday on one landscape page, to print ----------------
// What Week shows, minus private reminders and the tap-only extras: classes and their lessons, Prep and Other,
// duties, day notes, before and after school, and unit dates (📍).
function viewWeekSheet(days) {
  const t = today(), pl = E.plan(st, t);
  const start = time => { const s = E.timeRange(time)[0]; return s === 9999 ? esc(time) : E.clock(s); };
  const col = d => {
    const key = E.dayKey(st, d);
    const head = `<div class="ws-head"><b>${esc(E.fmtDate(d))}</b>${st.cycle.on && key ? ` <span>Day ${key}</span>` : ''}</div>`;
    const off = E.noSchoolLabel(st, d) || (!E.blocksFor(st, d).length ? 'No timetable' : '');
    if (off) return `<section class="ws-day">${head}<div class="ws-off">${esc(off)}</div></section>`;
    const x = E.dayExtras(st, d);
    const pins = st.anchors.filter(a => a.date === d).map(a => `<div class="ws-pin">📍 ${esc(a.label)} (${esc(E.className(st, a.classId))})</div>`).join('');
    const rows = D.dayEntries(st, d, pl).map(e => {
      const tm = `<span class="ws-time">${start(e.time)}</span>`;
      if (e.kind === 'class') {
        const what = e.typed ? `<b>${esc(e.typed)}</b>` : e.lesson ? esc(e.lesson.title) : `<span class="muted">${esc(e.empty)}</span>`;
        return `<div class="ws-row" style="--c:${ink(e.color)}">${tm}<div><div class="ws-cls">${esc(e.cls)}</div>${what}</div></div>`;
      }
      if (e.duty) return `<div class="ws-row ws-duty">${tm}<div><div class="ws-cls">Duty · ${esc(e.name)}</div><b>${esc(e.duty)}</b></div></div>`;
      if (e.dutyOff) return `<div class="ws-row ws-break">${tm}<div>${esc(e.name)} · <s>${esc(e.dutyOff)}</s> off${e.dutyNote ? `: ${esc(e.dutyNote)}` : ''}</div></div>`;
      if (titled(e.kind)) { const title = kindTitle(e.kind, e.name);
        return `<div class="ws-row ws-${e.kind}">${tm}<div><div class="ws-cls">${E.KINDS[e.kind]}</div>${title ? `<b>${esc(title)}</b>` : ''}</div></div>`; }
      return `<div class="ws-row ws-break">${tm}<div>${esc(e.name)}</div></div>`;
    }).join('');
    const extra = (lab, v) => v ? `<div class="ws-row ws-extra"><span class="ws-time"></span><div><div class="ws-cls">${lab}</div>${esc(v)}</div></div>` : '';
    return `<section class="ws-day">${head}${x.note ? `<div class="ws-note">📌 ${esc(x.note)}</div>` : ''}${pins}${extra('Before school', x.before)}${rows}${extra('After school', x.after)}</section>`;
  };
  return `<div class="ws-wrap"><div class="weeksheet-page paper"><div class="ws-title"><b>Week of ${esc(E.fmtDate(days[0]))} to ${esc(E.fmtDate(days[days.length - 1]))}</b><span class="small muted">Printed ${esc(E.fmtDate(t))}</span></div>
    <div class="weeksheet" style="grid-template-columns:repeat(${days.length},minmax(0,1fr))">${days.map(col).join('')}</div></div></div>`;
}

function viewAhead() {
  const t = today();
  const pl = E.plan(st, t);
  // The print sheet is always the Monday to Friday week, even from Next 5 days.
  const days = ui.weekSheet ? [0, 1, 2, 3, 4].map(i => E.addDays(monday(ui.weekFrom || t), i)) : weekDays();
  if (!days.length) return `<div class="empty">Set up your timetable first.</div>`;
  const span = `${E.fmtDate(days[0])} – ${E.fmtDate(days[days.length - 1])}`;
  const behind = E.behindAnchors(st, t, pl), late = new Set(behind.map(x => x.a.classId));
  let html = `${ui.weekSheet ? '' : (ui.ahead === 'grid' ? '' : backupBanner()) + missedBanner() + behindBanner(behind) + sheetStatus()}<div class="weeknav"><button class="btn sm" data-act="weekStep" data-n="-1" aria-label="Earlier days">‹</button>
    <b class="grow" style="text-align:center">${esc(span)}</b>
    ${ui.weekFrom && ui.weekFrom !== t ? '<button class="btn sm" data-act="weekStep" data-n="0">This week</button>' : ''}
    <button class="btn sm" data-act="weekStep" data-n="1" aria-label="Later days">›</button></div>`;
  if (ui.weekSheet) return html + `<div class="row noprint" style="margin-bottom:8px"><button class="btn sm" data-act="weekSheet">‹ Back to Week</button><span class="grow"></span><button class="btn primary sm" onclick="print()">🖨 Print</button></div>
    <p class="small muted noprint" style="margin:0 4px 8px">Prints Monday to Friday on one sideways page. Your private 📝 reminders stay off it.</p>${viewWeekSheet(days)}`;
  html += `<div class="chips"><button class="${ui.weekMode === 'next5' ? 'on' : ''}" data-act="weekMode" data-m="next5">Next 5 days</button>
    <button class="${ui.weekMode === 'monfri' ? 'on' : ''}" data-act="weekMode" data-m="monfri">Mon–Fri</button>
    <span class="chip-gap"></span>
    <button class="${ui.ahead === 'day' ? 'on' : ''}" data-act="aheadMode" data-m="day">By day</button>
    <button class="${ui.ahead === 'grid' ? 'on' : ''}" data-act="aheadMode" data-m="grid">Grid</button>
    <button class="${ui.ahead === 'class' ? 'on' : ''}" data-act="aheadMode" data-m="class">By subject</button>
    <span class="chip-gap"></span><button data-act="weekSheet">🖨 Print week</button></div>`;
  if (ui.ahead === 'grid') return html + viewGrid(days, pl, late);
  if (ui.ahead === 'day') {
    html += `<p class="small muted" style="margin:0 4px 8px">Hold <b>⠿</b> and drag a lesson to another day, or onto another class the same day to swap their times. Tap a lesson, then <b>📅 Reschedule</b>, to push, move, swap or cancel it. Tap <b>+ Add</b> for a class that's only on one day. Changed your mind? Tap <b>Undo</b> or press Ctrl+Z.</p><div class="week">`;
    for (const d of days) {
      const off = E.noSchoolLabel(st, d) || (!E.blocksFor(st, d).length ? 'No timetable' : '');
      if (off) { html += `<section class="wday is-off" data-day="${d}"><div class="whead"><b class="grow">${esc(E.fmtDate(d))}</b></div><div class="wnote off">🌤️ ${esc(off)}</div></section>`; continue; }
      const entries = d < t ? E.pastDay(st, d) : (pl.days[d] || []);
      html += `<section class="wday ${d === t ? 'is-today' : ''}" data-day="${d}">
        <div class="whead"><b class="grow" data-act="openDay" data-date="${d}">${d === t ? 'Today · ' : ''}${esc(E.fmtDate(d))}${st.cycle.on && E.dayKey(st, d) ? ` <span class="muted small">Day ${E.dayKey(st, d)}</span>` : ''}</b>
          ${d >= t ? `<button class="btn ghost sm" data-act="dayExtras" data-date="${d}" aria-label="Note for the day, before or after school">📌</button><button class="btn ghost sm" data-act="addSheet" data-date="${d}">+ Add</button>` : ''}</div>
        ${(() => { const x = E.dayExtras(st, d); return (x.note ? `<div class="wnote" ${d >= t ? `data-act="dayExtras" data-date="${d}"` : ''}>📌 ${esc(x.note)}</div>` : '') + (x.before ? extraRow('Before school', x.before, d, d < t) : ''); })()}
        ${entries.map(e => weekRow(e, d, t, late)).join('')}
        ${(() => { const x = E.dayExtras(st, d); return x.after ? extraRow('After school', x.after, d, d < t) : ''; })()}</section>`;
    }
    return html + '</div>';
  }
  for (const c of st.classes) {
    const rows = days.flatMap(d => (pl.days[d] || []).filter(e => e.classId === c.id).map(e => ({ d, e })));
    if (!rows.length) continue;
    html += `<div class="card"><div class="row">${chip(c.id)}<span class="grow"></span>
      <button class="btn ghost sm" data-act="plansFor" data-cls="${c.id}">Plan ›</button></div>
      <table class="mini">${rows.map(({ d, e }) => {
        const l = st.lessons[e.lessonId];
        return `<tr><td class="when" style="width:84px">${esc(E.fmtDate(d))}</td><td>${l ? `<b>${esc(l.title)}</b>${l.note ? `<div class="small muted">${esc(l.note)}</div>` : ''}${linksHtml(l.links)}` : (e.waitingFor ? `<span class="muted">📅 ${esc(waitText(e.waitingFor))}</span>` : '<span class="muted">No lessons left</span>')}</td></tr>`;
      }).join('')}</table></div>`;
  }
  return html;
}

// The whole week on one screen: a column a day, one small box a period. Tap a box to open the period.
const SHORT = { language: 'Lang', science: 'Sci', 'phys ed': 'PE', 'drama/dance': 'Dra' };
// The section only shows where there are two (Science 8A and 8B), so names fit a phone.
const shortClass = c => (SHORT[c.subject.toLowerCase()] || c.subject.split(/[ /]/)[0].slice(0, 6)) + (st.classes.some(o => o.id !== c.id && o.subject === c.subject) ? ` ${c.section}` : '');
function viewGrid(days, pl, late) {
  const t = today();
  const col = d => {
    const key = st.cycle.on && E.dayKey(st, d), off = E.noSchoolLabel(st, d) || (!E.blocksFor(st, d).length ? 'No timetable' : '');
    const [wd, ...md] = E.fmtDate(d).split(', ');
    const head = `<button class="wg-head" data-act="openDay" data-date="${d}" aria-label="${esc(E.fmtDate(d, true))}"><b>${esc(wd)}${key ? ` · D${key}` : ''}</b><span>${esc(md.join(' '))}</span></button>`;
    if (off) return `<section class="wg-day">${head}<div class="wg-off">${esc(off)}</div></section>`;
    const x = E.dayExtras(st, d), past = d < t;
    const cells = (past ? E.pastDay(st, d) : pl.days[d] || []).map(e => {
      const b = e.block, c = E.getClass(st, e.classId), l = st.lessons[e.lessonId], k = E.kindOf(b), s = E.timeRange(b.time)[0], time = s === 9999 ? b.time : E.clock(s);
      const name = c ? shortClass(c) : b.duty ? 'Duty' : E.KINDS[k], blockName = E.blockName(b, st.dayNotes[d]?.[b.id]);
      const text = c ? e.typed || l?.title || '' : b.duty || (titled(k) ? kindTitle(k, blockName) : '');
      const flag = c && !past && late.has(c.id);
      const label = `${time}, ${c ? `${c.subject} ${c.section}` : b.duty ? 'Duty' : blockName}${text ? `, ${text}` : ''}${e.result === 'done' ? ', done' : ''}${flag ? ', behind' : ''}`;
      const cls = `wg-cell ${c ? '' : `wg-${b.duty ? 'duty' : k}`} ${e.result === 'done' ? 'is-done' : ''}`;
      const body = `<span class="wg-top"><span class="wg-time">${esc(time)}</span> <b>${esc(c || titled(k) || b.duty ? name : blockName)}</b></span>${text || flag ? `<span class="wg-text">${flag ? '<span class="late-tag">⚠</span> ' : ''}${esc(text)}</span>` : ''}`;
      const style = c ? `style="--c:${ink(c.color)}"` : '';
      return past ? `<div class="${cls}" ${style}>${body}</div>`
        : `<button class="${cls}" ${style} data-act="${c || b.oneOff ? 'blockMenu' : 'slotSheet'}" data-block="${b.id}" data-date="${d}" data-lesson="${e.lessonId || ''}" aria-label="${esc(label)}">${body}</button>`;
    }).join('');
    const pins = st.anchors.filter(a => a.date === d).map(a => `<div class="wg-note">📍 ${esc(a.label)}</div>`).join('');
    return `<section class="wg-day ${d === t ? 'is-today' : ''}">${head}${x.note ? `<div class="wg-note">📌 ${esc(x.note)}</div>` : ''}${pins}${cells}</section>`;
  };
  return `<div class="wgrid" style="grid-template-columns:repeat(${days.length},minmax(0,1fr))">${days.map(col).join('')}</div>
    <p class="small muted">Tap a period to open it, or a day’s name for that day.</p>`;
}

// One compact row in the Week tab. Class rows can be dragged (by ⠿) or tapped for the move menu.
function weekRow(e, d, t, late) {
  const b = e.block, past = d < t;
  const s = E.timeRange(b.time)[0];
  const time = s === 9999 ? esc(b.time) : E.clock(s);
  const where = `data-block="${b.id}" data-date="${d}"`;
  const tags = `${b.oneOff ? (b.joined ? ` · joined, until ${E.clock(E.timeRange(b.time)[1])}` : ' · this day only') : ''}${b.changed ? ' · changed' : ''}`;
  if (!e.classId) {
    const name = E.blockName(b, st.dayNotes[d]?.[b.id]);
    // Notes for every week, then for this day only. Links in them open the link.
    const wk = b.notes || '', dy = st.dayNotes[d]?.[b.id]?.notes || '';
    const slotNotes = (wk ? `<div class="wnotes">${linkify(wk)}</div>` : '') + (dy ? `<div class="wnotes">${wk ? '<b>This day:</b> ' : ''}${linkify(dy)}</div>` : '');
    const act = past && b.oneOff ? '' : `data-act="${b.oneOff ? 'blockMenu' : 'slotSheet'}" ${where}`;
    const k = E.kindOf(b);
    if (b.dutyOff) return `<div class="wrow cls duty-row is-off" style="--c:var(--dutyc)" ${act}><span class="wtime">${time}</span>
    <div class="grow"><div class="wcls">Duty <span class="muted">· ${esc(name)}</span></div><div class="wtitle">${dutyOffLine(b)}</div></div></div>`;
    if (b.duty) return `<div class="wrow cls duty-row" style="--c:var(--dutyc)" ${act}><span class="wtime">${time}</span>
    <div class="grow"><div class="wcls">Duty <span class="muted">· ${esc(name)}${b.dutyOneDay ? ' · this day only' : ''}${tags}</span></div><div class="wtitle"><b>${esc(b.duty)}</b></div>${slotNotes}</div></div>`;
    if (titled(k)) {
      const title = kindTitle(k, name);
      return `<div class="wrow cls ${k}-row" style="--c:var(--${k}c)" ${act}><span class="wtime">${time}</span>
    <div class="grow"><div class="wcls">${E.KINDS[k]}<span class="muted">${tags}</span></div><div class="wtitle">${title ? `<b>${esc(title)}</b>` : slotNotes && k === 'prep' ? '' : `<span class="muted">${past ? '' : k === 'prep' ? 'Tap to add a note' : 'Tap to name it'}</span>`}</div>${slotNotes}</div></div>`;
    }
    return `<div class="wrow slot kind-${E.kindOf(b)}" ${act}><span class="wtime">${time}</span><span class="grow">${esc(name)}<span class="small">${tags}</span>${slotNotes}</span></div>`;
  }
  const c = E.getClass(st, e.classId); const l = st.lessons[e.lessonId];
  const w = !l && e.waitingFor && st.lessons[e.waitingFor];
  const title = e.typed ? `<b>${esc(e.typed)}</b>` : l ? esc(l.title) : w ? `<span class="muted">Free. Next lesson starts ${esc(E.fmtDate(w.startOn))}: ${esc(w.title)}</span>` : '<span class="muted">No lesson planned</span>';
  const state = e.result === 'done' ? 'is-done' : e.result === 'notdone' ? 'is-notdone' : '';
  const rems = E.remindersFor(st, d, b.id);
  const remLine = rems.length ? `<div class="wrem">${rems.map(r => `<span class="${r.done ? 'done' : ''}">📝 ${esc(r.text)}</span>`).join('')}</div>` : '';
  // The lesson's Note (from the Sheet), your Notes, then its links. A tap opens the period's sheet like the
  // lesson does; a link in them opens the link.
  const notes = E.moreFor(st, d, b.id, e.lessonId);
  const noteLine = (l && !e.typed && l.note ? `<div class="wnotes wnote-s">${linkify(l.note)}</div>` : '')
    + (notes ? `<div class="wnotes">${linkify(notes)}</div>` : '')
    + (l && !e.typed && l.links?.length ? `<div class="wnotes wlinks">${l.links.map(k => `<a href="${esc(k.url)}" target="_blank" rel="noopener">📎 ${esc(k.label || E.linkLabel(k.url))}</a>`).join(' ')}</div>` : '');
  return `<div class="wrow cls ${state}" style="--c:${ink(c?.color)}" ${past ? '' : `data-act="blockMenu" ${where} data-lesson="${e.lessonId || ''}"`}>
    <span class="wtime">${time}</span>
    <div class="grow"><div class="wcls">${esc(c ? `${c.subject} ${c.section}` : '')}${!past && late?.has(e.classId) ? ' <span class="late-tag">⚠ behind</span>' : ''}<span class="muted">${tags}</span></div><div class="wtitle">${title}</div>${noteLine}${remLine}</div>
    ${past || e.typed ? '' : `<span class="grip" data-act="grip" ${where} data-lesson="${e.lessonId || ''}" aria-label="Drag to another day">⠿</span>`}</div>`;
}

// ---------------- Plans ----------------
function viewPlans() {
  const t = today();
  const c = E.getClass(st, ui.cls) || st.classes[0];
  ui.cls = c.id;
  const pl = E.plan(st, t);
  let html = `<div class="chips">${st.classes.map(x => `<button class="${x.id === c.id ? 'on' : ''}" data-act="pickCls" data-cls="${x.id}">${esc(x.subject)} ${esc(x.section)}</button>`).join('')}</div>`;
  for (const a of st.anchors.filter(a => a.classId === c.id).sort((x, y) => x.date.localeCompare(y.date))) {
    const s = E.anchorStatus(st, a, t, pl);
    html += `<div data-act="editAnchor" data-id="${a.id}" style="cursor:pointer">${s.past ? `<div class="banner info"><b>${esc(E.fmtDate(a.date))} · ${esc(a.label)}</b> (past) · tap to edit or delete</div>` : anchorBanner(a, s)}</div>`;
  }
  html += sheetStatus() + `<div class="row wrap" style="margin-bottom:10px">
    <button class="btn primary" data-act="import" data-cls="${c.id}">⬇ Import unit</button>
    <button class="btn" data-act="newLesson" data-cls="${c.id}">+ Lesson</button>
    <button class="btn" data-act="newAnchor" data-cls="${c.id}">📍 Date anchor</button>
    </div>`;
  if (!c.order.length) return html + `<div class="empty">No lessons yet for ${esc(c.subject)} ${esc(c.section)}.<br>Tap <b>Import unit</b> and paste your lesson list.</div>`;
  const doneCount = c.order.filter(id => st.lessons[id]?.done).length;
  if (doneCount) html += `<button class="btn ghost sm" data-act="showDone">${ui.showDone ? 'Hide' : 'Show'} ${doneCount} done lesson${doneCount === 1 ? '' : 's'}</button>`;
  html += '<div class="list">';
  E.segments(st, c.id).forEach((seg, si) => {
    const visible = seg.ids.filter(id => ui.showDone || !st.lessons[id].done);
    if (!visible.length) return;
    const u = st.units[seg.unitId];
    html += `<div class="item unit-head" data-act="unitMenu" data-seg="${si}"><span class="grow">${esc(niceName(u?.title) || 'Lessons')}</span><span class="when">${seg.ids.length} lessons ⋯</span></div>`;
    for (const id of visible) {
      const l = st.lessons[id]; const n = c.order.indexOf(id) + 1;
      const when = l.cancelled ? '✕ cancelled' : l.done ? (l.done > EARLIER ? '✓ ' + E.fmtDate(l.done) : '✓') : (pl.when[id] ? E.fmtDate(pl.when[id]) : '');
      html += `<div class="item ${l.done ? 'done' : ''}" data-act="editLesson" data-id="${id}">
        <span class="num">${n}</span>
        <div class="grow"><div><b>${esc(l.title)}</b>${l.extra ? '<span class="extra-tag">extra</span>' : ''}${holdTag(l)}${l.links?.length ? ` <span class="small muted">📎${l.links.length}</span>` : ''}</div>
        ${l.note ? `<div class="small muted">${esc(l.note)}</div>` : ''}</div>
        <span class="when">${esc(when)}</span></div>`;
    }
  });
  html += '</div><p class="small muted">Dates are projections from your timetable. Tap a lesson to edit, move, swap, add links or start it on a date. Tap a unit name to start the whole unit on a date.</p>';
  return html;
}

// ---------------- Setup ----------------
function viewSetup() {
  const wd = ui.setupDay;
  const blocks = st.timetable[wd] || (st.timetable[wd] = []);
  const nDays = st.cycle.on ? Number(st.cycle.length) || 5 : 5;
  const todayKey = E.dayKey(st, today());
  const kindLabels = { prep: 'Prep', other: 'Other (assembly, activity…)', break: 'Break (recess, lunch)' };
  const classOpts = b => {
    const k = E.kindOf(b);
    return Object.entries(kindLabels).map(([v, t]) => `<option value="@${v}" ${k === v ? 'selected' : ''}>${t}</option>`).join('') +
      `<optgroup label="Classes">${st.classes.map(c => `<option value="${c.id}" ${c.id === b.classId ? 'selected' : ''}>${esc(c.subject)} ${esc(c.section)}</option>`).join('')}</optgroup>`;
  };
  const namePh = { prep: 'Prep', other: 'Lit Support, Assembly…', break: 'Recess, Lunch' };
  let html = `<div class="section-title">Timetable</div>
    <div class="card"><label class="check"><input type="checkbox" data-chg="cycleOn" ${st.cycle.on ? 'checked' : ''}> My school uses a Day 1–${nDays} cycle (not Mon–Fri)</label>
      ${st.cycle.on ? `<div class="row wrap"><span>Today (${esc(E.fmtDate(today()))}) is</span>
        <select class="input" style="width:auto" data-chg="cycleToday" aria-label="Today’s day number"><option value="">no school</option>${Array.from({ length: nDays }, (_, i) => i + 1).map(n => `<option value="${n}" ${n === todayKey ? 'selected' : ''}>Day ${n}</option>`).join('')}</select></div>
        <p class="small muted">The cycle moves one day per school day and skips weekends and the no-school days below.</p>` : ''}</div>
    <div class="chips">${Array.from({ length: nDays }, (_, i) => i + 1).map(d => `<button class="${d === wd ? 'on' : ''}" data-act="setupDay" data-d="${d}">${esc(E.dayName(st, d))}</button>`).join('')}</div>
    <div class="card">${blocks.length ? '<p class="small muted" style="margin-top:0">Each block is a class, Prep, Other (assemblies, activities) or a Break. Prep and Other can hold notes.</p>' : '<p class="muted">No blocks yet. Add each period in order, including recess and lunch if you like.</p>'}
    ${blocks.map((b, i) => `<div class="row" style="margin-bottom:8px">
      <input class="input" style="width:112px" value="${esc(b.time)}" placeholder="8:50" aria-label="Time" data-chg="blockTime" data-i="${i}">
      <div class="grow">
        <select class="input" aria-label="Class or kind" data-chg="blockCls" data-i="${i}">${classOpts(b)}</select>
        ${b.classId ? '' : `<input class="input" value="${esc(b.label)}" placeholder="Name (optional): ${namePh[E.kindOf(b)]}" data-chg="blockLabel" data-i="${i}" aria-label="Name">
        <textarea class="input" rows="1" placeholder="Notes for every ${esc(E.dayName(st, wd))} (optional)" data-chg="blockNotes" data-i="${i}" aria-label="Notes">${esc(b.notes || '')}</textarea>
        <input class="input" value="${esc(b.duty || '')}" placeholder="Duty every ${esc(E.dayName(st, wd))} (optional): Yard duty" data-chg="blockDuty" data-i="${i}" aria-label="Duty">`}
      </div>
      <button class="btn sm" data-act="blockUp" data-i="${i}" aria-label="Move up">↑</button>
      <button class="btn sm danger" data-act="blockDel" data-i="${i}" aria-label="Remove">✕</button></div>`).join('')}
    <div class="row wrap"><button class="btn" data-act="blockAdd">+ Add block</button>
    <button class="btn" data-act="ttImport">Import timetable</button>
    ${blocks.length ? `<button class="btn" data-act="copyDay">Copy ${esc(E.dayName(st, wd))} to…</button>` : ''}</div></div>

    <div class="section-title">Live lesson plans from Google Sheets</div>
    <div class="card">${sheetCard()}</div>

    <div class="section-title">No-school days</div>
    <div class="card">${st.noSchool.length ? `<table class="mini">${[...st.noSchool].sort((a, b) => a.date.localeCompare(b.date)).map(n => `<tr><td>${esc(E.fmtDate(n.date))}${n.to ? ' – ' + esc(E.fmtDate(n.to)) : ''}</td><td>${esc(n.label)}</td><td style="text-align:right"><button class="btn ghost sm danger" data-act="delNoSchool" data-date="${n.date}">Remove</button></td></tr>`).join('')}</table>` : '<p class="muted">PA days, holidays and breaks. Lessons skip these days.</p>'}
      <div class="row wrap" style="margin-top:8px"><input type="date" class="input" style="width:auto" id="nsFrom" aria-label="First day off"><span class="small muted">to</span><input type="date" class="input" style="width:auto" id="nsTo" aria-label="Last day off">
      <input class="input grow" id="nsLabel" aria-label="Name" placeholder="PA Day, Winter Break…"><button class="btn" data-act="addNoSchool">Add</button></div></div>

    <div class="section-title">Supply teacher plans</div>
    <div class="card"><p class="small muted">Read-only. Shows each block with times, steps, materials, files and your notes. Never put student names or personal info here.</p>
      <button class="btn primary" data-act="supplySheet" data-date="${today()}">🧑‍🏫 Make a supply plan for a day</button>
      <p class="small muted">Or tap 🧑‍🏫 Supply plan on any day in Today. Below: a rolling link from today on.</p>
      <label class="field">General notes for a supply teacher (routines, duties, where things are)
        <textarea data-chg="supplyNotes" placeholder="Attendance on the board account. Science bins are in the back cupboard…">${esc(st.supply.notes)}</textarea></label>
      <label class="field">School days to include<select data-chg="supplyDays">${[1, 2, 3, 5].map(n => `<option ${n == st.supply.days ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <div class="row wrap"><button class="btn primary" data-act="supplyLink">Copy supply link</button>
      <button class="btn" data-act="supplyPreview">Preview</button></div>
      ${S.currentUser() ? `<label class="check" style="margin-top:10px"><input type="checkbox" data-chg="supplyLive" ${st.supply.live ? 'checked' : ''}> Keep one link that updates itself (needs sync)</label>
        ${st.supply.live && st.supply.shareId ? `<p class="small">Live link: <a href="${esc(liveUrl())}" target="_blank">${esc(liveUrl())}</a></p>` : ''}` :
        '<p class="small muted">Without sync, each link is a snapshot of today and the next days. Make a new one when plans change.</p>'}
    </div>

    <div class="section-title">Sync between phone and laptop</div>
    <div class="card">${syncCard()}</div>

    <div class="section-title">On your phone</div>
    <div class="card">${appCard()}</div>

    <div class="section-title">Classes</div>
    <div class="card">${st.classes.map(c => `<div class="row" style="margin-bottom:6px">
      <input type="color" value="${esc(c.color)}" data-chg="clsColor" data-cls="${c.id}" aria-label="Colour for ${esc(c.subject)} ${esc(c.section)}" style="width:40px;height:36px;border:0;background:none">
      <input class="input grow" value="${esc(c.subject)}" aria-label="Subject" data-chg="clsSubject" data-cls="${c.id}">
      <input class="input" style="width:70px" value="${esc(c.section)}" aria-label="Section" data-chg="clsSection" data-cls="${c.id}"></div>`).join('')}
      <button class="btn sm" data-act="addClass">+ Add class</button></div>

    <div class="section-title">Backup</div>
    <div class="card"><p class="small muted" style="margin-top:0">${backupInfo().at ? `Last backup on this device: ${esc(stamp(backupInfo().at)).replace(/\.$/, '')}.` : 'No backup downloaded on this device yet.'}</p><div class="row wrap"><button class="btn" data-act="exportJson">Download backup</button>
      <label class="btn">Restore backup<input type="file" accept=".json,application/json" hidden data-chg="importJson"></label>
      <button class="btn danger" data-act="reset">Start over</button></div></div>
`;
  return html;
}
const isApp = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
// The app's version: the ?v= number every file is loaded with (bumped with each update).
const APP_VERSION = new URL(import.meta.url).searchParams.get('v') || '?';
const versionLine = () => `<div class="row" style="margin-top:10px"><span class="small muted grow">App version ${esc(APP_VERSION)}</span><button class="btn sm" data-act="checkUpdate">Check for update</button></div>`;
function appCard() { return appCardText() + versionLine(); }
function appCardText() {
  if (isApp()) return `<p style="margin:0">✓ You’re using the app from your home screen. This week, today and your unit plans open even with weak or no Wi-Fi; changes sync when you’re back online.</p>`;
  return `<p style="margin-top:0">Put Day Plans on your home screen so it opens like an app and still shows this week and today with weak or no Wi-Fi.</p>
    <ul class="small" style="padding-left:18px;margin:0">
      <li><b>iPhone or iPad (Safari):</b> tap Share (the square with an arrow), then <b>Add to Home Screen</b>.</li>
      <li><b>Android (Chrome):</b> tap ⋮, then <b>Add to home screen</b> or <b>Install app</b>.</li>
      <li><b>Laptop (Chrome or Edge):</b> the install icon at the right end of the address bar.</li></ul>
    <p class="small muted" style="margin-bottom:0">Open it once with Wi-Fi after each update so the phone keeps the newest version.</p>`;
}

function syncCard() {
  if (!S.configured()) return `<p>Sync is off, so your plans are saved on this device only.</p>
    <p class="small muted">To sync for free, follow “Turn on sync” in the setup guide (about 10 minutes, uses your personal Gmail, never the board account).</p>`;
  const u = S.currentUser();
  if (u) return `<p>Signed in as <b>${esc(u.email)}</b>. ${syncLabel()}</p><button class="btn" data-act="signOut">Sign out</button>`;
  return `<p>Sign in on each device to keep them in sync.</p>
    <label class="field">Email (personal, not your board email)<input id="email" type="email" autocomplete="username"></label>
    <label class="field">Password<input id="pw" type="password" autocomplete="current-password"></label>
    <div class="row wrap"><button class="btn primary" data-act="signIn">Sign in</button>
    <button class="btn" data-act="signUp">Create account</button><button class="btn ghost" data-act="resetPw">Forgot password</button></div>`;
}

function sheetCard() {
  const sh = st.sheet;
  return `<p class="small muted">Keep your lesson lists in a Google Sheet in your <b>personal</b> account. The app reads it each time it opens, so edits you make in the Sheet show up here. Your ticks stay in the app.</p>
    <label class="field">Sheet link (shared as “Anyone with the link can view”)<input data-chg="sheetUrl" value="${esc(sh.url)}" placeholder="https://docs.google.com/spreadsheets/d/…"></label>
    <label class="field">Tab names, separated by commas<input data-chg="sheetTabs" value="${esc(sh.tabs)}" placeholder="Math, Language, Science, Phys Ed, Drama"></label>
    <div class="row wrap"><button class="btn primary" data-act="sheetSync" ${sh.url ? '' : 'disabled'}>↻ Update from Sheet now</button></div>
    ${sh.lastError ? `<div class="banner bad" style="margin-top:8px">${esc(sh.lastError)}</div>` : sh.lastSync ? `<p class="small muted">Last updated ${esc(new Date(sh.lastSync).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }))}.</p>` : ''}
    <p class="small muted">Columns: <b>Class</b> (e.g. “Math 8A”, or “Science” for both sections), <b>Unit</b>, <b>Lesson</b>, <b>Note</b>, <b>Instructions</b>, <b>Links</b> (one per line, like “Slides: https://…”). If a tab is named after a class, the Class column can be left out.</p>`;
}

let sheetBusy = false;
async function syncSheet({ quiet = false } = {}) {
  if (!st.sheet.url || sheetBusy) return;
  sheetBusy = true; refreshSheetStatus();
  if (!quiet) toast('Reading your Sheet…');
  try {
    const tabs = await fetchSheet(st.sheet.url, st.sheet.tabs);
    const byClass = {}; const problems = [];
    for (const { tab, table } of tabs) {
      const r = E.sheetRows(st, table, tab);
      problems.push(...r.problems);
      for (const id in r.byClass) (byClass[id] ||= []).push(...r.byClass[id]);
    }
    const before = JSON.stringify([st.classes, st.lessons, st.units]);
    let n = 0, lost = 0;
    for (const c of st.classes) {
      if (!byClass[c.id]) continue;
      c.order = E.mergeRows(st, c.id, c.order, byClass[c.id], 'sheet');
      lost += E.reapplyTweaks(st, c.id);
      n += byClass[c.id].length;
    }
    const reset = lost ? ` ${lost} lesson order change${lost > 1 ? 's' : ''} you made here couldn’t be kept, since those lessons changed in the Sheet.` : '';
    const changed = before !== JSON.stringify([st.classes, st.lessons, st.units]);
    st.sheet.lastSync = Date.now();
    st.sheet.lastError = problems.length ? SKIPPED + [...new Set(problems)].join('; ') : '';
    if (changed || !quiet) save(changed ? `Plans updated from your Sheet (${n} lesson${n === 1 ? '' : 's'}).${reset}` : 'Already up to date');
    else saveLocal();
  } catch (e) {
    st.sheet.lastError = e.message; saveLocal();
    if (!quiet || ui.tab === 'setup') render();
    if (!quiet) toast(e.message); else console.warn(e);
  } finally { sheetBusy = false; refreshSheetStatus(); }
}

// ---------------- app updates ----------------
let swReg = null, reloadPending = false;
function reloadWhenFree() {
  const busy = sheet().open || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (!busy) return location.reload();
  if (!reloadPending) { reloadPending = true; sheet().addEventListener('close', () => setTimeout(reloadWhenFree, 300)); toast('A new version of the app is ready. It loads when you close this.'); }
}
async function checkUpdate() {
  if (!swReg) return location.reload();
  toast('Checking…');
  try { await swReg.update(); } catch (e) { return toast('Couldn’t check. Are you online?'); }
  const sw = swReg.installing || swReg.waiting;
  if (!sw) return toast(`You have the newest version (${APP_VERSION}).`);
  toast('Getting the new version…');
  // The new version takes over by itself; the page reloads when it does (controllerchange).
  setTimeout(() => location.reload(), 4000);
}

// ---------------- sheets ----------------
const sheet = () => $('#sheet');
// A mouse or trackpad (a computer): boxes are ready to type in. A touch screen: no keyboard until you tap a box.
const typeReady = () => matchMedia('(pointer: fine)').matches;
function openSheet(html) {
  if (notesDirty) saveNotes($('#moreIn'));
  $('#sheetBody').innerHTML = html; keyable($('#sheetBody'));
  sheet().setAttribute('aria-label', $('#sheetBody h2')?.textContent || 'Options');
  if (!sheet().open) sheet().showModal();
  if (!typeReady()) { sheet().focus(); return; } // showModal focuses the first box; move it off so no keyboard
  const pt = $('#sheetBody [data-first]') || $('#ptIn') || $('#snName'); if (pt) { pt.focus(); pt.select(); } // ready to type over
}
function closeSheet() { if (sheet().open) sheet().close(); }
sheet().addEventListener('click', e => { if (e.target === sheet()) closeSheet(); });

let draft = null; // lesson being edited: {id?, classId, index?, data}

function lessonSheet(id, { classId, index, extra } = {}) {
  const l = id ? st.lessons[id] : null;
  draft = { id, classId: l ? l.classId : classId, index, data: l ? JSON.parse(JSON.stringify(l)) : { title: '', note: '', details: '', links: [], extra: !!extra } };
  renderLessonSheet();
}
function renderLessonSheet() {
  const { id, data } = draft;
  const c = E.getClass(st, draft.classId);
  const pos = id ? c.order.indexOf(id) + 1 : null;
  const others = st.classes.filter(x => x.id !== c.id);
  const fromSheet = !!data.srcKey?.startsWith('sheet:');
  const ro = fromSheet ? 'readonly' : '';
  openSheet(`<h2>${id ? (fromSheet ? 'Lesson' : 'Edit lesson') : data.extra ? 'Insert extra lesson' : 'New lesson'}</h2>
    <div class="row">${chip(c.id)}${pos ? `<span class="small muted">Lesson ${pos} of ${c.order.length}</span>` : ''}</div>
    ${fromSheet ? '<div class="banner info">This lesson comes from your Google Sheet. Change its wording, links or order in the Sheet. Here you can mark it, start from it, or insert extra lessons around it.</div>' : ''}
    <label class="field">Title<input id="lTitle" ${ro} value="${esc(data.title)}" placeholder="${data.extra ? 'Review: ratios' : 'Lesson title'}"></label>
    <label class="field">Short note (what the plan shows)<input id="lNote" ${ro} value="${esc(data.note)}" placeholder="Warm-up, p. 42 #1–6"></label>
    <label class="field">Full instructions (optional, for supply)<textarea id="lDetails" ${ro}>${esc(data.details)}</textarea></label>
    <label class="field">Notes (shown on Week and in the supply plan)<textarea id="lMore" rows="3">${esc(data.more || '')}</textarea></label>
    <div class="field">Files and links
      ${data.links.map((k, i) => `<div class="link-edit"><a href="${esc(k.url)}" target="_blank" rel="noopener">📎 ${esc(k.label)}</a>
        ${fromSheet ? '' : `<button class="btn sm danger" data-act="dLinkDel" data-i="${i}">Remove</button>`}</div>`).join('') || '<div class="small muted">None yet.</div>'}
      ${fromSheet ? '' : `<div class="row" style="margin-top:6px"><input class="input grow" id="lUrl" placeholder="Paste a Drive or Docs link"><input class="input" id="lLabel" style="width:110px" placeholder="Name"></div>
      <button class="btn sm" data-act="dLinkAdd" style="margin-top:6px">+ Add link</button>
      <div class="small muted" style="margin-top:4px">In Google Drive: ⋮ → Share → Copy link, then paste here.</div>`}</div>
    <label class="check"><input type="checkbox" id="lExtra" ${data.extra ? 'checked' : ''}> Extra lesson (review, catch-up)</label>
    <div class="actions"><button class="btn" data-act="closeSheet">${fromSheet ? 'Close' : 'Cancel'}</button>${fromSheet ? '' : '<button class="btn primary" data-act="lSave">Save</button>'}</div>
    ${id && !data.done ? startDateBox(id, 'lStartOn') : ''}
    ${id ? `<div class="section-title">${fromSheet ? 'Progress and extras' : 'Move and change order'}</div>
    <div class="actions">
      ${fromSheet ? '' : `<button class="btn" data-act="lMove" data-dir="-1">↑ Earlier</button><button class="btn" data-act="lMove" data-dir="1">↓ Later</button>`}
      <button class="btn" data-act="lInsert" data-where="0">+ Insert before</button><button class="btn" data-act="lInsert" data-where="1">+ Insert after</button>
      ${fromSheet ? '' : `<div class="row full"><input class="input" id="lPos" type="number" min="1" max="${c.order.length}" placeholder="#" style="width:80px">
        <button class="btn grow" data-act="lMoveTo">Move to #</button><button class="btn grow" data-act="lSwap">Swap with #</button></div>`}
      <button class="btn" data-act="lDone">${data.cancelled ? 'Bring back (uncancel)' : data.done ? 'Mark not done' : 'Mark done'}</button>
      <button class="btn" data-act="lStartHere">Start here</button>
      ${others.length ? `<select class="input full" data-chg="lCopy"><option value="">Copy to another class (as its next lesson)…</option>${others.map(o => `<option value="${o.id}">${esc(o.subject)} ${esc(o.section)}</option>`).join('')}</select>` : ''}
      ${fromSheet ? '' : '<button class="btn danger full" data-act="lDelete">Delete lesson</button>'}</div>
    <p class="small muted">“Start here” marks every earlier lesson in this class as done, for when you start using the app mid-unit.</p>` : ''}`);
}
function readDraftFields() {
  if (!draft) return;
  draft.data.title = $('#lTitle').value.trim();
  draft.data.note = $('#lNote').value.trim();
  draft.data.details = $('#lDetails').value.trim();
  draft.data.extra = $('#lExtra').checked;
  draft.data.more = $('#lMore')?.value.trim() || '';
}

function importSheet(classId) {
  const c = E.getClass(st, classId || ui.importCls);
  ui.importCls = c.id;
  const partner = st.classes.find(x => x.id !== c.id && x.subject === c.subject);
  const guide = ui.importMode === 'guide';
  const units = [...new Set(Object.values(st.units).map(u => u.title))].sort();
  openSheet(`<h2>Import a unit</h2>
    <div class="chips"><button class="${guide ? '' : 'on'}" data-act="importMode" data-m="list">Lesson list</button><button class="${guide ? 'on' : ''}" data-act="importMode" data-m="guide">Teacher guides</button></div>
    ${guide ? `<p class="small muted">Use your teacher guides as they are. Choose the Word files (one per lesson, or one unit guide with a lesson table), or copy a guide out of Google Docs and paste it below. Each lesson gets its goal, timed flow, steps, materials, exit ticket and links.</p>
      <label class="btn">📄 Choose Word files (.docx)<input type="file" accept=".docx,.txt,.md" multiple hidden id="iFile"></label>
      <label class="field">Or paste a guide<textarea id="iText" rows="6" placeholder="Lesson 1 - A Rock Is More Than a Rock&#10;Time: 40 minutes&#10;Learning Goal: …"></textarea></label>`
    : `<p class="small muted">Paste lessons, one per line, in order: <code>Title | short note | links</code>.
    You can also copy the lesson table straight out of a Google Doc or Sheet: hyperlinks come along.</p>
    <label class="field">Lessons<textarea id="iText" rows="8" placeholder="Intro to cells | KWL chart + video | https://docs.google.com/...&#10;Plant vs animal cells | Venn diagram | https://docs.google.com/..."></textarea></label>
    <label class="btn sm">Or choose a CSV file<input type="file" accept=".csv,.tsv,.txt" hidden id="iFile"></label>`}
    <div id="iPreview" class="small muted" style="margin:8px 0"></div>
    <label class="field">Unit name<input id="iUnit" list="iUnits" placeholder="Unit 3: Cells and Systems"></label>
    <datalist id="iUnits">${units.map(u => `<option value="${esc(u)}">`).join('')}</datalist>
    <p class="small muted">Changed a unit, or adding full steps to one you imported before? Use the <b>same unit name</b>. Lessons with the same title get updated, new ones slot in, and lessons you already ticked stay ticked.</p>
    <div class="field">Add to
      ${st.classes.map(x => `<label class="check"><input type="checkbox" class="iCls" value="${x.id}" ${x.id === c.id ? 'checked' : ''}> ${esc(x.subject)} ${esc(x.section)}${partner && x.id === partner.id ? ' <span class="small muted">(same subject)</span>' : ''}</label>`).join('')}</div>
    <label class="field">Where<select id="iWhere"><option value="end">After everything already planned</option><option value="next">Next, before the remaining lessons</option></select></label>
    <div class="actions"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="doImport">Import</button></div>`);
  const ta = $('#iText');
  ta.addEventListener('paste', guide ? onGuidePaste : onRichPaste);
  ta.addEventListener('input', previewImport);
  $('#iFile').addEventListener('change', async ev => {
    const files = [...ev.target.files]; if (!files.length) return;
    if (guide) {
      const parts = [];
      for (const f of files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
        try { parts.push(/\.docx$/i.test(f.name) ? await G.docxToText(f) : await f.text()); }
        catch (e) { toast(`Could not read ${f.name}. Is it a Word file?`); }
      }
      ta.value = parts.join('\n\n');
      previewImport();
      return;
    }
    const f = files[0];
    const text = await f.text();
    const rows = f.name.endsWith('.csv') ? E.parseCSV(text) : text.split(/\r?\n/).map(E.splitRow);
    ta.value = rows.map(r => r.map(c => c.replace(/[\t\n|]+/g, ' ').trim()).join(' | ')).join('\n');
    if (!$('#iUnit').value) $('#iUnit').value = f.name.replace(/\.[^.]+$/, '');
    previewImport();
  });
}
function readImport() {
  const text = $('#iText').value;
  if (ui.importMode !== 'guide') return { lessons: E.parseLessonText(text), unit: '' };
  return G.parseGuides(text);
}
// The unit these lessons already belong to (same lesson titles), so a guide import adds steps in place.
function matchUnit(ls) {
  const titles = new Set(ls.map(l => l.title.toLowerCase()));
  let best = null, n = 0;
  for (const u of Object.values(st.units)) {
    const hits = Object.values(st.lessons).filter(l => l.unitId === u.id && titles.has((l.title || '').toLowerCase())).length;
    if (hits > n) { best = u.title; n = hits; }
  }
  return best;
}
function onGuidePaste(ev) {
  const html = ev.clipboardData?.getData('text/html');
  if (!html) return;
  ev.preventDefault();
  const text = G.htmlToText(html, new DOMParser().parseFromString(html, 'text/html'));
  const ta = ev.target;
  ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
  previewImport();
}
function previewImport() {
  const r = readImport(); const ls = r.lessons;
  const nLinks = ls.reduce((n, l) => n + l.links.length, 0);
  if (ui.importMode === 'guide') {
    const unit = $('#iUnit');
    if (ls.length && (!unit.value || unit.dataset.auto)) { const u = matchUnit(ls) || r.unit || ''; if (u) { unit.value = u; unit.dataset.auto = '1'; } }
    $('#iPreview').innerHTML = ls.length
      ? `<b>${ls.length} lesson${ls.length === 1 ? '' : 's'} found, ${nLinks} links.</b><br>` + ls.slice(0, 8).map(l => `${esc(l.title)}${l.minutes ? ` · ${l.minutes} min` : ''}${l.parts ? ` · ${l.parts} parts` : ''}${/^Exit ticket:/m.test(l.details) ? ' · exit ticket' : ''}${l.links.length ? ' 📎' + l.links.length : ''}`).join('<br>') + (ls.length > 8 ? '<br>…' : '')
      : ($('#iText').value.trim() ? 'No lessons found yet. Each lesson should start with a heading like “Lesson 3 - Title”, or the guide should have a table with a Lesson column.' : '');
    return;
  }
  $('#iPreview').innerHTML = ls.length ? `<b>${ls.length} lessons, ${nLinks} links found.</b><br>` + ls.slice(0, 6).map((l, i) => `${i + 1}. ${esc(l.title)}${l.links.length ? ' 📎' + l.links.length : ''}`).join('<br>') + (ls.length > 6 ? '<br>…' : '') : '';
}
// Turn copied HTML (Google Docs/Sheets tables or lists) into "cell | cell" lines, keeping hyperlinks.
function onRichPaste(ev) {
  const html = ev.clipboardData?.getData('text/html');
  if (!html || !/<a\s|<table|<tr/i.test(html)) return;
  ev.preventDefault();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('a[href]').forEach(a => {
    const url = E.safeUrl(a.getAttribute('href') || '');
    a.replaceWith(url ? ` [${(a.textContent || '').replace(/[\[\]]/g, '').trim()}](${url}) ` : (a.textContent || ''));
  });
  const cellText = el => el.innerText !== undefined && el.innerText !== '' ? el.innerText : el.textContent;
  let lines = [];
  const rows = doc.querySelectorAll('tr');
  if (rows.length) {
    rows.forEach(tr => lines.push([...tr.children].map(td => cellText(td).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim()).join(' | ')));
  } else {
    doc.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    doc.querySelectorAll('p, li, div, h1, h2, h3, h4').forEach(el => el.append('\n'));
    lines = doc.body.textContent.split('\n');
  }
  const text = lines.map(s => s.replace(/ /g, ' ').trim()).filter(Boolean).join('\n');
  const ta = ev.target;
  ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
  previewImport();
}

function anchorSheet(id, classId) {
  const a = id ? st.anchors.find(x => x.id === id) : { classId, date: E.addDays(today(), 14), label: '', lastLessonId: null, review: 1 };
  const c = E.getClass(st, a.classId);
  const pending = c.order.filter(lid => !st.lessons[lid]?.done || lid === a.lastLessonId);
  openSheet(`<h2>${id ? 'Edit' : 'New'} date anchor</h2>
    <div class="row">${chip(c.id)}</div>
    <label class="field">What<input id="aLabel" value="${esc(a.label)}" placeholder="Unit test"></label>
    <label class="field">Date<input id="aDate" type="date" value="${esc(a.date)}"></label>
    <label class="field">Last lesson to teach before it<select id="aLast"><option value="">Choose…</option>
      ${pending.map(lid => `<option value="${lid}" ${lid === a.lastLessonId ? 'selected' : ''}>${c.order.indexOf(lid) + 1}. ${esc(st.lessons[lid].title)}</option>`).join('')}</select></label>
    <label class="field">Review classes before it<input id="aReview" type="number" min="0" value="${esc(a.review)}"></label>
    <div class="actions"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="aSave" data-id="${id || ''}" data-cls="${c.id}">Save</button>
    ${id ? `<button class="btn danger full" data-act="aDelete" data-id="${id}">Delete anchor</button>` : ''}</div>`);
}

function blockMenu(blockId, date, lessonId) {
  const cur = E.blocksFor(st, date).find(b => b.id === blockId);
  if (!cur) return;
  if (cur.oneOff) return oneOffSheet(cur, date, lessonId);
  const base = (st.timetable[E.dayKey(st, date)] || []).find(b => b.id === blockId);
  if (!base) return;
  const l = st.lessons[lessonId];
  // On top: the plan for the period and its Notes. Every way to change the schedule sits behind one Reschedule button.
  openSheet(`<h2>${esc(E.fmtDate(date, true))} · ${esc(base.time)}</h2>
    ${cur.classId && date >= today() ? planBox(cur, date, l) : l ? `<p style="margin:0 0 4px">${chip(cur.classId)} <b>${esc(l.title)}</b></p>` : ''}
    ${cur.classId ? moreBox(date, blockId, l?.id, date >= today()) : ''}
    ${periodButtons(cur, date, l)}
    ${cur.classId ? remindersFold(date, blockId) : ''}
    <div class="actions"><button class="btn full" data-act="closeSheet">Close</button></div>`);
}
// Reschedule (and Edit lesson, when there is one): the two buttons under a period's plan.
function periodButtons(cur, date, l) {
  const rs = rsRows(cur, date, l).all.length ? `<button class="btn rs-open ${l ? '' : 'full'}" data-act="reschedule" data-block="${cur.id}" data-date="${date}" data-lesson="${l?.id || ''}">📅 Reschedule…</button>` : '';
  const ed = l ? `<button class="btn ${rs ? '' : 'full'}" data-act="editLesson" data-id="${l.id}">✎ Edit lesson</button>` : '';
  return rs || ed ? `<div class="actions">${rs}${ed}</div>` : '';
}
function remindersFold(date, blockId) {
  const n = E.remindersFor(st, date, blockId).length;
  if (!n && date < today()) return '';
  return `<details class="more-opts" ${n ? 'open' : ''}><summary>Reminders${n ? ` (${n})` : ''}</summary>${remindersHtml(date, blockId, { edit: date >= today(), open: true })}</details>`;
}

// ---------------- Reschedule: one menu for every way to change a period ----------------
// Each choice is one row in the same style. A row with › opens a short second step (pick a day, a class,
// a period); a row without one does it straight away (and Undo is in the message that follows).
const rsRow = (attrs, icon, title, sub, { step, danger } = {}) => `<button type="button" class="rs-row${danger ? ' danger' : ''}" ${attrs}>
  <span class="rs-ic" aria-hidden="true">${icon}</span><span class="rs-tx"><b>${esc(title)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</span>${step ? '<span class="rs-go" aria-hidden="true">›</span>' : ''}</button>`;
const rsList = rows => `<div class="rs-list">${rows.join('')}</div>`;
const startOf = b => b.time.split(/[–-]/)[0].trim();

// Days a class lesson could move to (the old "Move this lesson to another day" buttons).
function moveChoices(cur, date) {
  const next = E.nextClassDate(st, cur.classId, date);
  const later = E.nextSchoolDays(st, date, 6).filter(d => !next || d <= next);
  const earlier = []; for (let d = E.addDays(date, -1); d >= today() && earlier.length < 5; d = E.addDays(d, -1)) if (E.blocksFor(st, d).length) earlier.unshift(d);
  if (!(later.length > 1 || earlier.length)) return [];
  return [...earlier.map(d => ({ d })), ...later.filter(d => d !== next).map(d => ({ d, add: true }))];
}
const swapChoices = (cur, date) => E.blocksFor(st, date).filter(b => b.classId && b.id !== cur.id && b.classId !== cur.classId);
const joinChoices = (cur, date) => E.joinable(st, date, cur.id);

// The class's lessons still to teach, in order.
const pendingOf = classId => (E.getClass(st, classId)?.order || []).filter(id => st.lessons[id] && !st.lessons[id].done);
const whenOf = id => E.plan(st, today()).when[id];

// The menu's rows for one period, in two groups: the lesson (its place in the class's order) and the
// period (the timetable that day). Both empty when nothing can change (a past class period, say).
function rsRows(cur, date, l) {
  const ids = `data-block="${cur.id}" data-date="${date}"`, lid = `data-lesson="${l?.id || ''}"`;
  const step = s => `data-act="rsStep" data-step="${s}" ${ids} ${lid}`;
  const lesson = [], period = [], live = date >= today();
  const name = cur.classId ? E.className(st, cur.classId) : '';
  const typed = cur.classId ? E.dayPlanFor(st, date, cur.id) : '';
  const next = cur.classId && live ? E.nextClassDate(st, cur.classId, date) : null;
  if (cur.classId && live && typed) {
    if (next) lesson.push(rsRow(`data-act="bumpTyped" ${ids}`, '⏭', `Push to next class (${E.fmtDate(next)})`, `“${typed}” moves there. What comes after it moves one class later.`));
    lesson.push(rsRow(`data-act="cancelTyped" ${ids}`, '✕', 'Cancel this plan', `“${typed}” is removed and the next ${name} lesson is taught here.`, { danger: 1 }));
  } else if (cur.classId && live && l) {
    const q = pendingOf(cur.classId), i = q.indexOf(l.id);
    const prev = i > 0 ? st.lessons[q[i - 1]] : null, nxt = i >= 0 && i < q.length - 1 ? st.lessons[q[i + 1]] : null;
    if (next) lesson.push(rsRow(`data-act="moveTo" ${ids} ${lid} data-to="${next}"`, '⏭', `Push to next class (${E.fmtDate(next)})`, `Not today. It and the ${name} lessons after it each move one class later.`));
    if (next) lesson.push(rsRow(`data-act="lContinue" ${lid}`, '⤵', 'Continue it next class', `It takes two classes: “(continued)” is added for ${E.fmtDate(next)}, and later lessons move one class later.`));
    if (!cur.oneOff && moveChoices(cur, date).length) lesson.push(rsRow(step('move'), '📅', 'Move to another day', `Pick the day. Later ${name} lessons move along with it.`, { step: 1 }));
    if (prev) { const w = whenOf(prev.id); lesson.push(rsRow(`data-act="lSwapNear" ${lid} data-with="${prev.id}"`, '⇅', 'Swap with the lesson before', `“${prev.title}” is taught here${w ? `, and this one on ${E.fmtDate(w)}` : ''}.`)); }
    if (nxt) { const w = whenOf(nxt.id); lesson.push(rsRow(`data-act="lSwapNear" ${lid} data-with="${nxt.id}"`, '⇅', 'Swap with the next lesson', `“${nxt.title}” is taught here${w ? `, and this one on ${E.fmtDate(w)}` : ''}.`)); }
    if (q.length - i > 2) lesson.push(rsRow(step('pick'), '🔀', 'Teach a different lesson here', `Pick a later ${name} lesson. It comes first; the rest keep their order.`, { step: 1 }));
    if (!cur.oneOff) lesson.push(rsRow(`data-act="insertExtra" data-lesson="${l.id}"`, '＋', 'Add an extra lesson before this one', 'Review or catch-up. This lesson moves to the next class.'));
    // What this period would teach instead, worked out on a copy.
    const sim = structuredClone(st); E.cancelLesson(sim, date, cur.id, l.id);
    const after = (E.plan(sim, today()).days[date] || []).find(e => e.block.id === cur.id)?.lessonId;
    lesson.push(rsRow(`data-act="cancelLesson" ${ids} ${lid}`, '✕', 'Skip this lesson', `Not needed${after ? `; “${st.lessons[after].title}” is taught here instead` : ''}. Bring it back any time from Unit plans.`, { danger: 1 }));
  }
  if (cur.classId && live) {
    if (!cur.oneOff && swapChoices(cur, date).length) period.push(rsRow(step('swap'), '⇄', 'Swap times with another class', `Only ${E.fmtDate(date)} changes. Each class keeps its own lesson.`, { step: 1 }));
    if (joinChoices(cur, date).length) period.push(rsRow(step('join'), '⛓', 'Make it one long period', 'Join it with the period next to it, for a test.', { step: 1 }));
  }
  if (!cur.oneOff) period.push(rsRow(step('change'), '🔁', `Change this period for ${E.fmtDate(date)}`, cur.classId ? 'An assembly, trip, prep or another class instead.' : 'Make it a class, prep or something else that day.', { step: 1 }));
  if (!cur.oneOff && cur.changed) period.push(rsRow(`data-act="ovClear" ${ids}`, '↩', 'Back to the usual timetable', `Undo the change for ${E.fmtDate(date)}.`));
  if (cur.oneOff) period.push(rsRow(`data-act="oneOffDel" ${ids}`, '✕', cur.joined ? 'Split back into the usual periods' : 'Remove it', cur.joined ? '' : cur.replaces?.length ? 'The usual timetable comes back.' : `It was added for ${E.fmtDate(date)} only.`, { danger: 1 }));
  return { lesson, period, all: [...lesson, ...period] };
}

function rescheduleSheet(blockId, date, lessonId, step) {
  const cur = E.blocksFor(st, date).find(b => b.id === blockId); if (!cur) return closeSheet();
  const l = st.lessons[lessonId];
  const ids = `data-block="${cur.id}" data-date="${date}"`, lid = `data-lesson="${lessonId || ''}"`;
  const dn = st.dayNotes[date]?.[cur.id];
  const what = cur.classId ? E.className(st, cur.classId) : E.blockName(cur, dn);
  const typed = cur.classId ? E.dayPlanFor(st, date, cur.id) : '';
  const titles = { pick: 'Teach which lesson here?', move: 'Move to which day?', swap: 'Swap with which class?', join: 'Join with which period?', change: `What is it on ${E.fmtDate(date)}?` };
  const head = `<div class="rs-top"><button type="button" class="btn ghost sm" data-act="rsBack" ${ids} ${lid} data-step="${step ? 'menu' : ''}">‹ Back</button></div>
    <h2>${esc(step ? titles[step] : 'Reschedule')}</h2>
    <p class="muted rs-sub">${cur.classId ? chip(cur.classId) : ''} ${esc(typed || l?.title || what)} · ${esc(E.fmtDate(date, true))}, ${esc(cur.time)}</p>`;
  let body = '';
  if (!step) {
    const r = rsRows(cur, date, l);
    body = (r.lesson.length ? `<div class="rs-group">${typed ? 'This plan' : 'This lesson'}</div>${rsList(r.lesson)}` : '')
      + (r.period.length ? `<div class="rs-group">This period</div>${rsList(r.period)}` : '');
  } else if (step === 'pick') {
    const q = pendingOf(cur.classId), i = q.indexOf(l?.id);
    body = rsList(q.slice(i + 1, i + 11).map(id => { const w = whenOf(id); return rsRow(`data-act="lTeachHere" ${lid} data-with="${id}"`, '📘', st.lessons[id].title, w ? `Now planned for ${E.fmtDate(w)}` : ''); }))
      + `<p class="small muted">The lesson you pick is taught here. “${esc(l?.title || '')}” and everything after it move one class later.</p>`;
  }
  else if (step === 'move') {
    const name = E.className(st, cur.classId);
    body = rsList(moveChoices(cur, date).map(c => rsRow(`data-act="moveTo" ${ids} ${lid} data-to="${c.d}"`, '📅', E.fmtDate(c.d, true), c.add ? `No ${name} that day, so a period is added.` : '')))
      + `<p class="small muted">Later ${esc(name)} lessons move along with it. To push it further, move it again from its new day.</p>`;
  } else if (step === 'swap') {
    body = rsList(swapChoices(cur, date).map(b => rsRow(`data-act="swapWith" ${ids} data-with="${b.id}"`, '⇄', `${E.className(st, b.classId)} at ${startOf(b)}`, `${what} moves to ${startOf(b)}; ${E.className(st, b.classId)} to ${startOf(cur)}.`)));
  } else if (step === 'join') {
    const nm = b => b.classId ? E.className(st, b.classId) : E.blockName(b, st.dayNotes[date]?.[b.id]);
    body = rsList(joinChoices(cur, date).map(b => rsRow(`data-act="joinWith" ${ids} data-with="${b.id}"`, '⛓', `${b.time} ${nm(b)}`, '')))
      + `<p class="small muted">${esc(what)} gets both periods that day only. Open it later to split them again.</p>`;
  } else if (step === 'change') body = changeForm(cur, date);
  openSheet(head + body + (step === 'change' ? '' : `<div class="actions"><button class="btn full" data-act="closeSheet">Close</button></div>`));
}

// Change one period for one day: a class, Prep, Break or Other (with its name and notes).
function changeForm(cur, date) {
  const base = (st.timetable[E.dayKey(st, date)] || []).find(b => b.id === cur.id) || cur;
  const kind = cur.classId ? '' : E.kindOf(cur), dn = st.dayNotes[date]?.[cur.id] || {};
  const opt = (v, lab, on) => `<option value="${v}" ${on ? 'selected' : ''}>${esc(lab)}</option>`;
  return `<select class="input" id="ovSel" data-chg="ovSel" data-block="${cur.id}" data-date="${date}">
      ${opt('@other', 'Other (assembly, trip, activity)', kind === 'other')}${opt('@prep', 'Prep', kind === 'prep')}
      ${E.kindOf(base) === 'break' ? opt('@break', 'Break', kind === 'break') : ''}
      <optgroup label="Classes">${st.classes.map(c => opt(c.id, `${c.subject} ${c.section}`, c.id === cur.classId)).join('')}</optgroup></select>
    <label class="check" id="ovSwapBox" hidden><input type="checkbox" id="ovSwap" checked> <span></span></label>
    <div id="ovNoteBox" ${cur.classId ? 'hidden' : ''}>
      <label class="field">What is it? It shows as the title, like a lesson<input id="ovName" placeholder="Class Celebration" value="${esc(dn.label || '')}"></label>
      <label class="field">Notes for this day (optional)<textarea id="ovNotes" rows="3" placeholder="Gym, 10:00. Bring the class at 9:55.">${esc(dn.notes || '')}</textarea></label></div>
    <div class="actions"><button type="button" class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="ovSave" data-block="${cur.id}" data-date="${date}">Change for ${esc(E.fmtDate(date))}</button></div>`;
}

// ---------------- typing what a class period does for one day ----------------
// The first thing in a class period's sheet: one box. Enter saves it for that day only. It shows everywhere,
// supply plans included. Over a planned lesson, that lesson moves on to the class's next period.
function planBox(cur, date, l) {
  const typed = E.dayPlanFor(st, date, cur.id);
  const name = E.className(st, cur.classId);
  const hint = typed ? ''
    : l ? `Type over it to do something else on ${E.fmtDate(date)}. “${l.title}” then moves to the next ${name} class.`
    : `For ${E.fmtDate(date)} only. It shows on Today, Week, the day sheet and the supply plan.`;
  return `<form data-form="planType" data-date="${date}" data-block="${cur.id}" data-lesson="${l?.id || ''}">
    <label class="section-title" for="ptIn" style="display:block">${chip(cur.classId)}</label>
    <div class="rem-add"><input id="ptIn" class="input" name="t" maxlength="300" autocomplete="off" enterkeyhint="done" value="${esc(typed || l?.title || '')}" placeholder="Review cards"><button class="btn primary">Save</button></div>
    ${hint ? `<p class="small muted" style="margin:4px 0 0">${esc(hint)}</p>` : ''}</form>`;
}
function savePlanType(f) {
  const d = f.dataset, text = f.querySelector('input').value.trim();
  const typed = E.dayPlanFor(st, d.date, d.block), l = st.lessons[d.lesson];
  if (text === (typed || l?.title || '')) return closeSheet();
  if (!text && !typed) return closeSheet();
  E.setDayPlan(st, d.date, d.block, l && !typed && text === l.title ? '' : text);
  closeSheet();
  if (!text) return save('Back to the planned lesson');
  let msg = `${E.fmtDate(d.date)}: ${text}`;
  if (l && !typed) { const w = E.plan(st, today()).when[l.id]; msg += `. “${l.title}” moves to ${w ? E.fmtDate(w) : 'later'}`; }
  save(msg);
}

// ---------------- swapping two class periods for one day ----------------
// The other class period that day a block would swap with if it became class v.
function swapTarget(date, blockId, v) {
  if (!v || v.startsWith('@')) return null;
  const bl = E.blocksFor(st, date), cur = bl.find(b => b.id === blockId);
  if (!cur?.classId || cur.classId === v) return null;
  return bl.find(b => b.id !== blockId && b.classId === v) || null;
}
// ---------------- Notes: typed straight into the sheet, saved as you go ----------------
// On a lesson they belong to the lesson (they move with it); on a typed or free period, to that day.
// They show on the Week view and in supply plans, never on the printed week.
const urlsIn = t => [...new Set(String(t || '').match(WEB_RE) || [])].map(u => u.replace(/[.,;:!?)]+$/, ''));
const notesLinks = t => urlsIn(t).map(u => linkify(u)).join('');
function moreBox(date, blockId, lessonId, edit) {
  const text = E.moreFor(st, date, blockId, lessonId);
  const k = `${date}|${blockId}`;
  if (!edit) return text ? `<div class="section-title">Notes</div><div class="more-view">${linkify(text)}</div>` : '';
  const rows = Math.min(10, Math.max(3, text.split('\n').length + 1));
  return `<div data-more="${k}"><div class="row notes-head"><label class="section-title grow" for="moreIn">Notes</label><span class="small muted" id="notesState"></span></div>
    <textarea id="moreIn" class="input notes-in" rows="${rows}" data-date="${date}" data-block="${blockId}" data-lesson="${lessonId || ''}" placeholder="Slides: paste the link&#10;Answer key in the blue folder">${esc(text)}</textarea>
    <div class="notes-links" id="notesLinks">${notesLinks(text)}</div></div>`;
}
// Only notes typed since the last save are saved, so closing the sheet after Bump, Swap, Cancel or Undo
// doesn't write the box's old text back onto a period whose notes just moved.
let notesTimer = null, notesDirty = false;
function saveNotes(ta) {
  clearTimeout(notesTimer); notesTimer = null;
  if (!ta || !notesDirty) return;
  notesDirty = false;
  const d = ta.dataset;
  if (ta.value.trim() === E.moreFor(st, d.date, d.block, d.lesson)) return;
  E.setMore(st, d.date, d.block, d.lesson, ta.value);
  save();
  if (ta.isConnected) { const s = $('#notesState'); if (s) s.textContent = 'Saved'; const lk = $('#notesLinks'); if (lk) lk.innerHTML = notesLinks(ta.value); }
}
document.addEventListener('input', e => {
  if (e.target.id !== 'moreIn') return;
  const ta = e.target, s = $('#notesState'); if (s) s.textContent = '';
  notesDirty = true;
  clearTimeout(notesTimer); notesTimer = setTimeout(() => saveNotes(ta), 800);
});
document.addEventListener('focusout', e => { if (e.target.id === 'moreIn') saveNotes(e.target); });
sheet().addEventListener('close', () => saveNotes($('#moreIn')));

// ---------------- bump, cancel and move (the Reschedule menu's actions) ----------------
// Bump: the class doesn't get to it today, so this lesson and every later one move to the class's next period.
// Cancel: the lesson is dropped for good, and the class's next lesson takes this period.
// Move: the class's lessons fill its periods in order. So moving a lesson later frees its period (the lesson
// goes to the class's next period), and moving it to a day without that class adds a period there.
function bumpTyped(date, blockId) {
  const t = E.dayPlanFor(st, date, blockId); if (!t) return;
  const to = E.bumpDayPlan(st, date, blockId);
  freePeriod(st, date, blockId);
  closeSheet(); save(`“${t}” is now ${to ? E.fmtDate(to) : 'not placed'}`);
}
function cancelTyped(date, blockId) {
  const t = E.dayPlanFor(st, date, blockId); if (!t) return;
  E.setDayPlan(st, date, blockId, ''); E.setMore(st, date, blockId, null, '');
  closeSheet(); save(`Cancelled “${t}”`);
}
function cancelLesson(date, blockId, lessonId) {
  const l = st.lessons[lessonId]; if (!l) return;
  E.cancelLesson(st, date, blockId, lessonId);
  closeSheet(); save(`Cancelled “${l.title}”`);
}

// Free a class period for one day: a timetable block becomes "<class> moved", a one-day block is removed.
function freePeriod(S, date, blockId) {
  const cur = E.blocksFor(S, date).find(b => b.id === blockId); if (!cur) return;
  E.clearMark(S, date, blockId);
  if (cur.oneOff) return E.removeOneOff(S, date, blockId);
  (S.overrides[date] ||= {})[blockId] = '@other';
  if (cur.classId) (S.dayNotes[date] ||= {})[blockId] = { ...(S.dayNotes[date]?.[blockId] || {}), label: `${E.className(S, cur.classId)} moved` };
}
function landedMsg(lessonId, classId, to) {
  const l = st.lessons[lessonId];
  const w = l ? E.plan(st, today()).when[lessonId] : E.nextClassDate(st, classId, today());
  const msg = l ? `“${l.title}” is now ${w ? E.fmtDate(w) : 'not placed yet'}.` : `Moved. Next ${E.className(st, classId)} class: ${w ? E.fmtDate(w) : 'none'}.`;
  return to && w && to > w ? `${msg} To push it further, move it again from there.` : msg;
}
function moveTo(date, blockId, lessonId, to) {
  const cur = E.blocksFor(st, date).find(b => b.id === blockId);
  if (!cur?.classId || !to || to === date) return;
  if (to < today()) return toast('That day has already passed.');
  if (!E.blocksFor(st, to).length) return toast(`${E.noSchoolLabel(st, to) || 'No timetable'} on ${E.fmtDate(to)}.`);
  const next = E.nextClassDate(st, cur.classId, date);
  const has = E.blocksFor(st, to).some(b => b.classId === cur.classId);
  if (to > date && (has || (next && to >= next))) {
    freePeriod(st, date, blockId); closeSheet(); save(landedMsg(lessonId, cur.classId, to)); return;
  }
  addSheet({ date: to, what: cur.classId, time: cur.time, free: { date, block: blockId } });
}

// A block added for one day: remove it (and put back what it replaced), or edit its lesson.
function oneOffSheet(cur, date, lessonId) {
  const l = st.lessons[lessonId];
  const what = cur.classId ? E.className(st, cur.classId) : E.blockName(cur);
  openSheet(`<h2>${esc(E.fmtDate(date, true))} · ${esc(cur.time)}</h2>
    <p class="muted" style="margin-top:0">${esc(what)}, ${cur.joined ? 'periods joined into one' : 'added'} for this day only.</p>
    ${cur.classId && date >= today() ? planBox(cur, date, l) : ''}
    ${cur.classId ? moreBox(date, cur.id, l?.id, date >= today()) : ''}
    ${periodButtons(cur, date, l)}
    ${cur.classId ? remindersFold(date, cur.id) : ''}
    <div class="actions"><button class="btn full" data-act="closeSheet">Close</button></div>`);
}

// ---------------- adding a class or event for one day ----------------
let add = null;
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const fromHHMM = v => { const [h, m] = String(v).split(':').map(Number); return h * 60 + (m || 0); };
function addTime() {
  if (!add.start) return '';
  const s = E.clock(fromHHMM(add.start));
  return add.end ? `${s}–${E.clock(fromHHMM(add.end))}` : s;
}
// The blocks it takes the place of: the ones ticked, or until then every block its time overlaps.
function addReplaces() {
  if (add.replaces) return new Set(add.replaces);
  const t = addTime(); if (!t || !add.date) return new Set();
  return new Set(E.blocksFor(st, add.date).filter(b => !b.oneOff && E.overlaps(t, b.time)).map(b => b.id));
}
function applyAdd(S) {
  const reps = [...addReplaces()];
  const free = add.free && add.freeOn && !(add.free.date === add.date && reps.includes(add.free.block)) ? add.free : null;
  if (free) freePeriod(S, free.date, free.block);
  const data = add.what.startsWith('@') ? { kind: add.what.slice(1), label: add.label.trim() } : { classId: add.what };
  return E.addOneOff(S, add.date, { ...data, time: addTime() }, reps);
}
// What the change does to lessons, worked out on a copy: [text lines].
function addEffects() {
  if (!add.what || !add.start || !add.date || !E.blocksFor(st, add.date).length) return [];
  const t = today();
  const before = E.plan(st, t);
  const sim = structuredClone(st);
  const x = applyAdd(sim);
  const after = E.plan(sim, t);
  const lines = [];
  const lessonAt = (d, id) => (before.days[d] || []).find(e => e.block.id === id);
  const off = [...addReplaces()].map(id => [add.date, id]);
  if (add.free && add.freeOn) off.push([add.free.date, add.free.block]);
  for (const [d, id] of off) {
    const e = lessonAt(d, id); if (!e?.lessonId) continue;
    const w = after.when[e.lessonId];
    lines.push(`${E.className(st, e.classId)}: “${st.lessons[e.lessonId].title}” moves to ${w ? E.fmtDate(w) : 'later'}`);
  }
  const ne = (after.days[add.date] || []).find(e => e.block.id === x.id);
  if (ne?.lessonId) lines.push(`${E.className(st, ne.classId)}: “${st.lessons[ne.lessonId].title}” on ${E.fmtDate(add.date)}`);
  return lines;
}
function addSheet(o = {}) {
  const [s, e] = o.time ? E.timeRange(o.time) : [9999, null];
  add = { date: o.date || ui.date, what: o.what || '', start: s !== 9999 ? hhmm(s) : '', end: e != null ? hhmm(e) : '', label: '', free: o.free || null, freeOn: !!o.free, replaces: null };
  const opt = (v, t) => `<option value="${v}" ${add.what === v ? 'selected' : ''}>${esc(t)}</option>`;
  openSheet(`<h2>Add for one day</h2>
    <p class="small muted" style="margin-top:0">A class or event that isn't on your usual timetable, like gym moved to the end of the day.</p>
    <label class="field">Day<input type="date" id="adDate" min="${today()}" value="${esc(add.date)}" data-chg="addField"></label>
    <div class="row"><label class="field grow">From<input type="time" id="adStart" value="${esc(add.start)}" data-chg="addField"></label>
      <label class="field grow">To<input type="time" id="adEnd" value="${esc(add.end)}" data-chg="addField"></label></div>
    <label class="field">What<select id="adWhat" data-chg="addField"><option value="">Choose…</option>
      <optgroup label="Classes">${st.classes.map(c => opt(c.id, `${c.subject} ${c.section}`)).join('')}</optgroup>
      ${opt('@other', 'Other (assembly, trip, activity)')}${opt('@prep', 'Prep')}</select></label>
    <div id="adDyn">${addDyn()}</div>
    <div class="actions"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="addSave">Add</button></div>`);
}
// The parts that change as the day, time or class change.
function addDyn() {
  const closed = add.date && !E.blocksFor(st, add.date).length;
  if (closed) return `<div class="banner warn">${esc(E.noSchoolLabel(st, add.date) || 'No timetable')} on ${esc(E.fmtDate(add.date))}.</div>`;
  const blocks = add.date ? E.blocksFor(st, add.date).filter(b => !b.oneOff) : [];
  const reps = addReplaces();
  const free = add.free && E.blocksFor(st, add.free.date).find(b => b.id === add.free.block);
  const name = b => b.classId ? E.className(st, b.classId) : E.blockName(b, st.dayNotes[add.date]?.[b.id]);
  const fx = addEffects();
  return `${add.what.startsWith('@') ? `<label class="field">Name (optional)<input id="adLabel" value="${esc(add.label)}" placeholder="${add.what === '@prep' ? 'Prep' : 'Assembly, field trip…'}" data-chg="addLabel"></label>` : ''}
    ${blocks.length ? `<div class="section-title">It takes the place of</div>
      ${blocks.map(b => `<label class="check"><input type="checkbox" class="adRep" value="${b.id}" ${reps.has(b.id) ? 'checked' : ''} data-chg="addRep"> <span class="time">${esc(b.time)}</span> ${esc(name(b))}</label>`).join('')}
      <p class="small muted">Untick everything to add it alongside the usual blocks.</p>` : ''}
    ${free ? `<label class="check"><input type="checkbox" id="adFree" ${add.freeOn ? 'checked' : ''} data-chg="addFree"> Take ${esc(E.className(st, free.classId))} off ${esc(E.fmtDate(add.free.date))} (${esc(free.time)})</label>` : ''}
    ${fx.length ? `<div class="banner info">${fx.map(esc).join('<br>')}</div>` : ''}`;
}
function addRefresh() { const box = $('#adDyn'); if (box) box.innerHTML = addDyn(); }

function setDayNote(date, blockId, label, notes) {
  label = String(label || '').trim(); notes = String(notes || '').trim();
  const day = st.dayNotes[date] || {};
  if (label || notes) day[blockId] = { ...(label ? { label } : {}), ...(notes ? { notes } : {}) };
  else delete day[blockId];
  if (Object.keys(day).length) st.dayNotes[date] = day; else delete st.dayNotes[date];
}

// Notes on a Prep, Other or Break block. Other shows the notes for this day only first (an assembly
// is usually one day); Prep shows the notes for every week first. Both boxes are always there.
function slotSheet(blockId, date) {
  const base = (st.timetable[E.dayKey(st, date)] || []).find(b => b.id === blockId);
  const cur = E.blocksFor(st, date).find(b => b.id === blockId);
  if (!base || !cur) return;
  const kind = E.kindOf(cur), dn = st.dayNotes[date]?.[blockId] || {};
  const weeklyOk = !base.classId && E.kindOf(base) === kind; // a class turned into Other for one day has no weekly notes
  const dayShort = E.fmtDate(date);
  const nameLab = kind === 'other' ? `What is it on ${esc(dayShort)}? It shows as the title, like a lesson`
    : kind === 'prep' ? `What's on in this Prep on ${esc(dayShort)}? It shows as the title, like a lesson` : `Name for ${esc(dayShort)} only (optional)`;
  const daily = `<label class="field">${nameLab}<input id="snName" enterkeyhint="done" value="${esc(dn.label || '')}" placeholder="${kind === 'other' ? 'Class Celebration, Assembly, Terry Fox Run' : kind === 'prep' ? 'Meeting with Sahana, IEP meeting, marking' : esc(E.blockName(cur))}"></label>
    <label class="field">Notes for ${esc(dayShort)} only<textarea id="snDaily" rows="3" placeholder="${kind === 'other' ? 'Gym at 10:00. Bring the class at 9:55.' : 'Call the bus company.'}">${esc(dn.notes || '')}</textarea></label>`;
  const weekly = weeklyOk ? `<label class="field">Notes for every ${esc(E.dayName(st, E.dayKey(st, date)))}<textarea id="snWeekly" rows="3" placeholder="${kind === 'prep' ? 'Photocopying, marking, email parents.' : 'Room, who to see, what to bring.'}">${esc(base.notes || '')}</textarea></label>` : '';
  const every = E.dayName(st, E.dayKey(st, date));
  const dd = st.dutyDay?.[date]?.[blockId] || {};
  const duty = `<label class="field">Duty every ${esc(every)} (optional)<input id="snDuty" ${kind === 'break' ? 'data-first' : ''} value="${esc(base.duty || '')}" placeholder="Yard duty, Hall duty" enterkeyhint="done"></label>
    <p class="small muted" style="margin:-4px 0 10px">Shows as Duty on every ${esc(every)}, and in supply plans so the supply teacher covers it.</p>
    ${base.duty ? `<label class="check"><input type="checkbox" id="snDutyOff" ${dd.off ? 'checked' : ''}> No duty on ${esc(dayShort)} (swapped or cancelled)</label>
    <label class="field">Note (optional)<input id="snDutyNote" value="${esc(dd.note || '')}" placeholder="Swapped with Ms. Kirkby" enterkeyhint="done"></label>`
    : `<label class="field">Duty on ${esc(dayShort)} only (a swap)<input id="snDutyDay" value="${esc(dd.duty || '')}" placeholder="Yard duty" enterkeyhint="done"></label>`}`;
  openSheet(`<h2>${esc(E.fmtDate(date, true))} · ${esc(cur.time)}</h2>
    <p class="muted" style="margin-top:0">${esc(E.blockName(cur, dn))}${cur.changed ? ' (changed for this day)' : ''}</p>
    <form data-form="slotQuick" data-block="${blockId}" data-date="${date}">${kind === 'break' && !base.classId ? duty + daily + weekly : daily + weekly + (base.classId ? '' : duty)}
    <div class="actions"><button class="btn primary">Save</button>
      <button type="button" class="btn" data-act="closeSheet">Cancel</button></div></form>
    <div class="actions"><button type="button" class="btn full rs-open" data-act="reschedule" data-block="${blockId}" data-date="${date}" data-lesson="">📅 Reschedule…</button></div>`);
}

function unitSheet(si) {
  const c = E.getClass(st, ui.cls);
  const seg = E.segments(st, c.id)[si]; if (!seg) return;
  const u = st.units[seg.unitId];
  const others = st.classes.filter(x => x.id !== c.id);
  const fromSheet = seg.ids.some(id => st.lessons[id]?.srcKey?.startsWith('sheet:'));
  const first = E.firstPendingInSegment(st, seg);
  const dateBox = first ? startDateBox(first, 'uStartOn') : '';
  if (fromSheet) return openSheet(`<h2>${esc(niceName(u?.title) || 'Lessons')}</h2>${dateBox}<p>This unit comes from your Google Sheet, so rename, reorder or delete it there and tap ↻ Sheet.</p>
    <div class="actions"><button class="btn full" data-act="closeSheet">Close</button></div>`);
  openSheet(`<h2>${esc(niceName(u?.title) || 'Lessons')}</h2><p class="small muted">${seg.ids.length} lessons in ${esc(c.subject)} ${esc(c.section)}</p>
    ${dateBox}
    ${u ? `<div class="section-title">Name and order</div><label class="field">Unit name<input id="uTitle" value="${esc(u.title)}"></label>` : ''}
    <div class="actions">
      ${u ? '<button class="btn primary full" data-act="uRename">Save name</button>' : ''}
      <button class="btn" data-act="uMove" data-seg="${si}" data-dir="-1">↑ Teach earlier</button>
      <button class="btn" data-act="uMove" data-seg="${si}" data-dir="1">↓ Teach later</button>
      ${others.length ? `<select class="input full" data-chg="uCopy" data-seg="${si}"><option value="">Copy whole unit to another class…</option>${others.map(o => `<option value="${o.id}">${esc(o.subject)} ${esc(o.section)}</option>`).join('')}</select>` : ''}
      <button class="btn danger full" data-act="uDelete" data-seg="${si}">Delete unit and its lessons</button></div>`);
  sheet().dataset.unit = seg.unitId || '';
}

function copyDaySheet() {
  const wd = ui.setupDay;
  const nDays = st.cycle.on ? Number(st.cycle.length) || 5 : 5;
  openSheet(`<h2>Copy ${esc(E.dayName(st, wd))}'s blocks to…</h2>
    ${Array.from({ length: nDays }, (_, i) => i + 1).filter(d => d !== wd).map(d => `<label class="check"><input type="checkbox" class="cdDay" value="${d}"> ${esc(E.dayName(st, d))}</label>`).join('')}
    <p class="small muted">This replaces those days' blocks.</p>
    <div class="actions"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="doCopyDay">Copy</button></div>`);
}

// ---------------- timetable import ----------------
const tt = { parsed: null, names: {} };
function timetableSheet() {
  const t = today();
  openSheet(`<h2>Import timetable</h2>
    <p class="small muted">Copy your timetable table out of Word or Google Docs and paste it here, or choose the file.
    Columns are Day 1, Day 2… (or Mon–Fri). Blank cells join the period above, like merged cells.</p>
    <button class="btn sm" data-act="ttMine">Use my 2026–27 timetable</button>
    <label class="field">Timetable<textarea id="ttText" rows="7" placeholder="| | Day 1 | Day 2 | …&#10;| Period 1 9:00 - 9:40am | Science 8A | Science 8B | …"></textarea></label>
    <label class="btn sm">Or choose a file (.txt, .csv)<input type="file" accept=".txt,.csv,.tsv,.md" hidden id="ttFile"></label>
    <div id="ttNames"></div>
    <label class="check"><input type="checkbox" id="ttCal" checked> Add the ${esc(T.YRDSB_ELEM_2026_27.name)} (PA days, holidays and breaks)</label>
    <div id="ttDay" class="row wrap"></div>
    <div id="ttPreview" class="small" style="margin:8px 0"></div>
    <p class="small muted">This replaces the blocks on each day of your timetable. Your lessons and ticks stay.</p>
    <div class="actions"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="ttApply">Use this timetable</button></div>`);
  const ta = $('#ttText');
  ta.addEventListener('paste', onTimetablePaste);
  ta.addEventListener('input', ttPreview);
  $('#ttCal').addEventListener('change', ttPreview);
  $('#ttFile').addEventListener('change', async ev => { const f = ev.target.files[0]; if (!f) return; ta.value = await f.text(); ttPreview(); });
  tt.parsed = null; tt.names = {}; tt.dayTouched = false;
  ttPreview();
}
// The no-school days the import would use, and the next school day with its cycle day.
function ttDates() {
  const cal = $('#ttCal')?.checked ? T.YRDSB_ELEM_2026_27 : null;
  const ns = cal ? T.mergedNoSchool(st.noSchool, cal.noSchool) : st.noSchool;
  const when = T.nextSchoolDay(today(), ns);
  const n = tt.parsed?.nDays || 5;
  const guess = cal && when >= cal.firstDay ? T.cycleDayFrom(cal.firstDay, when, ns, n) : (st.cycle.on ? E.dayKey(st, when) : null);
  return { ns, when, guess: guess || 1 };
}
function ttPreview() {
  const text = $('#ttText').value;
  const p = tt.parsed = text.trim() ? T.parseTimetable(text) : null;
  const guessNames = p ? T.namesToMap(st, p) : {};
  for (const k of Object.keys(guessNames)) if (!(k in tt.names)) tt.names[k] = guessNames[k];
  const secs = [...new Set(st.classes.map(c => c.section))];
  $('#ttNames').innerHTML = Object.keys(guessNames).length ? `<p class="small muted">Names in the cells, and which class each one means:</p>` +
    Object.keys(guessNames).map(n => `<div class="row" style="margin-bottom:6px"><span class="grow">${esc(n.replace(/\b\w/g, c => c.toUpperCase()))}</span>
      <select class="input" style="width:auto" data-name="${esc(n)}">${secs.map(s => `<option ${s === tt.names[n] ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>`).join('') : '';
  $('#ttNames').querySelectorAll('select').forEach(sel => sel.addEventListener('change', () => { tt.names[sel.dataset.name] = sel.value; ttPreview(); }));
  const { when, guess } = ttDates();
  const n = p?.nDays || 5;
  const cur = Number($('#ttDaySel')?.value) || null;
  $('#ttDay').innerHTML = n > 1 ? `<span>${when === today() ? 'Today' : esc(E.fmtDate(when))} is</span>
    <select class="input" style="width:auto" id="ttDaySel">${Array.from({ length: n }, (_, i) => i + 1).map(k => `<option value="${k}" ${k === (cur && tt.dayTouched ? cur : guess) ? 'selected' : ''}>Day ${k}</option>`).join('')}</select>` : '';
  $('#ttDaySel')?.addEventListener('change', () => { tt.dayTouched = true; });
  if (!p) { $('#ttPreview').innerHTML = ''; return; }
  const { days, problems } = T.toBlocks(st, p, tt.names);
  const all = [...p.problems, ...problems.map(c => `No class for “${c}”. It will show as a label.`)];
  $('#ttPreview').innerHTML = (all.length ? `<div class="banner warn">${all.map(esc).join('<br>')}</div>` : '') +
    Array.from({ length: p.nDays }, (_, i) => i + 1).map(d => `<b>Day ${d}</b><table class="mini">${(days[d] || []).map(b =>
      `<tr><td class="time" style="width:90px">${esc(b.time)}</td><td>${b.classId ? chip(b.classId) : `<span class="muted">${esc(b.label)}${E.KINDS[b.kind] && E.KINDS[b.kind] !== b.label ? ` <span class="small">(${E.KINDS[b.kind]})</span>` : ''}</span>`}</td></tr>`).join('')}</table>`).join('');
}
function applyImportedTimetable() {
  const p = tt.parsed;
  if (!p || p.problems.length) return toast(p ? p.problems[0] : 'Paste your timetable first.');
  const { days } = T.toBlocks(st, p, tt.names);
  const cal = $('#ttCal').checked ? T.YRDSB_ELEM_2026_27 : null;
  const { when } = ttDates();
  const day = Number($('#ttDaySel')?.value) || 1;
  T.applyTimetable(st, days, { nDays: p.nDays, noSchool: cal ? cal.noSchool : null, anchorDate: p.nDays > 1 ? when : null, anchorDay: day });
  ui.setupDay = 1; closeSheet();
  save(`Timetable loaded. ${when === today() ? 'Today' : E.fmtDate(when)} is Day ${day}.`);
}
// Copied tables keep merged cells as rowspan: write them out as tab rows with the merged cells blank.
function onTimetablePaste(ev) {
  const html = ev.clipboardData?.getData('text/html');
  if (!html || !/<table/i.test(html)) return;
  ev.preventDefault();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const grid = []; const cellText = el => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').replace(/\t/g, ' ').trim();
  doc.querySelectorAll('tr').forEach((tr, r) => {
    grid[r] = grid[r] || []; let c = 0;
    for (const td of tr.children) {
      while (grid[r][c] !== undefined) c++;
      const rs = Number(td.getAttribute('rowspan')) || 1, cs = Number(td.getAttribute('colspan')) || 1;
      for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) {
        grid[r + i] = grid[r + i] || [];
        grid[r + i][c + j] = i === 0 && j === 0 ? cellText(td) : '';
      }
      c += cs;
    }
  });
  const text = grid.map(row => Array.from(row, x => x ?? '').join('\t')).filter(l => l.replace(/\t/g, '').trim()).join('\n');
  const ta = ev.target; ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end'); ttPreview();
}

// ---------------- supply ----------------
// The rolling link (Setup, live link): today and the next school days.
function supplySnapshot() {
  return D.supplySnapshot(st, E.nextSchoolDays(st, today(), Number(st.supply.days) || 3, true));
}
const liveSnapshot = () => D.liveSnapshot(st, today(), Number(st.supply.days) || 3);
function supplyDates() {
  return E.nextSchoolDays(st, ui.supplyDate || ui.date, Number(ui.supplyDays) || 1, true);
}
// One tap from Today: the supply plan for the day you're looking at, with notes for that day.
function supplySheet(date) {
  if (date) ui.supplyDate = date < today() ? today() : date;
  const dates = supplyDates();
  const pl = E.plan(st, today());
  const days = dates.map(d => ({ d, e: D.dayEntries(st, d, pl) }));
  const classes = days.flatMap(x => x.e.filter(e => e.kind === 'class'));
  const missing = classes.filter(e => !e.typed && (!e.lesson || !(e.lesson.parts.steps || e.lesson.parts.flow || e.lesson.parts.other)));
  openSheet(`<h2>Supply plan</h2>
    <div class="row wrap"><label class="field grow" style="margin:0">Starting
      <input type="date" id="spDate" value="${esc(ui.supplyDate)}" min="${today()}" data-chg="spDate"></label>
      <label class="field" style="margin:0;width:110px">School days<select data-chg="spDays">${[1, 2, 3, 5].map(n => `<option ${n == ui.supplyDays ? 'selected' : ''}>${n}</option>`).join('')}</select></label></div>
    ${dates.length ? `<p class="small muted">${dates.map(d => esc(E.fmtDate(d))).join(', ')}: ${classes.length} class${classes.length === 1 ? '' : 'es'}, with times, steps, materials, files and your notes for Prep, Other and Break blocks.</p>` : '<div class="banner warn">No school days from that date.</div>'}
    ${missing.length ? `<div class="banner warn">No steps yet for ${missing.map(e => `${esc(e.cls)} (${esc(e.lesson ? e.lesson.title : e.empty)})`).join(', ')}. Add full instructions to the lesson, or a note below.</div>` : ''}
    ${dates.map(d => `<label class="field">Notes for ${esc(E.fmtDate(d))} (duties, where to be, who to ask)
      <textarea rows="2" data-chg="spDayNote" data-date="${d}" placeholder="Yard duty at lunch, east doors. Ask Mrs. Kirkby next door if you need anything.">${esc(st.supply.dayNotes[d] || '')}</textarea></label>`).join('')}
    <label class="field">General notes for every supply day (routines, where things are)
      <textarea rows="3" data-chg="supplyNotes" placeholder="Attendance on the board account. Science bins are in the back cupboard…">${esc(st.supply.notes)}</textarea></label>
    <p class="small muted">Weekly duties can live in a Break block's notes (tap + Note on it in Today), so they show up every time. No student names here.</p>
    <div class="actions">
      <button class="btn primary full" data-act="spShare" ${dates.length ? '' : 'disabled'}>📤 Share with supply</button>
      <button class="btn full" data-act="spPage" ${dates.length ? '' : 'disabled'}>🖨 Print, one page a day${S.currentUser() ? ', with QR code' : ''}</button>
      <button class="btn" data-act="spCopy" ${dates.length ? '' : 'disabled'}>Copy as text</button>
      <button class="btn" data-act="spOpen" ${dates.length ? '' : 'disabled'}>Open the plan</button>
      <button class="btn ghost full" data-act="closeSheet">Done</button>
    </div>
    <p class="small muted">${S.currentUser() ? 'Share gives you a link to text or email and a QR code to scan. Both follow your changes until that day starts. Anyone who has the link can open it.' : 'Sign in to sync (Settings) to get a short link and a QR code that follow your changes.'}</p>`);
}

// ---------------- the printed supply plan: one page a day ----------------
// Everything a supply teacher needs at a glance. The QR code opens the full plan (all steps, files).
async function supplyPage() {
  const dates = supplyDates(); if (!dates.length) return;
  const page = ui.supplyPage = { dates, qr: '', busy: !!S.currentUser(), err: '' };
  closeSheet(); render(); window.scrollTo(0, 0);
  if (!page.busy) return;
  try {
    page.url = await printShare(dates);
    page.qr = qrSvg(page.url);
  } catch (e) { console.error(e); page.err = 'The QR code couldn’t be made. Check the internet connection and try again, or print without it.'; }
  page.busy = false;
  if (ui.supplyPage === page) render();
}
// One short link for the chosen days, the same one the printed QR code opens. It follows the plan until the
// first day starts and stops working about a week after the last (needs sync).
const shareUrl = id => `${location.origin}${location.pathname}?s=${id}`;
async function printShare(dates) {
  const prints = { ...(st.supply.prints || {}) }, key = dates.join(',');
  const fresh = !prints[key];
  const p = prints[key] ||= { id: E.uid() + E.uid(), dates };
  await Promise.race([S.publishShare(p.id, D.supplySnapshot(st, dates)), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 10000))]);
  if (fresh) { st.supply.prints = prints; st.updatedAt = Date.now(); saveLocal(); remember(); syncOut(); }
  return shareUrl(p.id);
}
// 📤 Share with supply: one place with the link to copy or send, and its QR code to scan.
let shareSeq = 0;
async function shareWithSupply() {
  const dates = supplyDates(); if (!dates.length) return;
  const days = dates.map(d => E.fmtDate(d)).join(', '), seq = ++shareSeq;
  if (!S.currentUser()) return showShare({ url: await supplyUrl(D.supplySnapshot(st, dates)), days, live: false });
  openSheet(`<h2>Share with the supply teacher</h2><p class="muted">Making the link for ${esc(days)}…</p>`);
  try {
    const url = await printShare(dates);
    if (seq === shareSeq && sheet().open) showShare({ url, days, live: true });
  } catch (e) {
    console.error(e);
    if (seq === shareSeq && sheet().open) openSheet(`<h2>Share with the supply teacher</h2>
      <div class="banner bad">The link couldn’t be made. Check the internet connection and try again.</div>
      <div class="actions"><button class="btn primary full" data-act="spShare">Try again</button>
      <button class="btn full" data-act="spCopy">Copy the plan as text instead</button>
      <button class="btn ghost full" data-act="closeSheet">Close</button></div>`);
  }
}
function showShare({ url, days, live }) {
  ui.share = { url, days };
  const qr = live ? qrSvg(url) : '';
  openSheet(`<h2>Share with the supply teacher</h2>
    <p class="small muted">${esc(days)}</p>
    ${qr ? `<div class="share-qr">${qr}<span>They can scan this with a phone camera.</span></div>` : ''}
    <label class="field">Link<input class="input" id="shareUrl" readonly value="${esc(url)}"></label>
    <div class="actions">
      <button class="btn primary full" data-act="shareCopy">Copy link</button>
      ${navigator.share ? '<button class="btn full" data-act="shareSend">Send in a text or email…</button>' : ''}
      <button class="btn full" data-act="spPage">🖨 Print, one page a day${live ? ', with this QR code' : ''}</button>
      <button class="btn ghost full" data-act="closeSheet">Done</button>
    </div>
    <p class="small muted">${live ? 'The link and QR code follow your changes until that day starts, and stop working about a week after. Anyone who has the link can open it, so keep student names out.' : 'This link holds the plan as it is now, so make a new one if plans change. Sign in to sync (Settings) for a short link and a QR code that follow your changes.'}</p>`);
}
// Codes for days more than a week ago stop working: checked each time the app opens signed in.
async function dropOldPrints() {
  const old = Object.entries(st.supply.prints || {}).filter(([, p]) => p.dates[p.dates.length - 1] < E.addDays(today(), -7));
  for (const [k, p] of old) {
    try { await S.deleteShare(p.id); } catch (e) { console.error(e); continue; } // tried again next time
    delete st.supply.prints[k]; st.updatedAt = Date.now(); saveLocal(); remember(); syncOut();
  }
}
function viewSupplyPage() {
  const { dates, qr, url, busy, err } = ui.supplyPage, snap = D.supplySnapshot(st, dates);
  const line = (lab, v) => v ? `<div><b>${lab}</b> ${esc(v)}</div>` : '';
  const row = b => {
    const time = `<td class="sp1-time">${esc(b.time)}</td>`;
    if (b.kind !== 'class') return `<tr class="sp1-slot">${time}<td><b>${esc(b.duty ? `Duty: ${b.duty}` : b.label)}</b>${b.duty ? ` (${esc(b.label)})` : ''}${b.notes ? ` · ${esc(b.notes)}` : ''}</td></tr>`;
    const p = D.lessonParts(b.details), steps = p.steps || p.flow || p.other;
    return `<tr>${time}<td><div class="sp1-cls" style="--c:${ink(b.color)}">${esc(b.cls)}</div><b>${esc(b.title)}</b>${b.note ? ` · ${esc(b.note)}` : ''}
      ${line('Materials:', p.prep)}${steps ? `<div class="sp1-steps">${esc(steps)}</div>` : ''}${line('Exit ticket:', p.exit)}${line('Note:', p.note)}${b.more ? `<div class="sp1-steps">${esc(b.more)}</div>` : ''}</td></tr>`;
  };
  return `<div class="row noprint" style="margin-bottom:8px"><button class="btn sm" data-act="spPageClose">‹ Back</button><span class="grow small muted">${busy ? 'Making the QR code…' : ''}</span>
      <button class="btn primary sm" onclick="print()" ${busy ? 'disabled' : ''}>🖨 Print</button></div>
    ${err ? `<div class="banner bad noprint row"><span class="grow">${esc(err)}</span><button class="btn sm" data-act="spPage">Try again</button></div>` : ''}
    <div class="ws-wrap">${snap.days.map(d => `<section class="sp1 paper"><header><div class="grow"><h2>Supply plan · Grade 8</h2>
      <div class="sp1-date">${esc(E.fmtDate(d.date, true))}${d.cycle && d.dayKey ? ` · Day ${esc(d.dayKey)}` : ''}</div>
      ${d.note ? `<div class="sp1-note"><b>Today:</b> ${esc(d.note)}</div>` : ''}${snap.notes ? `<div class="sp1-note"><b>Every day:</b> ${esc(snap.notes)}</div>` : ''}</div>
      ${qr ? `<div class="sp1-qr">${qr}<span>Plans can change. Scan for the latest, with all steps and files.</span><span class="sp1-url">${esc(url)}</span></div>` : ''}</header>
      <table>${d.blocks.map(row).join('')}</table><p class="sp1-cut" hidden>${qr ? 'Some text is shortened to fit. Scan the code for all of it.' : 'Some text is shortened to fit this page.'}</p></section>`).join('')}</div>`;
}
// Make each day fit one letter page: smaller type first, then fewer lines of steps and notes.
const FITS = [[13, 0], [12, 0], [11, 0], [11, 8], [10.5, 5], [10, 4], [10, 3], [9.5, 2], [9, 1]];
function fitSupplyPages() {
  document.querySelectorAll('.sp1').forEach(p => {
    for (const [size, lines] of FITS) {
      p.style.setProperty('--fs', size + 'px'); p.style.setProperty('--lines', lines || 'none');
      p.querySelector('.sp1-cut').hidden = ![...p.querySelectorAll('.sp1-steps, .sp1-note')].some(x => x.scrollHeight > x.clientHeight + 1);
      if (p.scrollHeight <= 960) break;
    }
  });
}
async function supplyUrl(snap) { return `${location.origin}${location.pathname}#supply=${await encodeSnap(snap)}`; }
function liveUrl() { return `${location.origin}${location.pathname}?s=${st.supply.shareId}`; }
function b64url(buf) { let s = ''; new Uint8Array(buf).forEach(b => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64url(s) { const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(bin, c => c.charCodeAt(0)); }
async function encodeSnap(obj) {
  const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return b64url(await new Response(stream).arrayBuffer());
}
async function decodeSnap(s) {
  const stream = new Blob([unb64url(s)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return JSON.parse(await new Response(stream).text());
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
async function makeSupplyLink(snap) {
  let url;
  if (snap) url = await supplyUrl(snap);
  else if (st.supply.live && st.supply.shareId && S.currentUser()) {
    await S.publishShare(st.supply.shareId, liveSnapshot());
    url = liveUrl();
  } else {
    url = await supplyUrl(supplySnapshot());
  }
  if (navigator.share && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
    try { await navigator.share({ title: 'Supply plan', url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (await copyText(url)) toast('Supply link copied. Paste it into an email or the supply request.');
  else openSheet(`<h2>Supply link</h2><textarea class="input" rows="5" readonly>${esc(url)}</textarea><div class="actions"><button class="btn full" data-act="closeSheet">Close</button></div>`);
}

function renderSupply(snap) {
  document.body.classList.add('supply');
  $('#tabs').hidden = true;
  const allOpen = !ui.open.has('closed');
  $('#top').innerHTML = `<h1>Supply plan · Grade 8</h1><button data-act="expandAll">${allOpen ? 'Collapse' : 'Expand'}</button><button data-act="supplyCopyText">Copy</button><button onclick="print()">Print</button>`;
  if (!snap) { $('#main').innerHTML = '<div class="empty">This supply plan link is not available. Please ask the teacher for a new one.</div>'; return; }
  if (snap.ended) { $('#main').innerHTML = '<div class="empty">This supply plan has no more days in it. Please ask the teacher to open the app, which updates this link.</div>'; return; }
  let html = `<p class="small muted">Read-only · prepared ${esc(new Date(snap.made).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }))} · file links may need a board sign-in</p>`;
  if (snap.notes) html += `<div class="card"><h3>Notes</h3><div class="notes">${esc(snap.notes)}</div></div>`;
  snap.days.forEach((d, di) => {
    html += `<div class="day-head"><b>${esc(E.fmtDate(d.date, true))}${d.cycle && d.dayKey ? ` · Day ${esc(d.dayKey)}` : ''}</b></div>`;
    if (d.note) html += `<div class="banner info"><b>Today:</b> ${esc(d.note)}</div>`;
    d.blocks.forEach((b, bi) => {
      if (!b.cls && (b.label || b.kind)) { // Prep, Other or Break
        const kind = b.kind || 'break';
        if (b.duty) {
          html += `<div class="card duty-card"><div class="row"><span class="time">${esc(b.time)}</span>${dutyChip}<span class="small muted">${esc(b.label)}</span></div><div class="lesson-title">${esc(b.duty)}</div>${b.notes ? `<div class="note">${esc(b.notes)}</div>` : ''}</div>`;
          return;
        }
        if (titled(kind)) {
          html += `<div class="card ${kind}-card"><div class="row"><span class="time">${esc(b.time)}</span>${kindChip(kind)}</div>${kindTitle(kind, b.label) ? `<div class="lesson-title">${esc(b.label)}</div>` : ''}${b.notes ? `<div class="note">${esc(b.notes)}</div>` : ''}</div>`;
          return;
        }
        html += b.notes
          ? `<div class="slot kind-${esc(kind)}"><div class="row"><span class="time">${esc(b.time)}</span><span class="slot-name">${esc(b.label)}</span></div>${b.notes ? `<div class="note">${esc(b.notes)}</div>` : ''}</div>`
          : `<div class="break"><span class="time">${esc(b.time)}</span><span>${esc(b.label)}</span></div>`;
        return;
      }
      const key = `s${di}-${bi}`; const open = allOpen ? !ui.open.has(key) : ui.open.has(key);
      const p = D.lessonParts(b.details);
      const links = (b.links || []).filter(k => E.safeUrl(k.url));
      const more = p.steps || p.flow || p.goal || p.exit || p.note || p.other || p.key || links.length || b.more;
      html += `<div class="card"><div class="row"><span class="time">${esc(b.time)}</span><span class="chip" style="background:${ink(b.color)}">${esc(b.cls)}</span></div>
        <div class="lesson-title">${esc(b.title)}</div>${b.unit ? `<div class="unit-name">${esc(b.unit)}</div>` : ''}
        ${b.note ? `<div class="note">${esc(b.note)}</div>` : ''}
        ${p.prep ? `<div class="sp-mat"><b>Materials:</b> ${esc(p.prep)}</div>` : ''}
        ${more ? `<button class="btn ghost sm noprint" data-act="toggle" data-key="${key}">${open ? 'Hide steps' : 'Steps and files'} ${open ? '▴' : '▾'}</button>` : ''}
        <div class="sp-more" ${open ? '' : 'hidden'}>
          ${p.goal ? `<div class="sp-row"><b>Goal:</b> ${esc(p.goal)}</div>` : ''}
          ${p.steps ? `<div class="sp-row"><b>Steps</b><div class="details">${detailsHtml(p.steps)}</div></div>` : p.flow ? `<div class="sp-row"><b>Flow:</b> ${esc(p.flow)}</div>` : ''}
          ${p.exit ? `<div class="sp-row"><b>Exit ticket:</b> ${esc(p.exit)}</div>` : ''}
          ${p.key ? `<div class="sp-row"><b>Key ideas:</b> ${esc(p.key)}</div>` : ''}
          ${p.note ? `<div class="sp-row"><b>Note:</b> ${esc(p.note)}</div>` : ''}
          ${p.files ? `<div class="sp-row"><b>Files:</b> ${esc(p.files)}</div>` : ''}
          ${p.other ? `<div class="details">${detailsHtml(p.other)}</div>` : ''}
          ${b.more ? `<div class="sp-row"><b>More notes</b><div class="more-view">${linkify(b.more)}</div></div>` : ''}
          ${linksHtml(links)}</div></div>`;
    });
  });
  $('#main').innerHTML = html;
  renderSupply.snap = snap;
}
window.addEventListener('beforeprint', () => { if (renderSupply.snap && ui.open.size) { ui.printWas = new Set(ui.open); ui.open.clear(); renderSupply(renderSupply.snap); } });
window.addEventListener('afterprint', () => { if (renderSupply.snap && ui.printWas) { ui.open = ui.printWas; ui.printWas = null; renderSupply(renderSupply.snap); } });

// ---------------- start dates ----------------
function startedMsg(ids, lead) {
  const pl = E.plan(st, today());
  const parts = ids.map(id => { const w = pl.when[id]; return `${E.className(st, st.lessons[id].classId)} ${w ? E.fmtDate(w) : 'not placed yet'}`; });
  return `${lead} First class: ${parts.join(', ')}`;
}
function setStart(id, wholeUnit) {
  const date = $('#startDate').value;
  if (!date) return toast('Pick a date first.');
  if (date <= today()) return toast('Pick a date after today.');
  const ids = [id, ...($('#startAlso')?.checked ? E.matchingLessons(st, id, { wholeUnit }) : [])];
  E.setStartDate(st, ids, date);
  closeSheet(); save(startedMsg(ids, `Starts ${E.fmtDate(date)}.`));
}

// ---------------- actions ----------------
const A = {
  tab: d => { ui.tab = d.tab; ui.weekSheet = false; ui.supplyPage = null; if (d.tab === 'today') ui.date = weekdayOf(today()); render(); window.scrollTo(0, 0); },
  day: d => { const n = Number(d.n); ui.date = weekdayOf(E.addDays(ui.date, n), n < 0 ? -1 : 1); render(); },
  goToday: () => { ui.date = weekdayOf(today()); render(); },
  toggle: d => { ui.open.has(d.key) ? ui.open.delete(d.key) : ui.open.add(d.key); renderSupply.snap ? renderSupply(renderSupply.snap) : render(); },
  expandAll: () => { const closed = ui.open.has('closed'); ui.open.clear(); if (!closed) ui.open.add('closed'); renderSupply(renderSupply.snap); },
  supplyCopyText: async () => { if (await copyText(D.supplyText(renderSupply.snap))) toast('Copied. Paste it anywhere.'); else toast('Could not copy on this device. Use Print instead.'); },
  daySheet: () => { ui.daySheet = !ui.daySheet; render(); window.scrollTo(0, 0); },
  supplySheet: d => supplySheet(d.date || ui.date),
  spShare: () => shareWithSupply().catch(e => toast('Could not make the link: ' + e.message)),
  shareCopy: async () => {
    if (await copyText(ui.share.url)) return toast('Link copied. Paste it into a text, an email or the supply request.');
    const box = $('#shareUrl'); box?.focus(); box?.select(); toast('Press and hold the link to copy it.');
  },
  shareSend: async () => {
    try { await navigator.share({ title: 'Supply plan', text: `Supply plan for ${ui.share.days}`, url: ui.share.url }); }
    catch (e) { if (e.name !== 'AbortError') toast('Could not open sharing on this device. Use Copy link instead.'); }
  },
  spCopy: async () => { if (await copyText(D.supplyText(D.supplySnapshot(st, supplyDates())))) toast('Supply plan copied as text. Paste it into an email or the supply request.'); else toast('Could not copy on this device. Use Share instead.'); },
  spOpen: async () => { window.open(await supplyUrl(D.supplySnapshot(st, supplyDates())), '_blank'); },
  spPage: () => supplyPage(),
  spPageClose: () => { ui.supplyPage = null; render(); window.scrollTo(0, 0); },
  markAll: () => { const n = E.markAllDone(st, today(), E.plan(st, today()).days[today()] || []); if (n) save(`${n} lesson${n === 1 ? '' : 's'} marked Done ✓`); },
  backupLater: () => { localStorage.setItem(BACKUP_KEY, JSON.stringify({ ...backupInfo(), later: Date.now() + 7 * 864e5 })); render(); },
  undo: () => undo(),
  missedOk: d => { localStorage.setItem(MISSED_KEY, d.date); render(); },
  dayExtras: d => dayExtrasSheet(d.date),
  joinWith: d => {
    const bl = E.blocksFor(st, d.date), o = bl.find(b => b.id === d.with), k = bl.find(b => b.id === d.block);
    const x = E.joinBlocks(st, d.date, d.block, d.with);
    if (!x) return toast('Those two periods can’t be joined.');
    closeSheet();
    const moved = o?.classId && o.classId !== k.classId ? ` ${E.className(st, o.classId)} carries on next class.` : '';
    save(`${E.fmtDate(d.date)}: ${E.className(st, x.classId)} is one period, ${x.time}.${moved}`);
  },
  swapWith: d => {
    const bl = E.blocksFor(st, d.date), a = bl.find(b => b.id === d.block), b = bl.find(b => b.id === d.with);
    if (!a || !b || !E.swapBlocks(st, d.date, d.block, d.with)) return toast('Those two periods can’t be swapped.');
    const start = x => x.time.split(/[–-]/)[0].trim();
    closeSheet();
    save(`${E.fmtDate(d.date)}: ${E.className(st, a.classId)} is now at ${start(b)} and ${E.className(st, b.classId)} at ${start(a)}.`);
  },
  remOpen: d => { ui.remOpen = `${d.date}|${d.block}`; render(); refreshRems(d.date, d.block, true); },
  remTick: d => { const r = E.toggleReminder(st, d.date, d.block, d.id); save(); refreshRems(d.date, d.block); if (r?.done) toast('Ticked off ✓'); },
  remDel: d => { E.removeReminder(st, d.date, d.block, d.id); save('Reminder deleted'); refreshRems(d.date, d.block); },
  mark: d => { const r = E.mark(st, ui.date, d.block, d.lesson, d.r); save(r === 'done' ? 'Done ✓' : r === 'notdone' ? 'Will repeat next class' : 'Cleared'); },
  blockMenu: d => blockMenu(d.block, d.date, d.lesson),
  reschedule: d => rescheduleSheet(d.block, d.date, d.lesson),
  rsStep: d => rescheduleSheet(d.block, d.date, d.lesson, d.step),
  lContinue: d => {
    const l = st.lessons[d.lesson]; if (!l) return;
    const c = E.getClass(st, l.classId);
    const x = E.newLesson(st, c.id, { title: `${l.title} (continued)`, note: l.note, links: l.links, unitId: l.unitId, extra: true }, c.order.indexOf(l.id) + 1);
    const w = whenOf(x.id);
    closeSheet(); save(`“${l.title}” takes two classes. It continues ${w ? E.fmtDate(w) : 'next class'}.`);
  },
  lSwapNear: d => {
    const a = st.lessons[d.lesson], b = st.lessons[d.with]; if (!a || !b) return;
    if (!E.tweakOrder(st, a.classId, { swap: [a.id, b.id] })) return toast('Those two lessons can’t be swapped.');
    const w = whenOf(a.id);
    closeSheet(); save(`Swapped. “${b.title}” comes first; “${a.title}” is now ${w ? E.fmtDate(w) : 'later'}.`);
  },
  lTeachHere: d => {
    const a = st.lessons[d.lesson], b = st.lessons[d.with]; if (!a || !b) return;
    if (!E.tweakOrder(st, a.classId, { move: b.id, before: a.id })) return toast('That lesson can’t be moved.');
    const w = whenOf(b.id);
    closeSheet(); save(`“${b.title}” is now ${w ? E.fmtDate(w) : 'next'}. “${a.title}” and the rest follow in order.`);
  },
  rsBack: d => {
    if (d.step) return rescheduleSheet(d.block, d.date, d.lesson);
    const cur = E.blocksFor(st, d.date).find(b => b.id === d.block);
    return cur && !cur.classId && !cur.oneOff ? slotSheet(d.block, d.date) : blockMenu(d.block, d.date, d.lesson);
  },
  moveTo: d => moveTo(d.date, d.block, d.lesson, d.to),
  cancelLesson: d => cancelLesson(d.date, d.block, d.lesson),
  bumpTyped: d => bumpTyped(d.date, d.block),
  cancelTyped: d => cancelTyped(d.date, d.block),
  checkUpdate: () => checkUpdate(),
  oneOffDel: d => {
    const j = (st.extraBlocks[d.date] || []).find(x => x.id === d.block)?.joined;
    E.removeOneOff(st, d.date, d.block); closeSheet(); save(j ? 'Split back into the usual periods.' : 'Removed. The usual timetable is back for that day.');
  },
  addSheet: d => addSheet({ date: d.date }),
  addSave: () => {
    if (!add.date) return toast('Pick a day.');
    if (!E.blocksFor(st, add.date).length) return toast(`No school on ${E.fmtDate(add.date)}.`);
    if (add.date < today()) return toast('Pick today or a later day.');
    if (!add.start) return toast('Add the start time.');
    if (add.end && fromHHMM(add.end) <= fromHHMM(add.start)) return toast('The end time should be after the start time.');
    if (!add.what) return toast('Choose the class (or Other).');
    const fx = addEffects();
    const x = applyAdd(st);
    const what = x.classId ? E.className(st, x.classId) : E.blockName(x);
    closeSheet(); save([`Added ${what} on ${E.fmtDate(add.date)}.`, ...fx.filter(l => l.includes('moves to'))].join(' '));
  },
  grip: () => { if (Date.now() - (drag.endedAt || 0) > 400) toast('Hold ⠿ and drag it to another day.'); },
  openDay: d => { ui.tab = 'today'; ui.date = d.date; render(); window.scrollTo(0, 0); },
  weekSheet: () => { ui.weekSheet = !ui.weekSheet; render(); window.scrollTo(0, 0); },
  weekMode: d => { ui.weekMode = d.m; ui.weekFrom = null; render(); },
  weekStep: d => {
    const n = Number(d.n), days = weekDays();
    if (!n) ui.weekFrom = null;
    else if (ui.weekMode === 'monfri') ui.weekFrom = E.addDays(days[0], 7 * Math.sign(n));
    else if (n > 0) ui.weekFrom = E.nextSchoolDays(st, days[days.length - 1], 1)[0] || ui.weekFrom;
    else { let k = 0, x = days[0]; for (let i = 0; i < 60 && k < 5; i++) { x = E.addDays(x, -1); if (E.blocksFor(st, x).length) k++; } ui.weekFrom = x; }
    render();
  },
  insertExtra: d => {
    const l = st.lessons[d.lesson]; const c = E.getClass(st, l.classId);
    lessonSheet(null, { classId: c.id, index: c.order.indexOf(l.id) + (l.done ? 1 : 0), extra: true });
  },
  ovSave: d => {
    const v = $('#ovSel').value;
    // Picking a class that already has a period that day swaps the two, so neither class is lost.
    const other = swapTarget(d.date, d.block, v);
    if (other && $('#ovSwap')?.checked !== false) return A.swapWith({ date: d.date, block: d.block, with: other.id });
    const base = (st.timetable[E.dayKey(st, d.date)] || []).find(b => b.id === d.block);
    // Picking what the timetable already has is the same as going back to it.
    const same = base && (base.classId ? v === base.classId : v === '@' + E.kindOf(base));
    if (same) { if (st.overrides[d.date]) delete st.overrides[d.date][d.block]; }
    else (st.overrides[d.date] ||= {})[d.block] = v;
    if (st.overrides[d.date] && !Object.keys(st.overrides[d.date]).length) delete st.overrides[d.date];
    if (st.log[d.date]) delete st.log[d.date][d.block];
    if (v.startsWith('@') && $('#ovName')) setDayNote(d.date, d.block, $('#ovName').value, $('#ovNotes').value);
    if (!v.startsWith('@') && base && !base.classId) setDayNote(d.date, d.block, '', ''); // now a class that day
    closeSheet(); save(same ? 'Back to the usual timetable' : 'Changed for this day only');
  },
  slotSheet: d => slotSheet(d.block, d.date),
  slotSave: d => {
    const base = (st.timetable[E.dayKey(st, d.date)] || []).find(b => b.id === d.block);
    if (base && !base.classId && $('#snWeekly')) { const v = $('#snWeekly').value.trim(); if (v) base.notes = v; else delete base.notes; }
    if (base && !base.classId && $('#snDuty')) { const v = $('#snDuty').value.trim(); if (v) base.duty = v; else delete base.duty; }
    if (base && !base.classId && ($('#snDutyOff') || $('#snDutyDay'))) {
      const day = st.dutyDay[d.date] || {};
      const off = $('#snDutyOff')?.checked && base.duty, one = $('#snDutyDay')?.value.trim();
      if (off) day[d.block] = { off: true, ...($('#snDutyNote').value.trim() ? { note: $('#snDutyNote').value.trim() } : {}) };
      else if (one && !base.duty) day[d.block] = { duty: one };
      else delete day[d.block];
      if (Object.keys(day).length) st.dutyDay[d.date] = day; else delete st.dutyDay[d.date];
    }
    setDayNote(d.date, d.block, $('#snName')?.value, $('#snDaily').value);
    closeSheet(); save('Saved');
  },
  ovClear: d => {
    if (st.overrides[d.date]) { delete st.overrides[d.date][d.block]; if (!Object.keys(st.overrides[d.date]).length) delete st.overrides[d.date]; }
    const base = (st.timetable[E.dayKey(st, d.date)] || []).find(b => b.id === d.block);
    if (base?.classId) setDayNote(d.date, d.block, '', ''); // the class is back, so that day's name and notes go
    closeSheet(); save('Back to the usual timetable');
  },
  aheadMode: d => { ui.ahead = d.m; render(); },
  plansFor: d => { ui.cls = d.cls; ui.tab = 'plans'; render(); window.scrollTo(0, 0); },
  pickCls: d => { ui.cls = d.cls; render(); },
  showDone: () => { ui.showDone = !ui.showDone; render(); },
  import: d => importSheet(d.cls || ui.cls),
  ttImport: () => timetableSheet(),
  ttMine: () => { $('#ttText').value = T.MY_TIMETABLE_2026_27; ttPreview(); },
  ttApply: () => applyImportedTimetable(),
  importMode: d => { ui.importMode = d.m; importSheet(); },
  doImport: () => {
    const ls = readImport().lessons.map(l => ({ title: l.title, note: l.note || '', details: l.details || '', links: l.links || [] }));
    const targets = [...document.querySelectorAll('.iCls:checked')].map(x => x.value);
    if (!ls.length) return toast('Paste at least one lesson first.');
    if (!targets.length) return toast('Choose at least one class.');
    const title = $('#iUnit').value.trim() || 'New unit';
    const where = $('#iWhere').value;
    let updated = 0;
    for (const cid of targets) {
      const c = E.getClass(st, cid); if (!c) continue;
      const unitId = E.unitFor(st, cid, title);
      const rows = ls.map(l => ({ ...l, unit: title }));
      const segIds = c.order.filter(id => st.lessons[id]?.unitId === unitId);
      if (segIds.length) { // same unit name again: update it in place and keep progress
        const at = c.order.indexOf(segIds[0]);
        const fresh = E.mergeRows(st, cid, segIds, rows, 'paste-' + unitId);
        c.order = c.order.filter(id => !segIds.includes(id) && st.lessons[id]);
        c.order.splice(Math.min(at, c.order.length), 0, ...fresh);
        updated++;
      } else {
        const fresh = E.mergeRows(st, cid, [], rows, 'paste-' + unitId);
        const at = where === 'next' ? E.firstPendingIndex(st, cid) : c.order.length;
        c.order.splice(at, 0, ...fresh);
      }
    }
    closeSheet(); save(updated ? `Updated “${title}”: new lessons added, your progress kept` : `Imported ${ls.length} lessons into ${targets.length} class${targets.length > 1 ? 'es' : ''}`);
  },
  newLesson: d => lessonSheet(null, { classId: d.cls }),
  editLesson: d => lessonSheet(d.id),
  dLinkAdd: () => {
    readDraftFields();
    const url = E.safeUrl($('#lUrl').value);
    if (!url) return toast('That does not look like a link. It should start with https://');
    draft.data.links.push({ url, label: $('#lLabel').value.trim() || E.linkLabel(url) });
    renderLessonSheet();
  },
  dLinkDel: d => { readDraftFields(); draft.data.links.splice(Number(d.i), 1); renderLessonSheet(); },
  lSave: () => {
    readDraftFields();
    const pendingUrl = E.safeUrl($('#lUrl').value);
    if (pendingUrl) draft.data.links.push({ url: pendingUrl, label: $('#lLabel').value.trim() || E.linkLabel(pendingUrl) });
    if (!draft.data.title) return toast('Give the lesson a title.');
    if (draft.id) {
      Object.assign(st.lessons[draft.id], { title: draft.data.title, note: draft.data.note, details: draft.data.details, links: draft.data.links, extra: draft.data.extra });
      E.setMore(st, null, null, draft.id, draft.data.more);
    } else {
      const c = E.getClass(st, draft.classId);
      const near = draft.index != null ? st.lessons[c.order[draft.index]] : st.lessons[c.order[c.order.length - 1]];
      E.newLesson(st, draft.classId, { ...draft.data, unitId: near?.unitId }, draft.index);
    }
    closeSheet(); save(draft.id ? 'Saved' : 'Lesson added. Later lessons shift back.');
  },
  lMove: d => { const l = st.lessons[draft.id]; const c = E.getClass(st, l.classId); E.moveLesson(st, c.id, l.id, c.order.indexOf(l.id) + Number(d.dir)); save(); renderLessonSheet(); },
  lMoveTo: () => { const n = Number($('#lPos').value); if (!n) return toast('Type a lesson number.'); const l = st.lessons[draft.id]; E.moveLesson(st, l.classId, l.id, n - 1); closeSheet(); save(`Moved to #${n}`); },
  lSwap: () => {
    const n = Number($('#lPos').value); const l = st.lessons[draft.id]; const c = E.getClass(st, l.classId);
    const other = c.order[n - 1]; if (!other) return toast('Type a lesson number from the list.');
    E.swapLessons(st, c.id, l.id, other); closeSheet(); save(`Swapped with “${st.lessons[other].title}”`);
  },
  lInsert: d => { const l = st.lessons[draft.id]; const c = E.getClass(st, l.classId); lessonSheet(null, { classId: c.id, index: c.order.indexOf(l.id) + Number(d.where), extra: true }); },
  lDone: () => {
    const l = st.lessons[draft.id], back = l.cancelled;
    if (l.done) E.restoreLesson(st, l.id); else l.done = today();
    closeSheet(); save(back ? `“${l.title}” is back in the plan` : undefined);
  },
  lStartHere: () => {
    const l = st.lessons[draft.id]; const c = E.getClass(st, l.classId); const i = c.order.indexOf(l.id);
    c.order.forEach((id, j) => { if (j < i && !st.lessons[id].done) st.lessons[id].done = EARLIER; if (j >= i && st.lessons[id].done === EARLIER) st.lessons[id].done = null; });
    closeSheet(); save(`${E.className(st, c.id)} now starts at “${l.title}”`);
  },
  lDelete: (d, el) => {
    if (!el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Tap again to delete'; return; }
    E.deleteLesson(st, draft.id); closeSheet(); save('Lesson deleted');
  },
  lStartOn: d => setStart(d.id, false), uStartOn: d => setStart(d.id, true),
  startClear: d => {
    const ids = [d.id, ...($('#startAlso')?.checked ? E.matchingLessons(st, d.id, { wholeUnit: d.unit === '1' }) : [])];
    E.setStartDate(st, ids, null); closeSheet(); save(startedMsg(ids, 'Date removed.'));
  },
  newAnchor: d => anchorSheet(null, d.cls),
  editAnchor: d => anchorSheet(d.id),
  aSave: d => {
    const date = $('#aDate').value, label = $('#aLabel').value.trim();
    if (!date || !label) return toast('Add a name and a date.');
    const data = { classId: d.cls, date, label, lastLessonId: $('#aLast').value || null, review: Number($('#aReview').value) || 0 };
    if (d.id) Object.assign(st.anchors.find(a => a.id === d.id), data); else st.anchors.push({ id: E.uid(), ...data });
    closeSheet(); save('Anchor saved');
  },
  aDelete: d => { st.anchors = st.anchors.filter(a => a.id !== d.id); closeSheet(); save('Anchor deleted'); },
  unitMenu: d => unitSheet(Number(d.seg)),
  uRename: () => { const u = st.units[sheet().dataset.unit]; if (u) u.title = $('#uTitle').value.trim() || u.title; closeSheet(); save('Saved'); },
  uMove: d => { E.moveSegment(st, ui.cls, Number(d.seg), Number(d.dir)); closeSheet(); save('Unit moved'); },
  uDelete: (d, el) => {
    if (!el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Tap again to delete the whole unit'; return; }
    const seg = E.segments(st, ui.cls)[Number(d.seg)];
    seg.ids.forEach(id => E.deleteLesson(st, id)); if (seg.unitId) delete st.units[seg.unitId];
    closeSheet(); save('Unit deleted');
  },
  closeSheet: () => closeSheet(),
  // setup
  setupDay: d => { ui.setupDay = Number(d.d); render(); },
  blockAdd: () => {
    const list = st.timetable[ui.setupDay];
    list.push({ id: E.uid(), time: '', classId: null, label: '', kind: 'prep' }); save();
  },
  blockUp: d => { const list = st.timetable[ui.setupDay]; const i = Number(d.i); if (i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]]; save(); },
  blockDel: d => { st.timetable[ui.setupDay].splice(Number(d.i), 1); save(); },
  copyDay: () => copyDaySheet(),
  doCopyDay: () => {
    const src = st.timetable[ui.setupDay];
    document.querySelectorAll('.cdDay:checked').forEach(x => { st.timetable[x.value] = src.map(b => ({ ...b, id: E.uid() })); });
    closeSheet(); save('Copied');
  },
  addNoSchool: () => {
    const from = $('#nsFrom').value, to = $('#nsTo').value, label = $('#nsLabel').value.trim();
    if (!from) return toast('Pick a date.');
    st.noSchool.push({ date: from, to: to && to > from ? to : null, label: label || 'No school' }); save('Added');
  },
  delNoSchool: d => { st.noSchool = st.noSchool.filter(n => n.date !== d.date); save(); },
  addClass: () => { st.classes.push({ id: E.uid(), subject: 'New class', section: '8A', color: E.COLORS[st.classes.length % E.COLORS.length], order: [] }); save(); },
  supplyLink: () => makeSupplyLink().catch(e => toast('Could not make the link: ' + e.message)),
  supplyPreview: async () => { window.open(`${location.pathname}#supply=${await encodeSnap(supplySnapshot())}`, '_blank'); },
  exportJson: () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(st, null, 1)], { type: 'application/json' }));
    a.download = `day-plans-backup-${today()}.json`; a.click();
    localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: Date.now() })); render();
  },
  reset: (d, el) => {
    if (!el.dataset.armed) { el.dataset.armed = '1'; el.textContent = 'Tap again: erase everything'; return; }
    const keep = st.updatedAt; st = migrate(E.defaultState()); st.updatedAt = keep; ui.cls = st.classes[0].id; save('Started over');
  },
  sheetSync: () => syncSheet(),
  signIn: () => authDo(S.signIn), signUp: () => authDo(S.signUp),
  resetPw: async () => { try { await S.resetPw($('#email').value.trim()); toast('Password reset email sent.'); } catch (e) { toast(e.message); } },
  signOut: async () => { await S.signOut(); syncState = 'signed-out'; render(); },
};
async function authDo(fn) {
  const email = $('#email').value.trim(), pw = $('#pw').value;
  if (!email || pw.length < 6) return toast('Enter your email and a password of 6+ characters.');
  try { await fn(email, pw); } catch (e) { toast(e.code ? e.code.replace('auth/', '').replace(/-/g, ' ') : e.message); }
}

const CHG = {
  addField: () => {
    const was = [add.date, add.start, add.end].join();
    add.date = $('#adDate').value; add.start = $('#adStart').value; add.end = $('#adEnd').value; add.what = $('#adWhat').value;
    if ([add.date, add.start, add.end].join() !== was) add.replaces = null; // work out the overlap again
    addRefresh();
  },
  addLabel: (d, el) => { add.label = el.value; },
  addRep: () => { add.replaces = [...document.querySelectorAll('.adRep:checked')].map(x => x.value); addRefresh(); },
  addFree: (d, el) => { add.freeOn = el.checked; addRefresh(); },
  ovSel: (d, el) => {
    const box = $('#ovNoteBox'); if (box) box.hidden = !el.value.startsWith('@');
    const sw = $('#ovSwapBox'); if (!sw) return;
    const other = swapTarget(d.date, d.block, el.value);
    sw.hidden = !other;
    if (other) sw.querySelector('span').textContent = `Swap with ${E.className(st, other.classId)}'s ${other.time.split(/[–-]/)[0].trim()} period (so both classes still happen that day)`;
  },
  cycleOn: (d, el) => {
    st.cycle.on = el.checked;
    if (el.checked && !st.cycle.anchorDate) { st.cycle.anchorDate = today(); st.cycle.anchorDay = 1; }
    ui.setupDay = 1; save();
  },
  cycleToday: (d, el) => {
    if (!el.value) { st.noSchool.push({ date: today(), to: null, label: 'No school' }); save(); return; }
    st.cycle.anchorDate = today(); st.cycle.anchorDay = Number(el.value); save(`Today is Day ${el.value}`);
  },
  sheetUrl: (d, el) => { st.sheet.url = el.value.trim(); st.sheet.lastError = ''; save(); if (st.sheet.url) syncSheet(); },
  sheetTabs: (d, el) => { st.sheet.tabs = el.value.trim(); save(); if (st.sheet.url) syncSheet(); },
  blockTime: (d, el) => { st.timetable[ui.setupDay][d.i].time = el.value.trim(); sortDay(); save(); },
  blockCls: (d, el) => {
    const b = st.timetable[ui.setupDay][d.i];
    if (el.value.startsWith('@')) {
      const k = el.value.slice(1);
      // A block still named after its old type ("Prep", "Break") takes the new type's name.
      if (!b.classId && b.label && Object.values(E.KINDS).map(x => x.toLowerCase()).includes(b.label.toLowerCase())) b.label = '';
      b.classId = null; b.kind = k;
    } else { b.classId = el.value || null; }
    save();
  },
  blockNotes: (d, el) => { const b = st.timetable[ui.setupDay][d.i]; const v = el.value.trim(); if (v) b.notes = v; else delete b.notes; save('Saved'); },
  blockDuty: (d, el) => { const b = st.timetable[ui.setupDay][d.i]; const v = el.value.trim(); if (v) b.duty = v; else delete b.duty; save('Saved'); },
  blockLabel: (d, el) => { st.timetable[ui.setupDay][d.i].label = el.value.trim(); save(); },
  supplyNotes: (d, el) => { st.supply.notes = el.value; save('Saved'); },
  spDayNote: (d, el) => { const v = el.value.trim(); if (v) st.supply.dayNotes[d.date] = v; else delete st.supply.dayNotes[d.date]; save('Saved'); },
  spDate: (d, el) => { if (el.value) { ui.supplyDate = el.value; supplySheet(); } },
  spDays: (d, el) => { ui.supplyDays = Number(el.value); supplySheet(); },
  supplyDays: (d, el) => { st.supply.days = Number(el.value); save(); },
  supplyLive: (d, el) => {
    st.supply.live = el.checked;
    if (el.checked && !st.supply.shareId) st.supply.shareId = E.uid() + E.uid();
    if (el.checked) S.publishShare(st.supply.shareId, liveSnapshot()).catch(e => toast(e.message));
    else if (st.supply.shareId) { S.deleteShare(st.supply.shareId).catch(console.error); st.supply.shareId = null; }
    save();
  },
  clsColor: (d, el) => { E.getClass(st, d.cls).color = el.value; save(); },
  clsSubject: (d, el) => { E.getClass(st, d.cls).subject = el.value.trim(); save(); },
  clsSection: (d, el) => { E.getClass(st, d.cls).section = el.value.trim(); save(); },
  importJson: async (d, el) => {
    const f = el.files[0]; if (!f) return;
    try { const data = migrate(JSON.parse(await f.text())); st = data; ui.cls = st.classes[0].id; save('Backup restored'); }
    catch { toast('That file is not a Day Plans backup.'); }
  },
  lCopy: (d, el) => {
    if (!el.value) return;
    const l = st.lessons[draft.id];
    E.copyLessonsTo(st, [l.id], el.value, null, E.firstPendingIndex(st, el.value));
    closeSheet(); save(`Copied to ${E.className(st, el.value)}`);
  },
  uCopy: (d, el) => {
    if (!el.value) return;
    const seg = E.segments(st, ui.cls)[Number(d.seg)];
    E.copyLessonsTo(st, seg.ids, el.value, st.units[seg.unitId]?.title || 'Copied lessons', null);
    closeSheet(); save(`Copied ${seg.ids.length} lessons to ${E.className(st, el.value)}`);
  },
};
function sortDay() {
  const toMin = t => { const m = /^(\d{1,2}):?(\d{2})?/.exec(t || ''); if (!m) return 9999; let h = Number(m[1]); if (h < 7) h += 12; return h * 60 + Number(m[2] || 0); };
  st.timetable[ui.setupDay].sort((a, b) => toMin(a.time) - toMin(b.time));
}

document.addEventListener('click', e => {
  const tab = e.target.closest('#tabs button');
  if (tab) return A.tab({ tab: tab.dataset.tab });
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'A' && !el.dataset.act) return;
  if (e.target.closest('.wnotes a, .note a')) return; // a link in notes opens the link, not the sheet
  // A whole card opens its menu, but a link, box or button inside it does its own thing.
  const ctl = e.target.closest('a, button, input, textarea, select, label, summary, form, .details');
  if (ctl && ctl !== el && el.contains(ctl)) return;
  if (el.tagName === 'A') e.preventDefault();
  const fn = A[el.dataset.act];
  if (fn && notesDirty) saveNotes($('#moreIn')); // notes just typed are saved before anything moves them
  if (fn) fn({ ...el.dataset }, el, e);
});
document.addEventListener('submit', e => {
  const dx = e.target.closest('form[data-form="dayExtras"]');
  if (dx) { e.preventDefault(); return saveDayExtras(dx); }
  const q = e.target.closest('form[data-form="slotQuick"]');
  if (q) { e.preventDefault(); return A.slotSave(q.dataset); }
  const r = e.target.closest('form[data-form="remAdd"]');
  if (r) { e.preventDefault(); return addRem(r); }
  const f = e.target.closest('form[data-form="planType"]'); if (!f) return;
  e.preventDefault(); savePlanType(f);
});
// Add a reminder: Enter or the Add button. The box stays open for the next one.
function addRem(f) {
  const d = f.dataset, inp = f.querySelector('input');
  if (!E.addReminder(st, d.date, d.block, inp.value)) return inp.focus();
  ui.remOpen = `${d.date}|${d.block}`;
  save('Reminder added'); refreshRems(d.date, d.block, true);
}
document.addEventListener('change', e => {
  const el = e.target.closest('[data-chg]'); if (!el) return;
  const fn = CHG[el.dataset.chg]; if (fn) fn({ ...el.dataset }, el, e);
});

// ---------------- dragging a lesson to another day (Week tab) ----------------
// Pointer events, so it works with a finger as well as a mouse. Only the ⠿ handle starts a drag,
// so the page still scrolls normally everywhere else.
const drag = { endedAt: 0 };
function dropDay(x, y) { return document.elementFromPoint(x, y)?.closest('.wday') || null; }
// Another class's period on the same day under the finger: dropping there swaps the two periods.
function dropSwap(x, y) {
  const r = document.elementFromPoint(x, y)?.closest('.wrow.cls');
  if (!r || r === drag.row || r.dataset.date !== drag.date || r.dataset.block === drag.block) return null;
  return swapTarget(drag.date, drag.block, (E.blocksFor(st, drag.date).find(b => b.id === r.dataset.block) || {}).classId) ? r : null;
}
document.addEventListener('pointerdown', e => {
  const g = e.target.closest('.grip'); if (!g || e.button > 0) return;
  e.preventDefault();
  const row = g.closest('.wrow'); const r = row.getBoundingClientRect();
  const ghost = row.cloneNode(true);
  Object.assign(ghost.style, { width: r.width + 'px', left: r.left + 'px', top: r.top + 'px' });
  ghost.classList.add('ghost'); document.body.appendChild(ghost);
  row.classList.add('dragging');
  Object.assign(drag, { on: true, row, ghost, dx: e.clientX - r.left, dy: e.clientY - r.top, y: e.clientY, over: null,
    date: g.dataset.date, block: g.dataset.block, lesson: g.dataset.lesson, moved: false });
  try { g.setPointerCapture(e.pointerId); } catch {}
  const tick = () => { // scroll the page when the finger is near the top or bottom edge
    if (!drag.on) return;
    const edge = 70, h = window.innerHeight;
    if (drag.y < edge) window.scrollBy(0, -12); else if (drag.y > h - edge - 70) window.scrollBy(0, 12);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
});
document.addEventListener('pointermove', e => {
  if (!drag.on) return;
  drag.y = e.clientY; drag.moved = true;
  drag.ghost.style.left = (e.clientX - drag.dx) + 'px'; drag.ghost.style.top = (e.clientY - drag.dy) + 'px';
  const sw = dropSwap(e.clientX, e.clientY);
  const day = sw || dropDay(e.clientX, e.clientY);
  if (day !== drag.over) { drag.over?.classList.remove('drop', 'swap'); day?.classList.add(sw ? 'swap' : 'drop'); drag.over = day; }
});
function endDrag(e, cancel) {
  if (!drag.on) return;
  drag.on = false; drag.endedAt = drag.moved ? Date.now() : 0;
  drag.ghost.remove(); drag.row.classList.remove('dragging'); drag.over?.classList.remove('drop', 'swap');
  const sw = cancel || !drag.moved ? null : dropSwap(e.clientX, e.clientY);
  if (sw) return A.swapWith({ date: drag.date, block: drag.block, with: sw.dataset.block });
  const day = cancel ? null : dropDay(e.clientX, e.clientY);
  if (day && drag.moved && day.dataset.day !== drag.date) moveTo(drag.date, drag.block, drag.lesson, day.dataset.day);
}
document.addEventListener('pointerup', e => endDrag(e, false));
document.addEventListener('pointercancel', e => endDrag(e, true));

// Ctrl+Z / Cmd+Z undoes the last change, except while typing in a box (there it undoes the typing).
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (document.body.classList.contains('supply')) return;
  e.preventDefault(); undo();
});

// ---------------- start ----------------
// The Sheet is read once the account's plan is in, so its lessons are added to the newest plan.
let sheetOpened = false;
function openSheetSync() { if (sheetOpened) return; sheetOpened = true; if (st.sheet.url) syncSheet({ quiet: true }); }

async function start() {
  const params = new URLSearchParams(location.search);
  if (location.hash.startsWith('#supply=')) {
    try { renderSupply(await decodeSnap(location.hash.slice(8))); } catch { renderSupply(null); }
    return;
  }
  if (params.get('s')) {
    try { renderSupply(D.liveView(await S.readShare(params.get('s')), today())); } catch (e) { console.error(e); renderSupply(null); }
    return;
  }
  $('#tabs').hidden = false;
  remember();
  render();
  if (S.configured()) {
    syncState = 'signed-out'; renderHeader();
    S.onUser(async u => {
      accountKnown = true;
      if (!u) { syncState = 'signed-out'; render(); openSheetSync(); return; }
      syncState = 'syncing'; renderHeader();
      await syncNow();
      S.watch(r => { if (!base || keyOf(migrate(r)) !== keyOf(base.state)) syncNow(); });
      render(); shareOut(); dropOldPrints(); openSheetSync();
    }).catch(e => { console.error(e); syncState = 'error'; renderHeader(); openSheetSync(); });
    setTimeout(openSheetSync, 15000); // sign-in is taking very long: don't hold the Sheet back
  } else openSheetSync();
  // Phone app: keep the app's own files on the device so plans open with weak or no Wi-Fi.
  // It looks for a newer version each time the app is opened or comes back to the front.
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    const hadOld = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => { swReg = r; }).catch(e => console.warn(e));
    // A new version took over: load it now, or as soon as nothing is open or being typed.
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadOld) reloadWhenFree(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') swReg?.update().catch(() => {}); });
  }
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear saved plans when space is short
  window.addEventListener('online', () => { renderHeader(); refreshSheetStatus(); syncNow(); if (st.sheet.url) syncSheet({ quiet: true }); }); window.addEventListener('offline', () => { renderHeader(); refreshSheetStatus(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    syncNow(); tickToday();
    if (st.sheet.url && Date.now() - st.sheet.lastSync > 120000) syncSheet({ quiet: true });
  });
  // Roll over to the new day if the app stays open overnight.
  let last = today();
  setInterval(() => { if (today() !== last) { if (ui.date === last) ui.date = weekdayOf(today()); last = today(); render(); shareOut(); } tickToday(); }, 30000);
}
start();
