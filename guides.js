// Teacher guides as they are: read a .docx (or pasted guide text) and turn it into planner lessons.
// Two kinds of guide work:
//  - one guide per lesson: "Lesson 1 - Title", Learning Goal, Success Criteria, Materials, "1. Minds On — … (5 minutes)" …
//  - a unit guide with a lesson table: a "Lesson" column, then rows "Lesson 1 Cell Theory (B2.1) | files | … | flow | …"
// No DOM and no network, so it runs anywhere (and is tested in Node).

import { safeUrl, linkLabel } from './engine.js?v=18';

// ---------- .docx -> text ----------
// A .docx is a zip. Read word/document.xml (and its links) with the browser's own deflate support.
async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export async function unzip(buf, wanted) {
  const u8 = new Uint8Array(buf); const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('This file is not a Word document (.docx).');
  const n = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true);
  const out = {}; const dec = new TextDecoder();
  for (let k = 0; k < n; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!wanted.includes(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = u8.subarray(start, start + size);
    out[name] = dec.decode(method === 8 ? await inflateRaw(data) : data);
  }
  return out;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unent = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => e[0] === '#'
  ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENT[e] ?? m));
const attr = (a, name) => { const m = new RegExp(`${name}="([^"]*)"`).exec(a); return m ? unent(m[1]) : null; };

// Word XML -> light markdown: "# " headings, "- " list items, **bold**, [text](url) links, "| a | b |" table rows.
export function docxXmlToText(xml, relsXml = '') {
  const rels = {};
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = attr(m[1], 'Id'), target = attr(m[1], 'Target');
    if (id && target && /^https?:/i.test(target)) rels[id] = target;
  }
  const lines = [];
  let para = null, run = null, link = null, inText = false, tbl = [], depthTbl = 0;
  const flushRun = () => {
    if (!run) return;
    const t = run.text; run = null;
    if (!t) return;
    const target = link ? link.parts : para.parts;
    const trimmed = t.trim();
    target.push(run_bold && trimmed ? t.replace(trimmed, `**${trimmed}**`) : t);
  };
  let run_bold = false;
  const re = /<(\/?)([\w:]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    const [, close, tag, attrs, self, text] = m;
    if (text !== undefined) { if (inText && run) run.text += unent(text); continue; }
    if (tag === 'w:tbl') { if (close) { depthTbl--; if (!depthTbl) { tbl.forEach(r => lines.push('| ' + r.map(c => c.join(' ').replace(/\|/g, '/').trim()).join(' | ') + ' |')); tbl = []; lines.push(''); } } else depthTbl++; continue; }
    if (tag === 'w:tr' && depthTbl === 1) { if (!close) tbl.push([]); continue; }
    if (tag === 'w:tc' && depthTbl === 1) { if (!close) tbl[tbl.length - 1]?.push([]); continue; }
    if (tag === 'w:p') {
      if (self) { if (!depthTbl) lines.push(''); continue; }
      if (!close) { para = { parts: [], style: '', list: false }; continue; }
      flushRun();
      let s = para.parts.join('').replace(/\*\*\s*\*\*/g, '').replace(/[ \t]+$/, '');
      if (s.trim()) {
        const st = para.style.toLowerCase();
        const hm = /^(?:heading|berschrift)\s*(\d)/.exec(st) || (st === 'title' ? [0, '1'] : st === 'subtitle' ? [0, '2'] : null);
        if (hm) s = '#'.repeat(Number(hm[1]) || 1) + ' ' + s.trim();
        else if (para.list || /^list/.test(st)) s = '- ' + s.trim();
      }
      if (depthTbl) { const row = tbl[tbl.length - 1]; const cell = row?.[row.length - 1]; if (cell && s.trim()) cell.push(s.trim()); }
      else lines.push(s);
      para = null; continue;
    }
    if (!para) continue;
    if (tag === 'w:pStyle' && !close) { para.style = attr(attrs, 'w:val') || ''; continue; }
    if (tag === 'w:numPr' && !close) { para.list = true; continue; }
    if (tag === 'w:hyperlink') {
      if (close) { flushRun(); if (link) { const txt = link.parts.join('').trim(); const url = rels[link.id];
        para.parts.push(url && txt ? ` [${txt.replace(/\*\*/g, '').replace(/[[\]]/g, '')}](${url}) ` : txt); } link = null; }
      else if (!self) link = { id: attr(attrs, 'r:id'), parts: [] };
      continue;
    }
    if (tag === 'w:r') { if (close) flushRun(); else if (!self) { run = { text: '' }; run_bold = false; } continue; }
    if (tag === 'w:b' && run && !close) { const v = attr(attrs, 'w:val'); run_bold = v !== '0' && v !== 'false'; continue; }
    if (tag === 'w:t') { inText = !close && !self; continue; }
    if (tag === 'w:tab' && run) { run.text += '\t'; continue; }
    if ((tag === 'w:br' || tag === 'w:cr') && run) { run.text += '\n'; continue; }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export async function docxToText(file) {
  const buf = await file.arrayBuffer();
  const parts = await unzip(buf, ['word/document.xml', 'word/_rels/document.xml.rels']);
  if (!parts['word/document.xml']) throw new Error('This file is not a Word document (.docx).');
  return docxXmlToText(parts['word/document.xml'], parts['word/_rels/document.xml.rels'] || '');
}

// Pasted HTML (copied from Google Docs or Word) -> the same light markdown.
export function htmlToText(html, doc) {
  const walk = (node, out) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { out.push(n.nodeValue.replace(/\s+/g, ' ')); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName.toLowerCase();
      if (['script', 'style', 'img', 'svg'].includes(tag)) continue;
      if (tag === 'br') { out.push('\n'); continue; }
      if (tag === 'table') {
        out.push('\n');
        for (const tr of n.querySelectorAll('tr')) out.push('| ' + [...tr.children].map(td => { const o = []; walk(td, o); return o.join('').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim(); }).join(' | ') + ' |\n');
        continue;
      }
      if (tag === 'a') { const url = safeUrl(n.getAttribute('href') || ''); const t = n.textContent.trim(); out.push(url && t ? ` [${t.replace(/[[\]]/g, '')}](${url}) ` : t); continue; }
      const inner = []; walk(n, inner); let s = inner.join('');
      const hm = /^h([1-6])$/.exec(tag);
      if (hm) { out.push('\n' + '#'.repeat(Number(hm[1])) + ' ' + s.trim() + '\n'); continue; }
      if (tag === 'li') { out.push('\n- ' + s.trim() + '\n'); continue; }
      const fw = n.style && n.style.fontWeight; // Google Docs wraps the whole paste in <b style="font-weight:normal">
      const bold = fw ? (fw === 'bold' || Number(fw) >= 600) : (tag === 'b' || tag === 'strong');
      if (bold && s.trim() && !s.includes('\n')) s = s.replace(s.trim(), `**${s.trim()}**`);
      if (['p', 'div', 'tr', 'ul', 'ol', 'section', 'blockquote'].includes(tag)) { out.push('\n' + s + '\n'); continue; }
      out.push(s);
    }
  };
  const d = doc.body ? doc : null; if (!d) return '';
  const out = []; walk(d.body, out);
  return out.join('').split('\n').map(s => s.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- guide text -> lessons ----------
const IMG_HOST = /(^|\.)images\.openai\.com$|googleusercontent\.com$|\.(png|jpe?g|gif|webp|svg)(\?|$)/i;
const isImage = url => { try { const u = new URL(url); return IMG_HOST.test(u.hostname) || IMG_HOST.test(u.pathname) || u.searchParams.get('purpose') === 'inline'; } catch { return true; } };
const plain = s => String(s || '').replace(/\*\*+|__/g, '').replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1$2').replace(/\s+/g, ' ').trim();
const dash = s => s.replace(/\s+[-–—]\s+/g, ' — ');

// Pull [text](url) links out of a line. Image links are dropped. Returns {text, links}.
function takeLinks(line, links) {
  return line.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => {
    const u = safeUrl(url);
    const name = plain(label);
    if (!u || isImage(u)) return '';
    if (!links.some(k => k.url === u)) links.push({ label: name && !/^https?:/.test(name) ? name : linkLabel(u), url: u });
    return name;
  }).replace(/https?:\/\/[^\s<>"')\]]+/g, url => {
    const u = safeUrl(url.replace(/[.,;]+$/, ''));
    if (u && !isImage(u) && !links.some(k => k.url === u)) links.push({ label: linkLabel(u), url: u });
    return '';
  });
}

const LESSON_HEAD = /^(?:#+\s*)?(?:\*\*)?\s*Lesson\s+(\d+)\s*(?:\*\*)?\s*[-–—:.]\s*(.+)$/i;
const PART_HEAD = /^(\d+)\.\s*(.+?)\s*\((\d+)\s*(?:min|minutes?)\)\s*$/i;
const CODES = /\b[A-E]\d\.\d+\b/g;

function classify(t) {
  const s = plain(t).replace(/[:.]$/, '');
  if (PART_HEAD.test(s)) return 'part';
  if (/^learning goals?$/i.test(s)) return 'goal';
  if (/^success criteria$/i.test(s)) return 'sc';
  if (/^materials?(\s*(&|and)\s*prep(aration)?)?$|^preparation$|^what you need$/i.test(s)) return 'prep';
  if (/^exit ticket\b/i.test(s)) return 'exit';
  if (/^curriculum connections?$/i.test(s)) return 'codes';
  if (/^(assessment|teacher notes?|connecting|connection|preparing for|resources to create|look-fors|sample evidence|possible (formative )?feedback|suggested changes)/i.test(s)) return 'skip';
  return null;
}
// A line is a heading when Word or the paste marked it (#, or the whole line in bold), or it is a numbered part with minutes.
function headingOf(raw) {
  const t = raw.trim();
  if (/^#+\s/.test(t)) return { level: /^#+/.exec(t)[0].length, text: t.replace(/^#+\s*/, '') };
  if (/^\*\*[^*]+(\*\*\s*\*\*[^*]+)*\*\*$/.test(t) && plain(t).length < 110 && !/[.?!]$/.test(plain(t))) return { level: 4, text: t };
  const s = plain(t);
  if (PART_HEAD.test(s) || (classify(s) && classify(s) !== 'part' && s.length < 40)) return { level: 4, text: t };
  return null;
}

function parseOneGuide(lines, n, title) {
  // "**Time:** 40 minutes **Focus:** …" run together on one line: split it into one line per label.
  lines = lines.flatMap(l => l.split(/\s+(?=\*\*(?:Time|Focus|Curriculum Connections?|Unit|Assessment)\s*:?\*\*\s*:?)/i));
  const links = [];
  const g = { goal: [], sc: [], prep: [], exit: [], notes: [], codes: [], parts: [], meta: {}, unit: '' };
  let sec = 'top', part = null, sub = null; // sub: 'exit' while reading an exit ticket inside a part
  for (const rawLine of lines) {
    let raw = takeLinks(rawLine, links).trim();
    if (!raw || /^\*\*\s*\*\*$/.test(raw)) continue;
    const h = headingOf(raw);
    if (h) {
      const kind = classify(h.text);
      const text = plain(h.text);
      if (kind === 'part') {
        const pm = PART_HEAD.exec(text);
        part = { title: dash(pm[2]), min: Number(pm[3]), lines: [] }; g.parts.push(part); sec = 'part';
        sub = /exit ticket/i.test(pm[2]) ? 'exit' : null;
        continue;
      }
      if (kind === 'exit') { sub = 'exit'; if (sec !== 'part') sec = 'exit'; else part.lines.push('Exit ticket'); continue; }
      if (kind) { sec = kind; sub = null; part = kind === 'skip' ? null : part; continue; }
      if (sec === 'part' && part) { part.lines.push(text); sub = null; continue; }
      if (sec === 'top' && !g.unit && h.level >= 2 && text.length < 90) { g.unit = text; continue; }
      continue; // headings outside a part (big slide titles) add nothing
    }
    const isItem = /^[-*•]\s+/.test(raw) && !/^[-*•]\s+\d+[.)]\s/.test(raw);
    const text = plain(raw.replace(/^[-*•]\s+/, ''));
    if (!text) continue;
    if (sec === 'top') {
      const mm = /^(Time|Focus|Curriculum Connections?|Unit|Assessment)\s*:\s*(.+)$/i.exec(text);
      if (mm) { g.meta[mm[1].toLowerCase().replace(/connections$/, 'connection')] = mm[2]; if (/^unit$/i.test(mm[1])) g.unit = mm[2]; continue; }
      if (!g.unit && /\bunit\b/i.test(text) && text.length < 90) { g.unit = text; continue; }
      continue;
    }
    if (sec === 'goal') { g.goal.push(text); continue; }
    if (sec === 'sc') { g.sc.push(text.replace(/[.;]$/, '')); continue; }
    if (sec === 'codes') { g.codes.push(...(text.match(CODES) || [])); continue; }
    if (sec === 'prep') { if (/^important\b/i.test(text)) g.notes.push(text.replace(/^important\s*:\s*/i, '')); else g.prep.push(text.replace(/[.;]$/, '')); continue; }
    if (sec === 'exit') { g.exit.push(text); continue; }
    if (sec === 'part' && part) {
      if (sub === 'exit' && g.exit.length < 2 && !/^(collect|make sure|do not|students? (will|should) )/i.test(text)) g.exit.push(text);
      part.lines.push((isItem ? '• ' : '') + text);
    }
  }
  const codes = [...new Set([...g.codes, ...((g.meta['curriculum connection'] || '').match(CODES) || [])])];
  const flow = g.parts.map(p => `${p.title} ${p.min}`).join(', ');
  const total = g.parts.reduce((s, p) => s + p.min, 0);
  const d = [];
  if (g.goal.length) d.push(`Goal: ${g.goal.join(' ')}`);
  if (g.sc.length) d.push(`Success criteria: ${g.sc.join('; ')}`);
  if (flow) d.push(`Flow: ${flow}${total ? ` (${total} min)` : ''}`);
  if (g.exit.length) d.push(`Exit ticket: ${[...new Set(g.exit)].join(' ')}`);
  if (g.prep.length) d.push(`Prep: ${g.prep.join('; ')}`);
  if (g.notes.length) d.push(`Note: ${g.notes.join(' ')}`);
  if (g.parts.length) {
    d.push('Steps:');
    g.parts.forEach((p, i) => { d.push(`${i + 1}. ${p.title} (${p.min} min)`); p.lines.forEach(x => d.push('   ' + x)); });
  }
  const focus = g.meta.focus || g.goal[0]?.replace(/^we are learning (to|about)\s*/i, '') || '';
  return {
    title: n ? `L${n}: ${dash(title)}` : dash(title),
    note: [codes.join(' '), focus].filter(Boolean).join(' · '),
    details: d.join('\n'), links, unit: g.unit.replace(/\s+[—-]\s+Grade \d+.*$/i, '').trim(),
    minutes: total, parts: g.parts.length,
  };
}

// A unit guide's lesson table: header row with a "Lesson" column, rows starting "Lesson N".
function parseLessonTable(rows, unit) {
  const cells = r => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
  const isHead = r => cells(r).some(c => /^lessons?$/i.test(plain(c)));
  const first = rows.findIndex(r => cells(r).some(c => /^(\*\*)?\s*Lesson\s+\d+/i.test(c)));
  let hi = -1; rows.forEach((r, i) => { if (i < first && isHead(r)) hi = i; });
  if (hi < 0) return [];
  const head = cells(rows[hi]).map(c => plain(c).toLowerCase());
  const col = re => head.findIndex(h => re.test(h));
  const cLesson = col(/^lessons?$/), cTeach = col(/teacher/), cStud = col(/student/), cFlow = col(/flow|plan|steps|procedure|what we do/),
    cKey = col(/takeaway|key idea|big idea|core/), cExtra = col(/extra|extension|enrich/), cMat = col(/material|prep/);
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const c = cells(r);
    const lm = /^\s*(?:\*\*)?\s*Lesson\s+(\d+(?:\s*[–-]\s*\d+)?)\s*(?:\*\*)?\s*(.*)$/i.exec(c[cLesson] || '');
    if (!lm) continue;
    const links = [];
    const files = [];
    const linkCell = (i, who) => {
      if (i < 0 || !c[i]) return;
      takeLinks(c[i], links);
      const left = plain(c[i].replace(/\[[^\]]*\]\([^)]*\)/g, ' ').replace(/https?:\/\/\S+/g, ' ')).replace(/^[\s,;•]+|[\s,;•]+$/g, '');
      if (left) files.push(left);
    };
    const titleLinks = [];
    let head = plain(takeLinks(lm[2], titleLinks));
    links.push(...titleLinks);
    const codes = [...new Set((head.match(CODES) || []))];
    let extraNote = '';
    const pm = /\s*\(([^)]*)\)/.exec(head);
    if (pm && (CODES.test(pm[1]) || /^(all|—|-|–)$/i.test(pm[1].trim()))) { extraNote = head.slice(pm.index + pm[0].length).trim(); head = head.slice(0, pm.index).trim(); }
    CODES.lastIndex = 0;
    linkCell(cTeach, 'teacher'); linkCell(cStud, 'student'); linkCell(cExtra, null);
    const d = [];
    if (cMat >= 0 && c[cMat]) d.push(`Prep: ${plain(takeLinks(c[cMat], links))}`);
    let flow = c[cFlow] || '', tip = '';
    const tm = /\*{0,3}\s*Tip\s*:\s*\*{0,4}(.*)$/i.exec(flow);
    if (tm) { tip = plain(tm[1]).replace(/\*/g, ''); flow = flow.slice(0, tm.index); }
    const steps = [];
    const marked = flow.replace(/\*\*\s*((?:\d{1,3}\s*[–-]\s*\d{1,3})|all)\s*\*\*/gi, '\n§$1§ ');
    for (const piece of marked.split('\n')) {
      const pm = /^§(.+?)§\s*(.*)$/.exec(piece.trim());
      const txt = plain(takeLinks(pm ? pm[2] : piece, links));
      if (!txt) continue;
      steps.push(pm ? `${pm[1].replace(/\s+/g, '')}${/all/i.test(pm[1]) ? '' : ' min'}: ${txt}` : txt);
    }
    if (files.length) d.push(`Files: ${files.join('; ')}`);
    if (extraNote || tip) d.push(`Note: ${[extraNote, tip].filter(Boolean).join(' ')}`);
    const keys = plain(c[cKey] || '').split(/\s*•\s*/).map(s => s.trim()).filter(Boolean);
    if (keys.length) d.push(`Key ideas: ${keys.join(' ')}`);
    if (steps.length) { d.push('Steps:'); steps.forEach(s => d.push('   ' + s)); }
    out.push({ title: `L${lm[1].replace(/\s+/g, '')}: ${head}`, note: codes.join(' '), details: d.join('\n'), links, unit, minutes: 0, parts: steps.length });
  }
  return out;
}

// text: one or more guides (light markdown or plain text). Returns {lessons, unit, kind}.
export function parseGuides(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const tableRows = lines.filter(l => /^\s*\|.*\|\s*$/.test(l));
  // A unit guide with a lesson table.
  if (tableRows.some(r => /\|\s*(\*\*)?\s*Lesson\s+\d+/i.test(r))) {
    const first = plain(lines.find(l => plain(l)) || '');
    const um = /unit\s*\d*\s*[:—-]?\s*.+$/i.exec(first);
    const unit = um ? um[0].replace(/\b([A-Z])([A-Z]+)\b/g, (_, a, b) => a + b.toLowerCase()).replace(/^unit/i, 'Unit') : first;
    const lessons = parseLessonTable(tableRows, unit);
    if (lessons.length) return { lessons, unit, kind: 'table' };
  }
  // One guide per lesson: split where a "Lesson N - Title" heading starts.
  const starts = [];
  const marked = lines.some(l => /^#+\s|^\*\*/.test(l.trim()));
  lines.forEach((l, i) => {
    const t = l.trim(); const m = LESSON_HEAD.exec(t);
    if (!m || plain(t).length > 110) return;
    // With headings marked, only a marked line starts a lesson. In plain pasted text, a short line that isn't a sentence.
    if (marked ? !/^#+\s|^\*\*/.test(t) : /[.!?]$/.test(plain(t)) || plain(t).length > 80) return;
    starts.push({ i, n: Number(m[1]), title: plain(m[2]) });
  });
  const groups = starts.length ? starts.map((s, k) => ({ ...s, lines: lines.slice(s.i + 1, k + 1 < starts.length ? starts[k + 1].i : lines.length) }))
    : [{ n: 0, title: plain((lines.find(l => plain(l)) || 'Lesson').replace(/^#+\s*/, '')), lines: lines.slice(lines.findIndex(l => plain(l)) + 1) }];
  const lessons = groups.map(gp => parseOneGuide(gp.lines, gp.n, gp.title)).filter(l => l.title);
  // Several pastes of the same lesson: keep the last. Then order by lesson number.
  const byTitle = new Map(); lessons.forEach(l => byTitle.set(l.title, l));
  const out = [...byTitle.values()].sort((a, b) => (Number(/^L(\d+)/.exec(a.title)?.[1]) || 0) - (Number(/^L(\d+)/.exec(b.title)?.[1]) || 0));
  return { lessons: out, unit: out.find(l => l.unit)?.unit || '', kind: 'guide' };
}
