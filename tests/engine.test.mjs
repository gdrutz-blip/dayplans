// Checks for the planning logic in engine.js (and guides.js). No browser needed: run  node --test tests/
// Made-up lessons and dates only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../engine.js';
import * as D from '../daysheet.js';
import { parseGuides } from '../guides.js';

const WED = '2026-12-16', THU = '2026-12-17';
// A small week: Math (c0) and Science 8B (c3) on Wednesday, Math again Thursday.
function setup() {
  const st = E.defaultState();
  st.timetable[3] = [{ id: 'b1', time: '9:00–9:40', classId: 'c0' }, { id: 'b2', time: '9:40–10:20', classId: 'c3' }, { id: 'b9', time: '10:20–10:40', classId: null, label: 'Recess', kind: 'break' }];
  st.timetable[4] = [{ id: 'b4', time: '9:00–9:40', classId: 'c0' }, { id: 'b5', time: '9:40–10:20', classId: 'c3' }];
  st.timetable[5] = [{ id: 'b6', time: '9:00–9:40', classId: 'c0' }];
  return st;
}
const addLessons = (st, cls, titles) => titles.map(t => E.newLesson(st, cls, { title: t }).id);
const pendingIds = (st, cls) => E.getClass(st, cls).order.filter(id => !st.lessons[id].done);

test('plan() places every pending lesson once, none lost or doubled', () => {
  const st = setup();
  const ids = addLessons(st, 'c0', ['A', 'B', 'C', 'D', 'E', 'F']);
  const { days } = E.plan(st, WED, 60);
  const seen = Object.values(days).flat().filter(e => e.classId === 'c0' && e.lessonId).map(e => e.lessonId);
  assert.deepEqual(seen, ids);
});

test('plan() holds a lesson with a start date and everything after it', () => {
  const st = setup();
  const [a, b, c] = addLessons(st, 'c0', ['A', 'B', 'C']);
  st.lessons[b].startOn = '2026-12-23';
  const { days, when } = E.plan(st, WED, 30);
  assert.equal(when[a], WED);
  assert.ok(when[b] >= '2026-12-23' && when[c] > when[b]);
  assert.ok(days[THU].some(e => e.classId === 'c0' && e.waitingFor === b));
});

test('anchorStatus() counts periods held by a start date', () => {
  const st = setup();
  const [a, b] = addLessons(st, 'c0', ['A', 'B']);
  st.lessons[b].startOn = '2026-12-23';
  const anc = { id: 'x', classId: 'c0', date: '2026-12-30', label: 'Test', lastLessonId: b, review: 0 };
  const s = E.anchorStatus(st, anc, WED, E.plan(st, WED, 30));
  assert.ok(s.held >= 2, 'held periods counted');
  assert.equal(s.heldUntil, '2026-12-23');
  assert.equal(s.needed, 2);
});

test('dayKey() in a day cycle matches counting day by day, before and after the anchor', () => {
  const st = setup();
  st.cycle = { on: true, length: 5, anchorDate: '2026-09-02', anchorDay: 1 };
  st.noSchool = [{ date: '2026-10-12', label: 'Thanksgiving' }, { date: '2026-12-21', to: '2027-01-01', label: 'Winter break' }];
  const slow = d => {
    if (E.noSchoolLabel(st, d)) return null;
    let k = 0;
    if (d >= st.cycle.anchorDate) for (let x = st.cycle.anchorDate; x < d; x = E.addDays(x, 1)) { if (!E.noSchoolLabel(st, x)) k++; }
    else for (let x = d; x < st.cycle.anchorDate; x = E.addDays(x, 1)) if (!E.noSchoolLabel(st, x)) k--;
    return ((k % 5) + 5) % 5 + 1;
  };
  const dates = [...Array(400)].map((_, i) => E.addDays('2026-06-01', (i * 37) % 400));
  for (const d of dates) assert.equal(E.dayKey(st, d), slow(d), d);
  // A new PA day changes the count from then on.
  st.noSchool.push({ date: '2026-11-13', label: 'PA day' });
  for (const d of dates) assert.equal(E.dayKey(st, d), slow(d), d + ' after adding a PA day');
});

test('mergeRows() keeps progress, keeps app lessons, and leaves done lessons where they were', () => {
  const st = setup();
  const rows = t => t.map(title => ({ unit: 'U1', title }));
  const c = E.getClass(st, 'c0');
  c.order = E.mergeRows(st, 'c0', c.order, rows(['L1', 'L2', 'L3', 'L4', 'L5']), 'sheet');
  const title = id => st.lessons[id].title;
  // L3 taught, an app-only lesson after L4.
  const l3 = c.order.find(id => title(id) === 'L3'); st.lessons[l3].done = '2026-12-10';
  const mine = E.newLesson(st, 'c0', { title: 'Extra' }, c.order.findIndex(id => title(id) === 'L4') + 1).id;
  // The Sheet drops L3 (done), L4 and L5 (not done, side by side).
  c.order = E.mergeRows(st, 'c0', c.order, rows(['L1', 'L2', 'L6']), 'sheet');
  assert.deepEqual(c.order.map(title), ['L1', 'L2', 'L3', 'Extra', 'L6']);
  assert.ok(st.lessons[mine], 'app lesson kept');
  assert.ok(!Object.values(st.lessons).some(l => l.title === 'L4' || l.title === 'L5'), 'removed lessons deleted, not orphaned');
});

test('reapplyTweaks() redoes order changes and counts the ones it had to drop', () => {
  const st = setup();
  const rows = t => t.map(title => ({ unit: 'U1', title }));
  const c = E.getClass(st, 'c0');
  c.order = E.mergeRows(st, 'c0', c.order, rows(['L1', 'L2', 'L3']), 'sheet');
  const [l1, l2, l3] = c.order;
  E.tweakOrder(st, 'c0', { swap: [l2, l3] });
  E.tweakOrder(st, 'c0', { move: l3, before: l1 });
  c.order = E.mergeRows(st, 'c0', c.order, rows(['L1', 'L2', 'L3']), 'sheet');
  assert.equal(E.reapplyTweaks(st, 'c0'), 0);
  assert.deepEqual(c.order.map(id => st.lessons[id].title), ['L3', 'L1', 'L2']);
  // L3 renamed in the Sheet: both changes involve it and are dropped, and counted.
  c.order = E.mergeRows(st, 'c0', c.order, rows(['L1', 'L2', 'L3 new']), 'sheet');
  assert.equal(E.reapplyTweaks(st, 'c0'), 2);
  assert.equal(st.orderTweaks.c0, undefined);
});

test('swapBlocks() twice puts the day back, plans and reminders included', () => {
  const st = setup();
  E.setDayPlan(st, WED, 'b1', 'Review');
  E.addReminder(st, WED, 'b2', 'Bring cards');
  const before = JSON.stringify(st);
  assert.ok(E.swapBlocks(st, WED, 'b1', 'b2'));
  assert.equal(E.blocksFor(st, WED).find(b => b.id === 'b1').classId, 'c3');
  assert.equal(E.dayPlanFor(st, WED, 'b2'), 'Review');
  assert.ok(E.swapBlocks(st, WED, 'b1', 'b2'));
  assert.equal(JSON.stringify(st), before);
});

test('joinBlocks() then Split puts each reminder back on its own period, with nothing left over', () => {
  const st = setup();
  E.setDayPlan(st, WED, 'b1', 'Unit test');
  const r1 = E.addReminder(st, WED, 'b1', 'Test copies');
  const r2 = E.addReminder(st, WED, 'b2', 'Lab coats');
  const x = E.joinBlocks(st, WED, 'b1', 'b2');
  assert.ok(x?.joined);
  assert.equal(E.remindersFor(st, WED, x.id).length, 2);
  E.removeOneOff(st, WED, x.id);
  assert.deepEqual(E.remindersFor(st, WED, 'b1').map(r => r.id), [r1.id]);
  assert.deepEqual(E.remindersFor(st, WED, 'b2').map(r => r.id), [r2.id]);
  assert.ok(E.remindersFor(st, WED, 'b1').every(r => !('from' in r)));
  assert.equal(E.dayPlanFor(st, WED, 'b1'), 'Unit test');
  assert.deepEqual(st.extraBlocks, {});
  assert.deepEqual(st.overrides, {});
});

test('bumpDayPlan() moves a typed plan on, and the one already there moves on too', () => {
  const st = setup();
  E.setDayPlan(st, WED, 'b1', 'Review');
  E.setDayPlan(st, THU, 'b4', 'Quiz');
  assert.equal(E.bumpDayPlan(st, WED, 'b1'), THU);
  assert.equal(E.dayPlanFor(st, WED, 'b1'), '');
  assert.equal(E.dayPlanFor(st, THU, 'b4'), 'Review');
  assert.equal(E.dayPlanFor(st, '2026-12-18', 'b6'), 'Quiz');
});

test('cancelLesson() drops one lesson and the next takes its place', () => {
  const st = setup();
  const [a, b] = addLessons(st, 'c0', ['A', 'B']);
  E.cancelLesson(st, WED, 'b1', a);
  assert.deepEqual(pendingIds(st, 'c0'), [b]);
  assert.equal(E.plan(st, WED, 5).days[WED].find(e => e.block.id === 'b1').lessonId, b);
});

test('parseGuides() reads lessons from a pasted guide', () => {
  const g = parseGuides('## Lesson 1 - Cell theory\nGoal: know the three parts\n## Lesson 2 - Microscopes\nGoal: focus a slide');
  assert.deepEqual(g.lessons.map(l => l.title.replace(/^L\d+\s*[:.-]?\s*/, '')), ['Cell theory', 'Microscopes']);
});

test('missedLessons() offers the lessons of days never ticked, in order, and stops at a later tick', () => {
  const st = setup();
  const [a, b, c] = addLessons(st, 'c0', ['A', 'B', 'C']);
  assert.deepEqual(E.missedLessons(st, '2026-12-18'), {}); // nothing ticked yet: not in use
  E.mark(st, '2026-12-11', 'b6', a, 'done'); // Friday
  assert.deepEqual(E.missedLessons(st, '2026-12-18'), { [WED]: { b1: b }, [THU]: { b4: c } });
  E.mark(st, THU, 'b4', b, 'done');
  assert.deepEqual(E.missedLessons(st, '2026-12-18'), {}); // Wednesday can't be known any more
});

test('mergeStates() keeps what each device changed', () => {
  const base = setup();
  const [a, b, c] = addLessons(base, 'c0', ['A', 'B', 'C']);
  const phone = structuredClone(base), laptop = structuredClone(base);
  E.mark(phone, WED, 'b1', a, 'done');
  const x = E.newLesson(phone, 'c0', { title: 'X' }, 1).id; phone.updatedAt = 20;
  E.setDayPlan(laptop, THU, 'b5', 'Review cards');
  E.moveLesson(laptop, 'c0', c, 1); E.addReminder(laptop, THU, 'b4', 'photos'); laptop.updatedAt = 10;
  for (const m of [E.mergeStates(base, phone, laptop), E.mergeStates(base, laptop, phone)]) {
    assert.equal(m.lessons[a].done, WED);
    assert.equal(E.dayPlanFor(m, THU, 'b5'), 'Review cards');
    assert.equal(E.remindersFor(m, THU, 'b4').length, 1);
    assert.deepEqual([...E.getClass(m, 'c0').order].sort(), [a, b, c, x].sort());
  }
});

test('mergeStates() keeps a deletion, and the later save wins on the same thing', () => {
  const base = setup();
  const [a, b] = addLessons(base, 'c0', ['A', 'B']);
  const one = structuredClone(base), two = structuredClone(base);
  E.deleteLesson(one, b); one.lessons[a].title = 'Older'; one.updatedAt = 1;
  two.lessons[a].title = 'Newer'; two.updatedAt = 2;
  const m = E.mergeStates(base, one, two);
  assert.equal(m.lessons[b], undefined);
  assert.deepEqual(E.getClass(m, 'c0').order, [a]);
  assert.equal(m.lessons[a].title, 'Newer');
});

test('a live supply link moves on to the right day by itself', () => {
  const st = setup();
  addLessons(st, 'c0', ['A', 'B', 'C']);
  const snap = D.liveSnapshot(st, WED, 1);
  assert.deepEqual(D.liveView(snap, WED).days.map(d => d.date), [WED]);
  assert.deepEqual(D.liveView(snap, THU).days.map(d => d.date), [THU]);
  assert.equal(D.liveView(snap, '2027-12-01').ended, true);
});

test('dayPhases() finds now, next (through the next class) and what has passed', () => {
  const st = setup();
  const bl = [...st.timetable[3], { id: 'c1', time: '10:40–11:20', classId: 'c0' }, { id: 'c2', time: '1:50–3:30', classId: 'c1' }];
  assert.deepEqual(E.dayPhases(bl, 9 * 60 + 50), ['past', 'now', 'next', 'next', 'later']);
  assert.deepEqual(E.dayPhases(bl, 8 * 60), ['next', 'later', 'later', 'later', 'later']);
  assert.equal(E.dayPhases(bl, 15 * 60 + 30), null); // the day is over
  assert.equal(E.dayPhases([{ time: '' }], 600), null);
});

test('markAllDone() ticks only lessons with no mark', () => {
  const st = setup();
  const [a] = addLessons(st, 'c0', ['A']), [b] = addLessons(st, 'c3', ['B']);
  E.mark(st, WED, 'b1', a, 'notdone');
  assert.equal(E.markAllDone(st, WED, E.plan(st, WED).days[WED]), 1);
  assert.equal(st.lessons[a].done, null);
  assert.equal(st.lessons[b].done, WED);
});

test('behindAnchors() names a class that runs out of periods', () => {
  const st = setup();
  const ids = addLessons(st, 'c0', ['A', 'B', 'C']);
  st.anchors = [{ id: 'x', classId: 'c0', date: '2026-12-18', label: 'Test', lastLessonId: ids[2], review: 0 }];
  assert.deepEqual(E.behindAnchors(st, WED, E.plan(st, WED)).map(x => x.by), [1]); // Wed and Thu for three lessons
  st.anchors[0].lastLessonId = ids[1];
  assert.deepEqual(E.behindAnchors(st, WED, E.plan(st, WED)), []);
});
