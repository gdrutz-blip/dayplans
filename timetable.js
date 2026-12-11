// Timetable import: turn a pasted timetable grid (from Word, Google Docs, a .txt or .csv file)
// into Day 1-N blocks, and the school-year calendar that keeps the day cycle on real dates.
// Pure logic: no DOM, no network.
import { norm, uid, addDays, weekday, parseCSV, guessKind } from './engine.js?v=17';

// ---------- built-in data ----------

// YRDSB 2026-2027 elementary school year calendar (regular schools), from
// https://www2.yrdsb.ca/sites/default/files/2026-04/2026-2027-All-Elem-Reg-SS-Calendar.pdf
// Only days with no school for elementary students. Secondary-only PA days are left out.
export const YRDSB_ELEM_2026_27 = {
  name: 'YRDSB 2026–27 elementary calendar',
  firstDay: '2026-09-08',
  lastDay: '2027-06-29', // early release
  noSchool: [
    { date: '2026-09-02', to: '2026-09-03', label: 'PA Day' },
    { date: '2026-09-07', to: null, label: 'Labour Day' },
    { date: '2026-10-12', to: null, label: 'Thanksgiving' },
    { date: '2026-10-26', to: null, label: 'PA Day' },
    { date: '2026-11-20', to: null, label: 'PA Day' },
    { date: '2026-12-21', to: '2027-01-01', label: 'Winter Break' },
    { date: '2027-01-15', to: null, label: 'PA Day' },
    { date: '2027-02-15', to: null, label: 'Family Day' },
    { date: '2027-03-15', to: '2027-03-19', label: 'March Break' },
    { date: '2027-03-26', to: null, label: 'Good Friday' },
    { date: '2027-03-29', to: null, label: 'Easter Monday' },
    { date: '2027-05-24', to: null, label: 'Victoria Day' },
    { date: '2027-06-04', to: null, label: 'PA Day' },
    { date: '2027-06-30', to: null, label: 'PA Day' },
    { date: '2027-07-01', to: '2027-08-31', label: 'Summer' },
  ],
};

// The 2026-27 Day 1-5 teacher timetable, in the same grid format a pasted table uses.
// Blank cells continue the period above (merged cells in the original).
export const MY_TIMETABLE_2026_27 = [
  '| Period | Day 1 | Day 2 | Day 3 | Day 4 | Day 5 |',
  '| Period 1 9:00 - 9:40am | Science 8A | Science 8B | Phys Ed 8B | Phys Ed 8A | Prep |',
  '| Period 2 9:40 - 10:00am | Math 8A | Math 8A | | | Lit Support |',
  '| Period 3 10:00 - 10:40am | | | Science 8A | Science 8B | Drama / Dance 8B |',
  '| Recess 10:40 - 11:10am | | | | | |',
  '| Period 4 11:10am - 11:50am | Prep | Prep | Science 8B | Prep | Prep |',
  '| Period 5 11:50am - 12:10pm | | | Math 8A | Math 8A | Math 8A |',
  '| Period 6 12:10 - 12:50pm | Drama / Dance 8A | Science 8A | | | |',
  '| Lunch 12:50 - 1:50pm | | | | | |',
  '| Period 7 - 9 1:50 - 3:30pm | Language 8A | Language 8A | Language 8A | Language 8A | Language 8A |',
].join('\n');

// ---------- parsing a grid ----------

const DAYNAMES = { mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5 };
const BREAK_RE = /\b(recess|lunch|nutrition|break)\b/i;
const TIME_RE = /(\d{1,2})(?:[:.](\d{2})|(\d{2}))\s*(a\.?m\.?|p\.?m\.?|m\b)?/gi;

function cleanCell(c) {
  return String(c ?? '').replace(/\*\*|__/g, '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

function toTable(text) {
  const t = String(text || '');
  const lines = t.split(/\r?\n/);
  if (!t.includes('\t') && !t.includes('|') && t.includes(',')) return parseCSV(t);
  return lines.map(line => {
    if (line.includes('\t')) return line.split('\t');
    if (!line.includes('|')) return [line];
    let cells = line.split('|');
    if (/^\s*\|/.test(line)) cells = cells.slice(1);
    if (/\|\s*$/.test(line)) cells = cells.slice(0, -1);
    return cells;
  });
}

function dayOf(cell) {
  const c = cleanCell(cell).toLowerCase();
  let m = /^day\s*(\d{1,2})$/.exec(c); if (m) return Number(m[1]);
  m = /^(\d{1,2})$/.exec(c); if (m) return Number(m[1]);
  return DAYNAMES[c.replace(/[^a-z]/g, '')] || null;
}

// "9:00 - 9:40am" -> ['9:00', '9:40']; "1:50 - 330pm" -> ['1:50', '3:30']
export function timesIn(text) {
  const out = [];
  for (const m of String(text).matchAll(TIME_RE)) {
    const h = Number(m[1]), mm = m[2] || m[3];
    if (!m[2] && !m[4]) continue; // "227" is a room number, "330pm" is a time
    if (h < 1 || h > 23 || Number(mm) > 59) continue;
    out.push(`${h > 12 ? h - 12 : h}:${mm}`);
  }
  return out;
}
function timeRange(a, b) { return a && b ? `${a}–${b}` : a || ''; }

// Returns { nDays, rows: [{label, start, end, isBreak, cells: [text per day]}], problems }
export function parseTimetable(text) {
  const table = toTable(text).map(r => r.map(cleanCell));
  const problems = [];
  const hi = table.findIndex(r => r.slice(1).filter(c => dayOf(c)).length >= 2);
  let cols; // cols[i] = day number for column i+1
  let body;
  if (hi >= 0) {
    cols = table[hi].slice(1).map(dayOf);
    body = table.slice(hi + 1);
  } else {
    const width = Math.max(0, ...table.map(r => r.length)) - 1;
    cols = Array.from({ length: width }, (_, i) => i + 1);
    body = table;
  }
  const nDays = Math.max(0, ...cols.filter(Boolean));
  const rows = [];
  for (const r of body) {
    if (!r.some(Boolean)) continue;
    if (r.every(c => !c || /^:?-{2,}:?$/.test(c))) continue; // markdown separator
    const head = r[0] || '';
    const times = timesIn(head);
    const label = head.replace(TIME_RE, '').replace(/\s*[-–—]\s*$/, '').replace(/\s*[-–—]\s*[-–—]\s*/g, ' ').replace(/[\s,]+$/, '').trim();
    const cells = Array(nDays).fill('');
    cols.forEach((d, i) => { if (d) cells[d - 1] = r[i + 1] || ''; });
    if (!times.length && !cells.some(Boolean)) continue; // a title line such as the teacher's name
    rows.push({ label, start: times[0] || '', end: times[1] || '', isBreak: BREAK_RE.test(label) && !cells.some(Boolean), cells });
  }
  if (!nDays) problems.push('No Day 1, Day 2… columns found.');
  if (!rows.length) problems.push('No periods found.');
  return { nDays, rows, problems };
}

// ---------- reading a cell ----------

const ALIASES = [
  ['phys ed', ['pe', 'gym', 'phys ed', 'physical education', 'health and physical education', 'hpe']],
  ['drama dance', ['drama', 'dance', 'drama dance', 'the arts drama', 'the arts dance']],
  ['math', ['math', 'maths', 'mathematics']],
  ['language', ['language', 'english', 'ela']],
  ['science', ['science', 'science and technology']],
];
const hasPhrase = (hay, phrase) => (' ' + hay + ' ').includes(' ' + phrase + ' ');

// What subject a cell names, and the words left over (a section like "8A", or a teacher's name).
export function readCell(st, text) {
  const t = norm(text);
  if (!t) return null;
  const subjects = [...new Set(st.classes.map(c => norm(c.subject)))];
  let subject = null, used = '';
  // Longest class subject that appears in the cell, then the common aliases.
  for (const s of [...subjects].sort((a, b) => b.length - a.length)) if (hasPhrase(t, s)) { subject = s; used = s; break; }
  if (!subject) {
    for (const [canon, alts] of ALIASES) {
      const target = subjects.find(s => s === canon || hasPhrase(s, canon) || hasPhrase(canon, s));
      if (!target) continue;
      const hit = [...alts].sort((a, b) => b.length - a.length).find(a => hasPhrase(t, a));
      if (hit) { subject = target; used = hit; break; }
    }
  }
  if (!subject) return { subject: null, text };
  const rest = (' ' + t + ' ').replace(' ' + used + ' ', ' ').trim().split(' ').filter(Boolean);
  const sections = st.classes.filter(c => norm(c.subject) === subject).map(c => norm(c.section));
  const section = rest.find(w => sections.includes(w)) || null;
  const words = rest.filter(w => w !== section && !/^(and|with|in|room|rm|\d+)$/.test(w));
  return { subject, section, who: words.join(' ') || null, text };
}

// Names written in cells in place of a section (e.g. the homeroom teacher), with a first guess
// at which section each means: a name that sits beside a subject taught to only one section.
export function namesToMap(st, parsed) {
  const names = new Map();
  for (const r of parsed.rows) for (const c of r.cells) {
    const x = readCell(st, c);
    if (!x?.subject || x.section || !x.who) continue;
    const secs = st.classes.filter(k => norm(k.subject) === x.subject).map(k => k.section);
    if (!names.has(x.who)) names.set(x.who, null);
    if (secs.length === 1 && !names.get(x.who)) names.set(x.who, secs[0]);
  }
  const allSecs = [...new Set(st.classes.map(c => c.section))];
  const taken = new Set([...names.values()].filter(Boolean));
  for (const [n, s] of names) if (!s) { const free = allSecs.find(x => !taken.has(x)); names.set(n, free || allSecs[0] || null); if (free) taken.add(free); }
  return Object.fromEntries(names);
}

// Day number -> [{time, classId|null, label, kind}], plus cells it couldn't place.
// Blank cells continue the block above (merged cells come through blank when copied).
export function toBlocks(st, parsed, nameMap = {}) {
  const days = {}; const problems = [];
  for (let d = 1; d <= parsed.nDays; d++) {
    const out = []; let open = null;
    for (const r of parsed.rows) {
      if (r.isBreak) {
        out.push({ start: r.start, end: r.end, classId: null, label: r.label || 'Break', kind: 'break' });
        open = null; continue;
      }
      const cell = r.cells[d - 1];
      if (!cell) { if (open && r.end) open.end = r.end; continue; }
      const x = readCell(st, cell);
      let classId = null, label = cell;
      if (x?.subject) {
        const opts = st.classes.filter(c => norm(c.subject) === x.subject);
        const sec = x.section || (x.who && nameMap[x.who] ? norm(nameMap[x.who]) : null);
        const c = opts.length === 1 && !sec ? opts[0] : opts.find(c => norm(c.section) === sec);
        if (c) { classId = c.id; label = ''; }
        else if (!problems.includes(cell)) problems.push(cell);
      }
      open = { start: r.start, end: r.end, classId, label, kind: classId ? undefined : guessKind(label) };
      out.push(open);
    }
    days[d] = out.map(b => ({ time: timeRange(b.start, b.end), classId: b.classId, label: b.label, ...(b.classId ? {} : { kind: b.kind }) }));
  }
  return { days, problems };
}

// ---------- applying ----------

function isOff(noSchool, date) {
  const wd = weekday(date);
  if (wd === 0 || wd === 6) return true;
  return noSchool.some(x => x.date === date || (x.to && x.date <= date && date <= x.to));
}
export function mergedNoSchool(current, extra) {
  const have = new Set(current.map(n => n.date));
  return [...current, ...extra.filter(n => !have.has(n.date)).map(n => ({ ...n }))];
}
// Cycle day of `date` when `firstDay` is Day 1 (school days only), or null if no school.
export function cycleDayFrom(firstDay, date, noSchool, length = 5) {
  if (date < firstDay || isOff(noSchool, date)) return null;
  let k = 0;
  for (let d = firstDay; d < date; d = addDays(d, 1)) if (!isOff(noSchool, d)) k++;
  return (k % length) + 1;
}
export function nextSchoolDay(date, noSchool) {
  let d = date;
  for (let i = 0; i < 400 && isOff(noSchool, d); i++) d = addDays(d, 1);
  return d;
}

// Replace the timetable. Blocks keep their old id when the same day has the same class at the
// same start time, so past ticks stay attached (and notes on Prep and Other blocks stay too).
export function applyTimetable(st, days, { nDays, noSchool, anchorDate, anchorDay }) {
  const start = t => (/^(\d{1,2}:\d{2})/.exec(t || '') || [])[1] || t;
  for (let d = 1; d <= nDays; d++) {
    const old = [...(st.timetable[d] || [])];
    st.timetable[d] = (days[d] || []).map(b => {
      const i = old.findIndex(o => o.classId === b.classId && start(o.time) === start(b.time) && (b.classId || o.label === b.label));
      const was = i >= 0 ? old.splice(i, 1)[0] : null;
      const out = { id: was ? was.id : uid(), time: b.time, classId: b.classId, label: b.label };
      if (!b.classId) { out.kind = b.kind || guessKind(b.label); if (was?.notes) out.notes = was.notes; }
      return out;
    });
  }
  for (const k of Object.keys(st.timetable)) if (Number(k) > nDays) delete st.timetable[k];
  if (noSchool) st.noSchool = mergedNoSchool(st.noSchool, noSchool);
  if (nDays !== 5 || anchorDate) {
    st.cycle = { ...st.cycle, on: true, length: nDays };
    if (anchorDate) { st.cycle.anchorDate = anchorDate; st.cycle.anchorDay = anchorDay || 1; }
  }
  return st;
}
