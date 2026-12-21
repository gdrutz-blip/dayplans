// One school day, laid out for a person: what the supply plan and the day sheet both show.
// No DOM, no network.
import * as E from './engine.js?v=41';

// Lesson details are free text. Lines that start with a known label ("Prep: …", "Steps:") are pulled out,
// so the supply plan and day sheet can show materials, the exit ticket and the steps on their own.
const LABELS = {
  goal: /^(learning goals?|goal)$/i, sc: /^success criteria$/i, flow: /^flow$/i, exit: /^(exit ticket|exit)$/i,
  prep: /^(prep|preparation|materials?|materials? (and|&) prep(aration)?|setup|set-?up)$/i, note: /^(notes?|important)$/i,
  files: /^files?$/i, key: /^(key ideas?|core takeaways?)$/i, steps: /^(steps|instructions|procedure|plan)$/i,
};
export function lessonParts(details) {
  const out = { other: [] };
  let cur = null;
  for (const raw of String(details || '').split('\n')) {
    const m = /^([A-Za-z][A-Za-z &-]{1,28}):\s*(.*)$/.exec(raw.trim());
    const key = m && Object.keys(LABELS).find(k => LABELS[k].test(m[1].trim()));
    if (key && !/^\s/.test(raw)) { cur = key; out[key] = (out[key] ? out[key] + '\n' : '') + m[2]; continue; }
    if (cur && (raw.startsWith(' ') || cur === 'steps')) { out[cur] += (out[cur] ? '\n' : '') + raw.replace(/^ {1,3}/, ''); continue; }
    cur = null;
    if (raw.trim()) out.other.push(raw);
  }
  for (const k in out) if (typeof out[k] === 'string') out[k] = out[k].trim();
  out.other = out.other.join('\n').trim();
  return out;
}

// Every block on a date, ready to show: classes with their lesson, and Prep, Other and Break with their notes.
export function dayEntries(st, date, pl) {
  const t = E.todayISO();
  const raw = date < t ? E.pastDay(st, date) : ((pl || E.plan(st, t)).days[date] || []);
  return raw.map(e => {
    const b = e.block;
    const dn = st.dayNotes?.[date]?.[b.id];
    if (!e.classId) {
      const kind = E.kindOf(b);
      return { time: b.time, kind, name: E.blockName(b, dn), notes: [b.notes, dn?.notes].filter(Boolean), changed: !!(b.changed || b.oneOff), ...(b.duty ? { duty: b.duty } : {}), ...(b.dutyOff ? { dutyOff: b.dutyOff, dutyNote: b.dutyNote } : {}) };
    }
    const c = E.getClass(st, e.classId);
    const l = st.lessons[e.lessonId];
    const wait = e.waitingFor && st.lessons[e.waitingFor];
    return {
      time: b.time, blockId: b.id, kind: 'class', classId: e.classId, cls: c ? `${c.subject} ${c.section}` : '', color: c?.color, changed: !!(b.changed || b.oneOff),
      result: e.result,
      lesson: l ? { id: l.id, title: l.title, unit: (l.unitId && st.units[l.unitId]?.title) || '', note: l.note || '', details: l.details || '', links: l.links || [], parts: lessonParts(l.details) } : null,
      typed: e.typed || '',
      more: E.moreFor(st, date, b.id, l ? l.id : null),
      empty: l ? '' : e.typed ? e.typed : wait ? `${wait.title} starts ${E.fmtDate(wait.startOn)}` : 'No lesson planned',
    };
  });
}

// What to get ready for a day: each lesson's prep or materials line.
export function prepFor(entries) {
  return entries.filter(e => e.lesson?.parts.prep).map(e => ({ cls: e.cls, color: e.color, title: e.lesson.title, prep: e.lesson.parts.prep }));
}

// The supply plan for one or more days, as data that fits in a link.
export function supplySnapshot(st, dates, pl) {
  pl = pl || E.plan(st, E.todayISO());
  return {
    v: 2, made: Date.now(), notes: st.supply?.notes || '',
    days: dates.map(d => ({
      date: d, dayKey: E.dayKey(st, d), cycle: !!st.cycle?.on, note: st.supply?.dayNotes?.[d] || '',
      blocks: dayEntries(st, d, pl).map(e => e.kind === 'class'
        ? { time: e.time, kind: 'class', cls: e.cls, color: e.color, title: e.lesson?.title || e.empty, unit: e.lesson?.unit || '',
          note: e.lesson?.note || '', details: e.lesson?.details || '', links: e.lesson?.links || [], ...(e.more ? { more: e.more } : {}) }
        // label: what supply links made before this version showed for a block that isn't a class.
        : { time: e.time, kind: e.kind, label: e.name, notes: e.notes.join('\n'), ...(e.duty ? { duty: e.duty } : {}) }),
    })),
  };
}

// The live link's data: more school days than it shows, so the page moves on to the right day by itself
// even when the app hasn't been opened for a while.
export const LIVE_DAYS = 10;
export function liveSnapshot(st, today, show) {
  return { ...supplySnapshot(st, E.nextSchoolDays(st, today, Math.max(LIVE_DAYS, show), true)), show };
}
// What a live link shows on a date: that day and the ones after it.
export function liveView(snap, today) {
  if (!snap?.show) return snap;
  const days = snap.days.filter(d => d.date >= today).slice(0, snap.show);
  return { ...snap, days, ended: !days.length };
}

// Plain text of a supply plan, to paste into an email or the supply request.
export function supplyText(snap) {
  const out = [];
  const days = snap.days || [];
  out.push(`Supply plan · Grade 8${days.length ? ` · ${days.map(d => E.fmtDate(d.date, true)).join(', ')}` : ''}`);
  if (snap.notes) out.push('', 'GENERAL NOTES', snap.notes.trim());
  for (const d of days) {
    out.push('', '='.repeat(40), E.fmtDate(d.date, true).toUpperCase() + (d.cycle && d.dayKey ? ` (Day ${d.dayKey})` : ''), '='.repeat(40));
    if (d.note) out.push('Today: ' + d.note.trim());
    for (const b of d.blocks) {
      if (b.duty) { out.push('', `${b.time}  Duty: ${b.duty} (${b.label})${b.notes ? ` ${b.notes.replace(/\n/g, ' ')}` : ''}`); continue; }
      if (b.kind === 'other' || b.kind === 'prep') { const K = b.kind === 'prep' ? 'Prep' : 'Other'; out.push('', `${b.time}  ${K}${b.label && b.label !== K ? `: ${b.label}` : ''}${b.notes ? ` (${b.notes.replace(/\n/g, ' ')})` : ''}`); continue; }
      if (b.kind !== 'class') { out.push('', `${b.time}  ${b.label}${b.notes ? `: ${b.notes.replace(/\n/g, ' ')}` : ''}`); continue; }
      out.push('', `${b.time}  ${b.cls}: ${b.title}`);
      if (b.unit) out.push(`   Unit: ${b.unit}`);
      if (b.note) out.push(`   ${b.note}`);
      const p = lessonParts(b.details);
      if (p.prep) out.push(`   Materials: ${p.prep}`);
      if (p.goal) out.push(`   Goal: ${p.goal}`);
      if (p.steps) out.push('   Steps:', ...p.steps.split('\n').map(s => '     ' + s));
      else if (p.flow) out.push(`   Flow: ${p.flow}`);
      if (p.exit) out.push(`   Exit ticket: ${p.exit}`);
      if (p.note) out.push(`   Note: ${p.note}`);
      if (p.other) out.push(...p.other.split('\n').map(s => '   ' + s));
      if (b.more) out.push('   More notes:', ...b.more.split('\n').map(s => '     ' + s));
      for (const k of b.links || []) out.push(`   ${k.label}: ${k.url}`);
    }
  }
  return out.join('\n');
}
