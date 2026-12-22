// Pure planning logic: no DOM, no network. Everything works on one plain "state" object.

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const COLORS = ['#2e6fbd', '#8a4fbf', '#1a8a6a', '#0f766e', '#c2410c', '#b45309', '#be185d', '#9d174d', '#475467', '#4d7c0f'];

export function iso(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
export function todayISO() { return iso(new Date()); }
export function parseISO(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
export function addDays(s, n) { const d = parseISO(s); d.setDate(d.getDate() + n); return iso(d); }
export function weekday(s) { return parseISO(s).getDay(); }
export function fmtDate(s, long = false) {
  return parseISO(s).toLocaleDateString('en-CA', long
    ? { weekday: 'long', month: 'long', day: 'numeric' }
    : { weekday: 'short', month: 'short', day: 'numeric' });
}
export function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

export function defaultState() {
  const classes = [
    ['Math', '8A'], ['Language', '8A'], ['Science', '8A'], ['Science', '8B'],
    ['Phys Ed', '8A'], ['Phys Ed', '8B'], ['Drama/Dance', '8A'], ['Drama/Dance', '8B'],
  ].map(([subject, section], i) => ({ id: 'c' + i, subject, section, color: COLORS[i], order: [] }));
  return {
    v: 1, updatedAt: 0,
    classes, units: {}, lessons: {},
    timetable: { 1: [], 2: [], 3: [], 4: [], 5: [] }, // weekday or cycle day -> [{id,time,classId|null,label,kind,notes}]
    cycle: { on: false, length: 5, anchorDate: null, anchorDay: 1 }, // Day 1-5 rotation instead of Mon-Fri
    sheet: { url: '', tabs: '', lastSync: 0, lastError: '' }, // live lesson list from a Google Sheet
    noSchool: [], // [{date,label}]
    overrides: {}, // date -> {blockId: classId | '' (no class) | '@prep' | '@other' | '@skip' (not on that day)}
    dayNotes: {}, // date -> {blockId: {label, notes}} : a name and notes for that one day only
    extraBlocks: {}, // date -> [{id,time,classId|null,kind,label,replaces:[blockId]}] : blocks added for one day only
    dayPlans: {}, // date -> {blockId: text} : what a class period does that day instead of a lesson ("Review cards")
    dayMore: {}, // date -> {blockId: text} : more notes and links for a typed or free period that day
    dayTop: {}, // date -> {note, before, after} : a note for the whole day, and before / after school for that day
    dutyDay: {}, // date -> blockId -> {off, note} (duty swapped or cancelled that day) or {duty} (a duty that day only)
    weekTop: {}, // weekday 1-5 -> {before, after} : before / after school every week on that weekday
    orderTweaks: {}, // classId -> [{swap:[a,b]} | {move:id, before:id}] : lesson order changes made in the app, kept through Sheet refreshes
    reminders: {}, // date -> {blockId: [{id,text,done}]} : private reminders for one class on one day. Never in supply plans.
    log: {}, // date -> {blockId: {l: lessonId, r: 'done'|'notdone'}}
    anchors: [], // [{id,classId,date,label,lastLessonId,review}]
    supply: { notes: '', shareId: null, live: false, days: 3 },
  };
}

export function className(st, id) {
  const c = st.classes.find(c => c.id === id);
  return c ? `${c.subject} ${c.section}` : '—';
}
export function getClass(st, id) { return st.classes.find(c => c.id === id); }

export function noSchoolLabel(st, date) {
  const wd = weekday(date);
  if (wd === 0 || wd === 6) return 'Weekend';
  const n = st.noSchool.find(x => x.date === date || (x.to && x.date <= date && date <= x.to));
  return n ? (n.label || 'No school') : null;
}

// Which timetable day a date uses: weekday 1-5, or Day 1..N in a rotating cycle. null = no school.
// In a cycle, counting school days from the anchor date is slow for dates far away, and the plan asks for
// hundreds of dates, so the counts are kept (for this state) until the cycle or the no-school days change.
const dayCache = new WeakMap();
function cycleCounts(st) {
  const sig = JSON.stringify([st.cycle, st.noSchool]);
  let c = dayCache.get(st);
  if (!c || c.sig !== sig) { c = { sig, n: new Map() }; dayCache.set(st, c); }
  return c.n;
}
// School days from the anchor date up to (not including) date; negative before the anchor.
function schoolDaysFrom(st, anchor, date) {
  const memo = cycleCounts(st);
  if (memo.has(date)) return memo.get(date);
  let k;
  if (date === anchor) k = 0;
  else if (date > anchor) {
    const prev = addDays(date, -1);
    if (memo.has(prev)) k = memo.get(prev) + (noSchoolLabel(st, prev) ? 0 : 1);
    else { k = 0; for (let d = anchor; d < date; d = addDays(d, 1)) { if (!memo.has(d)) memo.set(d, k); if (!noSchoolLabel(st, d)) k++; } }
  } else {
    const next = addDays(date, 1);
    if (memo.has(next)) k = memo.get(next) - (noSchoolLabel(st, date) ? 0 : 1);
    else { k = 0; for (let d = date; d < anchor; d = addDays(d, 1)) if (!noSchoolLabel(st, d)) k--; }
  }
  memo.set(date, k);
  return k;
}
export function dayKey(st, date) {
  if (noSchoolLabel(st, date)) return null;
  const cy = st.cycle;
  if (!cy?.on || !cy.anchorDate) return weekday(date);
  const L = Number(cy.length) || 5;
  const k = schoolDaysFrom(st, cy.anchorDate, date);
  return ((((Number(cy.anchorDay) - 1 + k) % L) + L) % L) + 1;
}
export function dayName(st, key) { return st.cycle?.on ? `Day ${key}` : WEEKDAYS[key]; }

// ---------- blocks that aren't a class: Prep, Other (assembly, activity…) or Break (recess, lunch) ----------
export const KINDS = { prep: 'Prep', other: 'Other', break: 'Break' };
// A first guess from the block's name, for blocks saved before blocks had a kind.
export function guessKind(label) {
  const t = String(label || '').trim().toLowerCase();
  if (!t || t === 'break' || /\b(prep|planning|spare)\b/.test(t)) return 'prep';
  if (/\b(recess|lunch|nutrition|break)\b/.test(t)) return 'break';
  return 'other';
}
export function kindOf(b) {
  if (b.classId) return 'class';
  return KINDS[b.kind] ? b.kind : guessKind(b.label);
}
// What a block that isn't a class is called on a date: that day's name, else its own, else its kind.
export function blockName(b, dayNote) {
  return dayNote?.label || (b.label && b.label.toLowerCase() !== 'break' ? b.label : '') || KINDS[kindOf(b)] || '';
}
// Give every block that isn't a class a kind. Old blocks with no name, or named "Break", become Prep.
export function migrateKinds(st) {
  for (const list of Object.values(st.timetable || {})) for (const b of list || []) {
    if (b.classId) continue;
    if (!KINDS[b.kind]) b.kind = guessKind(b.label);
    if (b.kind === 'prep' && String(b.label || '').trim().toLowerCase() === 'break') b.label = 'Prep';
  }
  return st;
}

export function blocksFor(st, date) {
  const key = dayKey(st, date);
  if (key == null) return [];
  const base = st.timetable[key] || [];
  const ov = st.overrides[date] || {};
  const out = base.filter(b => ov[b.id] !== SKIP).map(b => {
    if (!(b.id in ov)) return b;
    const v = ov[b.id];
    if (v && v !== '@prep' && v !== '@other') return { ...b, classId: v, duty: '', changed: true };
    // '' = no class this day: a class becomes Other, a Prep or Other block stays as it is.
    const kind = v === '@prep' ? 'prep' : v === '@other' ? 'other' : b.classId ? 'other' : kindOf(b);
    if (!b.classId && kindOf(b) === kind) return { ...b, changed: true };
    return { ...b, classId: null, kind, label: '', notes: '', duty: '', changed: true }; // a duty goes with the usual block
  }).map(b => {
    // Duty for this day only: { off: true, note } when it's cancelled or swapped away, { duty } when he takes one that day.
    const x = st.dutyDay?.[date]?.[b.id];
    if (!x || b.classId) return b;
    if (x.off) return b.duty ? { ...b, duty: '', dutyOff: b.duty, dutyNote: x.note || '' } : b;
    return x.duty ? { ...b, duty: x.duty, dutyOneDay: true } : b;
  });
  // Blocks added for this day only go in by their start time.
  for (const x of st.extraBlocks?.[date] || []) {
    const t = timeRange(x.time)[0];
    const at = out.findIndex(b => timeRange(b.time)[0] > t);
    out.splice(at < 0 ? out.length : at, 0, { ...x, oneOff: true });
  }
  return out;
}

// ---------- times ----------
// "1:50–3:30", "9:00 - 9:40am", "11:10am - 11:50am" -> [start, end] in minutes after midnight (end may be null).
// School times with no am/pm: 1:00 to 6:59 are afternoon.
export function timeRange(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(\d{1,2})[:.](\d{2})\s*(a\.?m|p\.?m)?/gi)) {
    let h = Number(m[1]) % 24; const ap = (m[3] || '').toLowerCase();
    if (ap.startsWith('p') && h < 12) h += 12; else if (ap.startsWith('a') && h === 12) h = 0; else if (!ap && h < 7) h += 12;
    out.push(h * 60 + Number(m[2]));
  }
  return [out[0] ?? 9999, out[1] ?? null];
}
export function overlaps(a, b) {
  const [s1, e1] = timeRange(a), [s2, e2] = timeRange(b);
  if (s1 === 9999 || s2 === 9999) return false;
  return s1 < (e2 ?? s2 + 1) && s2 < (e1 ?? s1 + 1);
}
// 13:50 -> "1:50"
export function clock(min) { const h = Math.floor(min / 60) % 12 || 12; return `${h}:${String(min % 60).padStart(2, '0')}`; }

// ---------- one-day changes: added blocks and moved classes ----------
export const SKIP = '@skip';
// Swap two class periods for one day (Math at Language's time and Language at Math's). Each class keeps
// its own lessons, since lessons follow the class, and that day's typed plan, notes and reminders go with it.
// Swapping the same two again puts the day back.
export function swapBlocks(st, date, aId, bId) {
  const bl = blocksFor(st, date);
  const a = bl.find(x => x.id === aId), b = bl.find(x => x.id === bId);
  if (!a || !b || !a.classId || !b.classId || a.id === b.id) return false;
  clearMark(st, date, aId); clearMark(st, date, bId);
  const base = st.timetable[dayKey(st, date)] || [];
  const setCls = (blk, cls) => {
    if (blk.oneOff) { const x = (st.extraBlocks[date] || []).find(x => x.id === blk.id); if (x) x.classId = cls; return; }
    const orig = base.find(x => x.id === blk.id);
    const ov = (st.overrides[date] ||= {});
    if (orig && orig.classId === cls) delete ov[blk.id]; else ov[blk.id] = cls;
    if (!Object.keys(ov).length) delete st.overrides[date];
  };
  setCls(a, b.classId); setCls(b, a.classId);
  for (const k of ['dayPlans', 'dayMore', 'reminders']) {
    const day = st[k]?.[date]; if (!day) continue;
    const va = day[aId], vb = day[bId];
    delete day[aId]; delete day[bId];
    if (vb !== undefined) day[aId] = vb;
    if (va !== undefined) day[bId] = va;
  }
  return true;
}
// A typed plan for one class period on one day ("Review cards"). The period then takes no lesson,
// so the class's lessons carry on from its next period. Empty text puts the planned lesson back.
export function dayPlanFor(st, date, blockId) { return st.dayPlans?.[date]?.[blockId] || ''; }
export function setDayPlan(st, date, blockId, text) {
  const t = String(text || '').trim();
  clearMark(st, date, blockId);
  st.dayPlans ||= {};
  if (t) (st.dayPlans[date] ||= {})[blockId] = t;
  else if (st.dayPlans[date]) { delete st.dayPlans[date][blockId]; if (!Object.keys(st.dayPlans[date]).length) delete st.dayPlans[date]; }
  return t;
}
// Bump a typed plan to the class's next period. A typed plan already there moves one period on too, and so
// on until a period without one. Notes typed for those days move with their plans. Returns where it landed.
export function bumpDayPlan(st, date, blockId) {
  const cur = blocksFor(st, date).find(b => b.id === blockId); if (!cur?.classId) return null;
  const take = (d, id) => { const v = { plan: dayPlanFor(st, d, id), more: st.dayMore?.[d]?.[id] || '' }; setDayPlan(st, d, id, ''); setMore(st, d, id, null, ''); return v; };
  let carry = take(date, blockId), landed = null;
  if (!carry.plan) return null;
  let d = date, list = blocksFor(st, d).filter(b => b.classId === cur.classId), i = list.findIndex(b => b.id === blockId) + 1;
  for (let n = 0; n < 400; n++) {
    if (i >= list.length) { d = nextClassDate(st, cur.classId, d, 200); if (!d) return landed; list = blocksFor(st, d).filter(b => b.classId === cur.classId); i = 0; }
    const b = list[i++];
    const here = take(d, b.id);
    setDayPlan(st, d, b.id, carry.plan); if (carry.more) setMore(st, d, b.id, null, carry.more);
    landed ||= d;
    if (!here.plan) return landed;
    carry = here;
  }
  return landed;
}
// More notes and links, shown only when you tap in (and in the supply plan). On a lesson they belong
// to the lesson (l.more), so they move with it. On a typed or free period they belong to that day.
export function moreFor(st, date, blockId, lessonId) {
  return lessonId && st.lessons[lessonId] ? st.lessons[lessonId].more || '' : st.dayMore?.[date]?.[blockId] || '';
}
export function setMore(st, date, blockId, lessonId, text) {
  const t = String(text || '').trim();
  const l = lessonId && st.lessons[lessonId];
  if (l) { if (t) l.more = t; else delete l.more; return t; }
  st.dayMore ||= {};
  if (t) (st.dayMore[date] ||= {})[blockId] = t;
  else if (st.dayMore[date]) { delete st.dayMore[date][blockId]; if (!Object.keys(st.dayMore[date]).length) delete st.dayMore[date]; }
  return t;
}
// Private reminders on one block for one day ("Touch base with Alex"). Kept apart from dayNotes,
// because dayNotes on Prep and Other blocks go to the supply teacher and these never do.
export function remindersFor(st, date, blockId) { return st.reminders?.[date]?.[blockId] || []; }
export function addReminder(st, date, blockId, text) {
  const t = String(text || '').trim(); if (!t) return null;
  st.reminders ||= {};
  const r = { id: uid(), text: t, done: false };
  ((st.reminders[date] ||= {})[blockId] ||= []).push(r);
  return r;
}
export function toggleReminder(st, date, blockId, id) {
  const r = remindersFor(st, date, blockId).find(r => r.id === id);
  if (r) r.done = !r.done;
  return r;
}
export function removeReminder(st, date, blockId, id) {
  const day = st.reminders?.[date]; if (!day?.[blockId]) return;
  day[blockId] = day[blockId].filter(r => r.id !== id);
  if (!day[blockId].length) delete day[blockId];
  if (!Object.keys(day).length) delete st.reminders[date];
}
// ---------- the whole day: a note at the top, and before / after school ----------
// The day's own before / after school wins. Saved empty for one day, it hides the weekly one that day.
export function dayExtras(st, date) {
  const d = st.dayTop?.[date] || {}, w = st.weekTop?.[weekday(date)] || {};
  const key = st.cycle?.on ? dayKey(st, date) : null, c = key != null ? st.weekTop?.['c' + key] || {} : {};
  // This day's own, then every cycle day (Day 1), then every weekday (Fri).
  const pick = k => (k in d ? d[k] : c[k] || w[k]) || '';
  const how = k => k in d ? '' : c[k] ? 'cycle' : w[k] ? 'weekday' : '';
  return { note: d.note || '', before: pick('before'), after: pick('after'),
    beforeWeekly: how('before') === 'weekday', afterWeekly: how('after') === 'weekday',
    beforeCycle: how('before') === 'cycle', afterCycle: how('after') === 'cycle', cycleKey: key };
}
// v: {note, before, after, beforeEvery, afterEvery}. Every: 'weekday' (every Fri), 'cycle' (every Day 1), or ''
// (true counts as 'weekday') for this day only.
export function setDayExtras(st, date, v) {
  st.dayTop ||= {}; st.weekTop ||= {};
  const wd = weekday(date), key = st.cycle?.on ? dayKey(st, date) : null;
  const d = { ...(st.dayTop[date] || {}) }, w = { ...(st.weekTop[wd] || {}) };
  const ck = key != null ? 'c' + key : null, c = ck ? { ...(st.weekTop[ck] || {}) } : {};
  const t = x => String(x || '').trim();
  if (t(v.note)) d.note = t(v.note); else delete d.note;
  for (const k of ['before', 'after']) {
    const val = t(v[k]), every = v[k + 'Every'] === true ? 'weekday' : v[k + 'Every'];
    if (every === 'cycle' && ck) { if (val) c[k] = val; else delete c[k]; delete d[k]; continue; }
    if (every === 'weekday') { if (val) w[k] = val; else delete w[k]; if (ck && c[k] && !val) delete c[k]; delete d[k]; continue; }
    if (val === (c[k] || w[k] || '')) delete d[k]; // same as every week: nothing special that day
    else d[k] = val; // this day only (empty hides the repeating one that day)
  }
  if (Object.keys(d).length) st.dayTop[date] = d; else delete st.dayTop[date];
  if (Object.keys(w).length) st.weekTop[wd] = w; else delete st.weekTop[wd];
  if (ck) { if (Object.keys(c).length) st.weekTop[ck] = c; else delete st.weekTop[ck]; }
}

// Undo a Done / Not done tick on a block, for when the block changes.
export function clearMark(st, date, blockId) {
  const e = st.log[date]?.[blockId];
  if (e) mark(st, date, blockId, e.l, null);
}
// Add a block for one day. replaces: ids of that day's timetable blocks it takes the place of (hidden that day).
export function addOneOff(st, date, data, replaces = []) {
  const x = { id: 'x' + uid(), time: data.time || '', classId: data.classId || null, label: data.label || '', kind: data.classId ? undefined : (data.kind || 'other'), replaces: [...replaces] };
  if (!x.kind) delete x.kind;
  (st.extraBlocks[date] ||= []).push(x);
  if (replaces.length) {
    const ov = st.overrides[date] ||= {};
    for (const id of replaces) { clearMark(st, date, id); ov[id] = SKIP; }
  }
  return x;
}
// Remove a block added for one day, and put back the blocks it took the place of.
export function removeOneOff(st, date, id) {
  const list = st.extraBlocks[date] || [];
  const x = list.find(b => b.id === id); if (!x) return;
  clearMark(st, date, id);
  st.extraBlocks[date] = list.filter(b => b.id !== id);
  if (!st.extraBlocks[date].length) delete st.extraBlocks[date];
  const ov = st.overrides[date];
  if (ov) { for (const r of x.replaces || []) if (ov[r] === SKIP) delete ov[r]; if (!Object.keys(ov).length) delete st.overrides[date]; }
  const back = x.joined && x.replaces?.[0];
  if (st.dayPlans?.[date]?.[id]) { const t = st.dayPlans[date][id]; setDayPlan(st, date, id, ''); if (back) setDayPlan(st, date, back, t); }
  if (st.dayMore?.[date]?.[id]) { const t = st.dayMore[date][id]; setMore(st, date, id, null, ''); if (back) setMore(st, date, back, null, t); }
  // Reminders on it go back to the period each came from (joined periods keep track), else to the first
  // block it replaced, so none are lost.
  const rem = st.reminders?.[date]?.[id];
  if (rem) {
    delete st.reminders[date][id];
    const reps = x.replaces || [];
    for (const r of rem) {
      const to = reps.includes(r.from) ? r.from : reps[0];
      delete r.from;
      if (to) (st.reminders[date][to] ||= []).push(r);
    }
    if (!Object.keys(st.reminders[date]).length) delete st.reminders[date];
  }
}
// ---------- joining two periods into one long one for a day (a 100-minute test) ----------
// The blocks right before and after this one that day, if they touch it (5 minutes or less apart)
// and aren't a break.
export function joinable(st, date, id) {
  const bl = blocksFor(st, date).filter(b => timeRange(b.time)[1] != null);
  const i = bl.findIndex(b => b.id === id); if (i < 0) return [];
  const cur = bl[i], [cs, ce] = timeRange(cur.time), out = [];
  const ok = b => b && !(!b.classId && kindOf(b) === 'break');
  const prev = bl[i - 1], next = bl[i + 1];
  if (ok(prev) && Math.abs(cs - timeRange(prev.time)[1]) <= 5) out.push(prev);
  if (ok(next) && Math.abs(timeRange(next.time)[0] - ce) <= 5) out.push(next);
  return out;
}
// Make the class period `keepId` take in the block `otherId` for one day. It becomes one block added for
// that day, from the first start to the last end. The other block's class carries on from its next period,
// and its reminders come along. Removing the joined block (Split) puts the two back.
export function joinBlocks(st, date, keepId, otherId) {
  const bl = blocksFor(st, date);
  const k = bl.find(b => b.id === keepId), o = bl.find(b => b.id === otherId);
  if (!k || !o || k.id === o.id || !k.classId) return null;
  if (!joinable(st, date, keepId).some(b => b.id === otherId)) return null;
  const [ks, ke] = timeRange(k.time), [os, oe] = timeRange(o.time);
  const reps = [];
  for (const b of [k, o]) {
    clearMark(st, date, b.id);
    if (b.oneOff) { // already a one-day block (say, joined before): take its place and what it replaced
      const x = (st.extraBlocks[date] || []).find(x => x.id === b.id);
      reps.push(...(x?.replaces || []));
      st.extraBlocks[date] = st.extraBlocks[date].filter(x => x.id !== b.id);
      if (!st.extraBlocks[date].length) delete st.extraBlocks[date];
    } else reps.push(b.id);
  }
  const x = addOneOff(st, date, { time: `${clock(Math.min(ks, os))}–${clock(Math.max(ke, oe))}`, classId: k.classId }, reps);
  x.joined = true;
  // That day's typed plan and notes on the kept period carry over; reminders on either come along.
  // Each reminder remembers its own period (from), so Split back puts it there again.
  const moveKey = (k2, b) => {
    const from = b.id, day = st[k2]?.[date]; if (!day || day[from] === undefined) return;
    if (k2 === 'reminders') (day[x.id] ||= []).push(...day[from].map(r => (b.oneOff && r.from) ? r : { ...r, from }));
    else if (day[x.id] === undefined) day[x.id] = day[from];
    delete day[from];
  };
  for (const key of ['dayPlans', 'dayMore', 'reminders']) moveKey(key, k);
  moveKey('reminders', o);
  return x;
}

// The next school day after `date` that has a block for this class.
export function nextClassDate(st, classId, date, limit = 90) {
  let d = addDays(date, 1);
  for (let i = 0; i < limit; i++, d = addDays(d, 1)) if (blocksFor(st, d).some(b => b.classId === classId)) return d;
  return null;
}

// Simulate the plan forward from `today`.
// Returns days[date] = [{block, classId, lessonId, result}] and when[lessonId] = date.
export function plan(st, today, horizon = 200) {
  const queues = {};
  const when = {};
  for (const c of st.classes) {
    queues[c.id] = c.order.filter(id => st.lessons[id] && !st.lessons[id].done);
    for (const id of c.order) if (st.lessons[id]?.done) when[id] = st.lessons[id].done;
  }
  const days = {};
  let d = today;
  for (let i = 0; i < horizon; i++, d = addDays(d, 1)) {
    const blocks = blocksFor(st, d);
    if (!blocks.length) continue;
    const log = i === 0 ? (st.log[d] || {}) : {};
    const used = new Set();
    for (const b of blocks) { const e = log[b.id]; if (e && b.classId && st.lessons[e.l]) used.add(e.l); }
    const out = [];
    for (const b of blocks) {
      if (!b.classId) { out.push({ block: b }); continue; }
      const e = log[b.id];
      if (e && st.lessons[e.l]) {
        out.push({ block: b, classId: b.classId, lessonId: e.l, result: e.r });
        if (e.r === 'done') when[e.l] = d;
        continue;
      }
      const typed = st.dayPlans?.[d]?.[b.id];
      if (typed) { out.push({ block: b, classId: b.classId, lessonId: null, typed }); continue; }
      const q = queues[b.classId] || [];
      const idx = q.findIndex(id => !used.has(id));
      if (idx < 0) { out.push({ block: b, classId: b.classId, lessonId: null }); continue; }
      // A lesson with a start date waits for it, and every lesson after it waits too.
      const hold = st.lessons[q[idx]].startOn;
      if (hold && hold > d) { out.push({ block: b, classId: b.classId, lessonId: null, waitingFor: q[idx] }); continue; }
      const id = q.splice(idx, 1)[0];
      used.add(id);
      if (!when[id]) when[id] = d;
      out.push({ block: b, classId: b.classId, lessonId: id });
    }
    days[d] = out;
  }
  return { days, when };
}

// What happened on a past date, from the log.
export function pastDay(st, date) {
  const log = st.log[date] || {};
  return blocksFor(st, date).map(b => {
    const e = log[b.id];
    const typed = b.classId && !(e && st.lessons[e.l]) ? st.dayPlans?.[date]?.[b.id] : undefined;
    return { block: b, classId: b.classId, lessonId: e && st.lessons[e.l] ? e.l : null, result: typed ? undefined : e?.r || (b.classId ? 'unrecorded' : undefined), ...(typed ? { typed } : {}) };
  });
}

// Where each of today's blocks is in the day at `now` (minutes after midnight): 'past', 'now', 'next' (what's
// coming up, through the next class) or 'later'. null when the day is over or the blocks have no times.
export function dayPhases(blocks, now) {
  const times = blocks.map(b => timeRange(b.time));
  if (!times.length || times.some(t => t[0] === 9999)) return null;
  const ends = times.map(([s, e], i) => e ?? times[i + 1]?.[0] ?? s + 40);
  if (now >= Math.max(...ends)) return null;
  let found = false; // the next class
  return times.map(([s], i) => {
    if (ends[i] <= now) return 'past';
    if (s <= now) return 'now';
    if (found) return 'later';
    if (blocks[i].classId) found = true;
    return 'next';
  });
}
// Mark every lesson that has no mark yet as done. entries: plan().days[date]. Returns how many.
export function markAllDone(st, date, entries) {
  const open = entries.filter(e => e.lessonId && !e.result);
  for (const e of open) mark(st, date, e.block.id, e.lessonId, 'done');
  return open.length;
}
// Date anchors a class won't reach in time: [{a, by}], by = how many classes short, soonest first.
export function behindAnchors(st, today, pl) {
  return st.anchors.filter(a => a.lastLessonId && a.date >= today).sort((x, y) => x.date.localeCompare(y.date))
    .map(a => ({ a, by: -anchorStatus(st, a, today, pl).spare })).filter(x => x.by > 0);
}
// A class colour dark enough for white text on it (and for text in that colour on white): 4.5 to 1.
export function readableColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return hex;
  let rgb = [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  while (1.05 / (lum(rgb) + 0.05) < 4.5) rgb = rgb.map(v => Math.floor(v * 0.95));
  return '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
}

// Class periods on recent school days that were never ticked, each with the lesson it most likely was:
// the class's lessons still to teach, in order. Only periods since the class's last tick count, because
// after a later tick there's no telling. Returns {date: {blockId: lessonId}}.
export function missedLessons(st, today, back = 5) {
  if (!Object.keys(st.log).length) return {}; // hasn't started ticking yet
  const dates = [];
  for (let i = 1; i <= 60 && dates.length < back; i++) { const d = addDays(today, -i); if (blocksFor(st, d).length) dates.unshift(d); }
  const last = {}, queues = {}, out = {};
  for (const d of Object.keys(st.log)) for (const e of Object.values(st.log[d])) {
    const c = st.lessons[e.l]?.classId; if (c && d > (last[c] || '')) last[c] = d;
  }
  for (const c of st.classes) queues[c.id] = c.order.filter(id => st.lessons[id] && !st.lessons[id].done);
  for (const d of dates) for (const b of blocksFor(st, d)) {
    if (!b.classId || d < (last[b.classId] || '') || st.log[d]?.[b.id] || dayPlanFor(st, d, b.id)) continue;
    const q = queues[b.classId] || [], hold = st.lessons[q[0]]?.startOn;
    if (!q.length || (hold && hold > d)) continue;
    (out[d] ||= {})[b.id] = q.shift();
  }
  return out;
}

export function nextSchoolDays(st, from, n, includeFrom = false) {
  const out = []; let d = includeFrom ? from : addDays(from, 1);
  for (let i = 0; i < 120 && out.length < n; i++, d = addDays(d, 1)) if (blocksFor(st, d).length) out.push(d);
  return out;
}

export function anchorStatus(st, a, today, pl) {
  const cls = getClass(st, a.classId);
  const blockDates = [];
  let held = 0, heldUntil = null;
  for (let d = today; d < a.date; d = addDays(d, 1)) {
    for (const e of pl.days[d] || []) {
      if (e.classId !== a.classId) continue;
      if (d === today && e.result) continue; // already used today
      // Held back by a start date, so not a class you can teach in. Counted, so the banner can say why.
      if (e.waitingFor) { held++; heldUntil = st.lessons[e.waitingFor]?.startOn || heldUntil; continue; }
      blockDates.push(d);
    }
  }
  const avail = blockDates.length;
  let needed = 0;
  if (cls) {
    const idx = a.lastLessonId ? cls.order.indexOf(a.lastLessonId) : -1;
    const upto = idx >= 0 ? cls.order.slice(0, idx + 1) : [];
    needed = upto.filter(id => st.lessons[id] && !st.lessons[id].done).length;
  }
  const review = Number(a.review) || 0;
  const spare = avail - needed - review;
  const endIdx = avail - review - 1;
  return {
    avail, needed, review, spare, held, heldUntil,
    endBy: endIdx >= 0 ? blockDates[endIdx] : null,
    projected: a.lastLessonId ? pl.when[a.lastLessonId] || null : null,
    past: a.date < today,
    daysAway: Math.round((parseISO(a.date) - parseISO(today)) / 86400000),
  };
}

// ---------- editing the order ----------
export function removeFromOrder(st, id) {
  for (const c of st.classes) { const i = c.order.indexOf(id); if (i >= 0) c.order.splice(i, 1); }
}
export function moveLesson(st, classId, id, newIndex) {
  const c = getClass(st, classId); const i = c.order.indexOf(id); if (i < 0) return;
  c.order.splice(i, 1);
  c.order.splice(Math.max(0, Math.min(newIndex, c.order.length)), 0, id);
}
export function swapLessons(st, classId, a, b) {
  const c = getClass(st, classId); const i = c.order.indexOf(a), j = c.order.indexOf(b);
  if (i < 0 || j < 0) return; c.order[i] = b; c.order[j] = a;
}
// Order changes made in the app (swap two lessons, teach one before another). The Sheet owns the order of its
// lessons and rebuilds it on every refresh, so these are kept and done again after each refresh.
function doTweak(order, t) {
  if (t.swap) { const i = order.indexOf(t.swap[0]), j = order.indexOf(t.swap[1]); if (i < 0 || j < 0) return false; [order[i], order[j]] = [order[j], order[i]]; return true; }
  const i = order.indexOf(t.move); if (i < 0 || order.indexOf(t.before) < 0) return false;
  order.splice(i, 1); order.splice(order.indexOf(t.before), 0, t.move); return true;
}
export function tweakOrder(st, classId, t) {
  const c = getClass(st, classId); if (!c || !doTweak(c.order, t)) return false;
  ((st.orderTweaks ||= {})[classId] ||= []).push(t);
  return true;
}
// Do the kept order changes again (after a Sheet refresh). Drops ones whose lessons are gone or all done.
// Returns how many were dropped while still needed (a lesson renamed or taken out in the Sheet), so the
// teacher can be told; ones whose lessons are all done are simply finished, not counted.
export function reapplyTweaks(st, classId) {
  const c = getClass(st, classId), list = st.orderTweaks?.[classId]; if (!c || !list) return 0;
  const ids = t => t.swap || [t.move, t.before];
  let lost = 0;
  st.orderTweaks[classId] = list.filter(t => {
    if (ids(t).every(id => st.lessons[id]?.done)) return false;
    if (ids(t).every(id => st.lessons[id]) && doTweak(c.order, t)) return true;
    lost++; return false;
  });
  if (!st.orderTweaks[classId].length) delete st.orderTweaks[classId];
  return lost;
}
export function newLesson(st, classId, data, index) {
  const c = getClass(st, classId);
  const l = { id: uid(), classId, unitId: data.unitId || null, title: data.title || 'Untitled lesson', note: data.note || '',
    details: data.details || '', links: (data.links || []).map(x => ({ ...x })), done: null, extra: !!data.extra };
  if (data.more) l.more = String(data.more);
  st.lessons[l.id] = l;
  const at = index == null ? c.order.length : Math.max(0, Math.min(index, c.order.length));
  c.order.splice(at, 0, l.id);
  return l;
}
export function deleteLesson(st, id) {
  removeFromOrder(st, id); delete st.lessons[id];
  for (const a of st.anchors) if (a.lastLessonId === id) a.lastLessonId = null;
}
// Index of the first lesson not done (where "next" imports go).
export function firstPendingIndex(st, classId) {
  const c = getClass(st, classId); const i = c.order.findIndex(id => !st.lessons[id]?.done);
  return i < 0 ? c.order.length : i;
}
// Contiguous unit segments in a class's order.
export function segments(st, classId) {
  const c = getClass(st, classId); const segs = [];
  c.order.forEach((id, i) => {
    const u = st.lessons[id]?.unitId || null; const last = segs[segs.length - 1];
    if (last && last.unitId === u) last.ids.push(id); else segs.push({ unitId: u, start: i, ids: [id] });
  });
  return segs;
}
export function moveSegment(st, classId, segIndex, dir) {
  const c = getClass(st, classId); const segs = segments(st, classId);
  const j = segIndex + dir; if (j < 0 || j >= segs.length) return;
  [segs[segIndex], segs[j]] = [segs[j], segs[segIndex]];
  c.order = segs.flatMap(s => s.ids);
}
export function copyLessonsTo(st, ids, toClassId, unitTitle, index) {
  let unitId = null;
  if (unitTitle) { unitId = uid(); st.units[unitId] = { id: unitId, title: unitTitle, classId: toClassId }; }
  let at = index;
  return ids.map(id => {
    const src = st.lessons[id];
    const l = newLesson(st, toClassId, { ...src, unitId }, at);
    if (at != null) at++;
    return l;
  });
}

// ---------- start dates ----------
// The same lesson in other classes (e.g. Science 8A and 8B): same unit name, and the same title or the
// same imported lesson (so a lesson renamed in one class still matches). With wholeUnit, it is the
// first lesson not done yet in that class's unit of the same name.
export function matchingLessons(st, lessonId, { wholeUnit = false } = {}) {
  const l = st.lessons[lessonId]; if (!l) return [];
  const ut = norm(st.units[l.unitId]?.title), tt = norm(l.title);
  const key = l.srcKey ? l.srcKey.slice(l.srcKey.indexOf(':') + 1) : null;
  const out = [];
  for (const c of st.classes) {
    if (c.id === l.classId) continue;
    const id = c.order.find(id => {
      const m = st.lessons[id];
      if (!m || m.done || norm(st.units[m.unitId]?.title) !== ut) return false;
      if (wholeUnit) return true;
      return norm(m.title) === tt || (key && m.srcKey && m.srcKey.slice(m.srcKey.indexOf(':') + 1) === key);
    });
    if (id) out.push(id);
  }
  return out;
}
// First lesson of a unit segment that isn't done yet.
export function firstPendingInSegment(st, seg) {
  return seg?.ids.find(id => st.lessons[id] && !st.lessons[id].done) || null;
}
// date: 'YYYY-MM-DD' to hold the lesson (and everything after it) until then, or null to clear.
export function setStartDate(st, ids, date) {
  for (const id of ids) {
    const l = st.lessons[id]; if (!l) continue;
    if (date) l.startOn = date; else delete l.startOn;
  }
}

// ---------- marking ----------
export function mark(st, date, blockId, lessonId, result) {
  const log = st.log[date] || (st.log[date] = {});
  const prev = log[blockId];
  if (prev && prev.l !== lessonId && st.lessons[prev.l]?.done === date && prev.r === 'done') st.lessons[prev.l].done = null;
  if (!result || (prev && prev.l === lessonId && prev.r === result)) {
    delete log[blockId];
    if (st.lessons[lessonId]?.done === date) st.lessons[lessonId].done = null;
    if (!Object.keys(log).length) delete st.log[date];
    return null;
  }
  log[blockId] = { l: lessonId, r: result };
  if (st.lessons[lessonId]) { st.lessons[lessonId].done = result === 'done' ? date : null; delete st.lessons[lessonId].cancelled; }
  return result;
}

// ---------- cancelling a lesson ----------
// A cancelled lesson is never taught: it leaves the class's queue like a done one (kept through Sheet
// refreshes, hidden with the done lessons in Plans) and the next lesson takes its period.
// It is stored as done on the day it was cancelled, with cancelled: true.
export function cancelLesson(st, date, blockId, lessonId) {
  const l = st.lessons[lessonId]; if (!l) return;
  const e = st.log[date]?.[blockId];
  if (e && e.l === lessonId) mark(st, date, blockId, lessonId, null);
  l.done = date; l.cancelled = true;
}
// Put a cancelled lesson back in the queue, in its old place.
export function restoreLesson(st, lessonId) {
  const l = st.lessons[lessonId]; if (!l) return;
  l.done = null; delete l.cancelled;
}

// ---------- import parsing ----------
const URL_RE = /https?:\/\/[^\s<>"'|)\]]+/g;
const MD_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;

export function linkLabel(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'docs.google.com') {
      if (u.pathname.startsWith('/document')) return 'Doc';
      if (u.pathname.startsWith('/presentation')) return 'Slides';
      if (u.pathname.startsWith('/spreadsheets')) return 'Sheet';
      if (u.pathname.startsWith('/forms')) return 'Form';
      if (u.pathname.startsWith('/drawings')) return 'Drawing';
    }
    if (u.hostname === 'forms.gle') return 'Form';
    if (u.hostname === 'drive.google.com') return u.pathname.includes('/folders/') ? 'Folder' : 'Drive file';
    if (u.hostname.includes('youtube.com') || u.hostname === 'youtu.be') return 'Video';
    if (u.hostname === 'classroom.google.com') return 'Classroom';
    return u.hostname.replace(/^www\./, '');
  } catch { return 'Link'; }
}

export function safeUrl(url) {
  try { const u = new URL(url.trim()); return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : null; } catch { return null; }
}

// Pull links out of one cell. Returns {text, links}.
export function extractLinks(cell) {
  const links = [];
  let text = cell.replace(MD_LINK_RE, (_, label, url) => {
    const u = safeUrl(url); if (u) links.push({ label: label.trim() && !/^https?:/.test(label.trim()) ? label.trim() : linkLabel(u), url: u });
    return '';
  });
  text = text.replace(URL_RE, url => { const u = safeUrl(url.replace(/[.,;]+$/, '')); if (u) links.push({ label: linkLabel(u), url: u }); return ''; });
  // A cell that only had link words left (e.g. "Slides:"), clean up separators.
  text = text.replace(/\s+/g, ' ').replace(/^[\s,;:–-]+|[\s,;:–-]+$/g, '').trim();
  return { text, links };
}

export function splitRow(line) {
  if (line.includes('\t')) return line.split('\t');
  return line.split('|');
}

export function parseCSV(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const HEADER_RE = /^(lesson|lessons|title|lesson title|#|no\.?|day)$/i;

export function rowsToLessons(rows) {
  const out = [];
  for (const cells of rows) {
    const parts = cells.map(c => extractLinks(String(c || '')));
    const texts = parts.map(p => p.text).filter(Boolean);
    const links = parts.flatMap(p => p.links);
    // Drop a leading cell that is only a number ("1", "Lesson 3").
    while (texts.length > 1 && /^(lesson\s*)?\d+[.):]?$/i.test(texts[0])) texts.shift();
    if (!texts.length && !links.length) continue;
    let title = (texts[0] || '').replace(/^(lesson\s*)?\d+\s*[.):–-]\s*/i, '').replace(/^[-*•]\s*/, '').trim();
    if (!title && links.length) title = links[0].label;
    if (HEADER_RE.test(title) && !links.length) continue;
    out.push({ title, note: texts[1] || '', details: texts.slice(2).join('\n'), links });
  }
  return out;
}

export function parseLessonText(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).filter(l => !l.startsWith('#'));
  return rowsToLessons(lines.map(splitRow));
}

// ---------- keeping a unit or class in step with a changed source (Sheet or re-pasted unit) ----------
export const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function hash(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; return h.toString(36); }

export function unitFor(st, classId, title) {
  if (!title) return null;
  const u = Object.values(st.units).find(u => u.classId === classId && norm(u.title) === norm(title));
  if (u) return u.id;
  const id = 'u' + hash(classId + '|' + norm(title));
  st.units[id] = { id, title, classId };
  return id;
}

// rows: ordered [{unit, title, note, details, links}]. oldIds: the lessons being replaced (in order).
// Lessons are matched by a key (unit + title + repeat number). Matched lessons keep their id and progress.
// Lessons added in the app (no key) stay right after the lesson they followed.
// Returns the new ordered id list. Keyed lessons that vanished are deleted unless already done.
export function mergeRows(st, classId, oldIds, rows, prefix) {
  const seen = {};
  const keyed = rows.map(r => {
    const base = norm(r.unit) + '|' + norm(r.title);
    seen[base] = (seen[base] || 0) + 1;
    return { r, key: prefix + ':' + base + '#' + seen[base] };
  });
  const newKeys = new Set(keyed.map(k => k.key));
  const byKey = {};
  const mine = l => !!l?.srcKey && l.srcKey.startsWith(prefix + ':');
  for (const id of oldIds) { const l = st.lessons[id]; if (mine(l)) byKey[l.srcKey] = l; }
  // Extras ride along after the last surviving keyed lesson before them. So do done lessons that left the
  // source: they stay where they were, not jump to the top of the list.
  const attach = new Map(); let last = null;
  for (const id of [...oldIds]) { // a copy: deleteLesson takes ids out of the class's order, often this same list
    const l = st.lessons[id]; if (!l) continue;
    if (mine(l) && newKeys.has(l.srcKey)) { last = l.srcKey; continue; }
    if (mine(l) && !l.done) { deleteLesson(st, id); continue; }
    if (!attach.has(last)) attach.set(last, []);
    attach.get(last).push(id);
  }
  const out = [...(attach.get(null) || [])];
  for (const { r, key } of keyed) {
    let l = byKey[key];
    if (!l) {
      const id = 's' + hash(classId + '|' + key);
      l = st.lessons[id] || { id, classId, done: null, extra: false };
      st.lessons[id] = l;
    }
    Object.assign(l, { classId, srcKey: key, unitId: unitFor(st, classId, r.unit), title: r.title, note: r.note || '', details: r.details || '', links: r.links || [] });
    out.push(l.id, ...(attach.get(key) || []));
  }
  return out;
}

// ---------- Google Sheet rows ----------
const COLS = {
  class: /^(class|subject|course)$/, unit: /^unit/, title: /^(lesson|title|topic|lesson title)$/,
  note: /^(short note|note|notes|summary|what)$/, details: /^(instructions|full instructions|details|description|plan)$/,
  links: /^(links?|files?|resources?|materials?)$/,
};
export function parseLinksCell(text) {
  const links = [];
  for (const line of String(text || '').split(/\n/)) {
    if (/\]\(https?:/.test(line)) /* [label](url) style */ { links.push(...extractLinks(line).links); continue; }
    let prev = 0;
    for (const m of line.matchAll(URL_RE)) {
      const u = safeUrl(m[0].replace(/[.,;]+$/, ''));
      const label = line.slice(prev, m.index).replace(/^[\s,;•|-]+|[\s:–-]+$/g, '').trim();
      prev = m.index + m[0].length;
      if (u) links.push({ label: label || linkLabel(u), url: u });
    }
  }
  return links;
}
export function classesMatching(st, text) {
  const t = norm(text); if (!t) return [];
  const exact = st.classes.filter(c => norm(c.subject + ' ' + c.section) === t);
  if (exact.length) return exact.map(c => c.id);
  // "Science" (both sections), "Science 8A 8B", "Drama/Dance 8B"
  return st.classes.filter(c => {
    const subj = norm(c.subject);
    if (!(t.startsWith(subj) || subj.startsWith(t.split(' ')[0]))) return false;
    const rest = t.slice(t.startsWith(subj) ? subj.length : t.split(' ')[0].length).trim();
    return !rest || rest.split(' ').includes(norm(c.section));
  }).map(c => c.id);
}
// table: array of rows (arrays of cells), first row is the header. Returns {byClass: {classId: rows[]}, problems: []}
export function sheetRows(st, table, defaultClass) {
  const problems = [];
  const hi = table.findIndex(r => r.some(c => COLS.title.test(norm(c))));
  if (hi < 0) return { byClass: {}, problems: ['No “Lesson” column header found.'] };
  const head = table[hi].map(c => norm(c));
  const col = {}; for (const k in COLS) col[k] = head.findIndex(h => COLS[k].test(h));
  const byClass = {}; let unit = '';
  for (const r of table.slice(hi + 1)) {
    const get = k => col[k] >= 0 ? String(r[col[k]] ?? '').trim() : '';
    const title = get('title'); if (get('unit')) unit = get('unit');
    if (!title) continue;
    const cls = get('class') || defaultClass || '';
    const ids = classesMatching(st, cls);
    if (!ids.length) { if (!problems.includes(cls)) problems.push(cls ? `No class called “${cls}”` : 'Rows without a Class'); continue; }
    const row = { unit, title, note: get('note'), details: get('details'), links: parseLinksCell(get('links')) };
    for (const id of ids) (byClass[id] ||= []).push(row);
  }
  return { byClass, problems };
}

// ---------- two devices ----------
// The same text for the same content, whatever order the keys were added in.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(x => canon(x ?? null)).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v) ?? 'null';
}
// What counts as a change to sync: everything but the save time and when this device last read the Sheet.
export function contentKey(st) {
  return canon({ ...st, updatedAt: 0, sheet: { ...st.sheet, lastSync: 0, lastError: '' } });
}
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const hasIds = a => Array.isArray(a) && a.every(x => isObj(x) && x.id);
const isIdList = a => Array.isArray(a) && a.every(x => typeof x === 'string');
function merge(base, win, lose) {
  const b = canon(base), w = canon(win), l = canon(lose);
  if (w === l || l === b) return win;
  if (w === b) return lose;
  if (isObj(win) && isObj(lose)) {
    const from = isObj(base) ? base : {}, out = {};
    for (const k of new Set([...Object.keys(win), ...Object.keys(lose)])) {
      const v = merge(from[k], win[k], lose[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  // A list of things with ids (classes, reminders) or of ids (lesson order): the newer list's order, plus what
  // only the other device added, minus what only the other device removed.
  const things = hasIds(win) && hasIds(lose);
  if (things || (isIdList(win) && isIdList(lose))) {
    const id = x => things ? x.id : x, was = Array.isArray(base) ? base : [];
    const find = (list, i) => list.find(x => id(x) === i);
    const out = win.filter(x => find(lose, id(x)) || !find(was, id(x))).map(x => things && find(lose, x.id) ? merge(find(was, x.id), x, find(lose, x.id)) : x);
    lose.forEach((x, i) => {
      if (find(win, id(x)) || find(was, id(x))) return;
      const before = lose.slice(0, i).reverse().find(y => find(out, id(y)));
      out.splice(before ? out.findIndex(y => id(y) === id(before)) + 1 : 0, 0, x);
    });
    return out;
  }
  return win;
}
// Put together changes made on two devices since they last matched (base). Where both changed the very same
// thing, the later save wins.
export function mergeStates(base, a, b) {
  const [win, lose] = (a.updatedAt || 0) >= (b.updatedAt || 0) ? [a, b] : [b, a];
  const out = structuredClone(merge(base, win, lose));
  for (const c of out.classes) c.order = [...new Set(c.order)].filter(id => out.lessons[id]);
  out.updatedAt = Math.max(a.updatedAt || 0, b.updatedAt || 0) + 1;
  return out;
}
