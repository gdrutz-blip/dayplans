// Teacher hub: Google Sheets and Drive, straight from this page to Google with your own sign-in.
// Nothing here goes through Firebase. The sign-in lasts about an hour and is kept for this tab only.
//
// What it uses (you allow it once, on Google's own screen):
// - Google Sheets: read your Observation Tracker and Assessment sheet, and add new hub marks to the Assessment sheet.
// - Google Drive (only files this app makes): the "Teacher hub backups" folder and the locked backup files in it.
const GSI = 'https://accounts.google.com/gsi/client';
const SCOPES = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file';
const SS = 'dayplans.hub.gtoken';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

let tok = null, client = null, clientFor = '', gsiLoading = null;
try { const t = JSON.parse(sessionStorage.getItem(SS) || 'null'); if (t && t.exp > Date.now() + 60000) tok = t; } catch {}

const oops = msg => Object.assign(new Error(msg), { userMsg: msg });

export function sheetIdOf(link) {
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/.exec(link || '') || /^([a-zA-Z0-9_-]{30,})$/.exec(String(link || '').trim());
  return m ? m[1] : null;
}
export function connected() { return !!(tok && tok.exp > Date.now() + 60000); }
export function forget() { tok = null; try { sessionStorage.removeItem(SS); } catch {} }
export function disconnect() {
  const t = tok?.access; forget();
  if (t && globalThis.google?.accounts?.oauth2?.revoke) { try { globalThis.google.accounts.oauth2.revoke(t, () => {}); } catch {} }
}

function loadGsi() {
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve();
  if (gsiLoading) return gsiLoading;
  gsiLoading = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = GSI; s.async = true;
    s.onload = () => res(); s.onerror = () => { gsiLoading = null; rej(oops('Could not reach Google. Check the internet connection.')); };
    document.head.appendChild(s);
  });
  return gsiLoading;
}
// Opens Google's own sign-in window. Call it from a tap, or the browser may block the window.
export async function connect(clientId, { first = false } = {}) {
  if (!clientId) throw oops('Paste your Google client ID first (⚙ Hub → Google).');
  await loadGsi();
  return new Promise((res, rej) => {
    const done = r => {
      if (r && r.access_token) {
        tok = { access: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000, scope: r.scope || '' };
        try { sessionStorage.setItem(SS, JSON.stringify(tok)); } catch {}
        if (!/spreadsheets/.test(tok.scope)) return rej(oops('Google didn’t allow access to your sheets. Tap Connect again and tick both boxes.'));
        return res(tok);
      }
      rej(oops(r?.error === 'access_denied' ? 'Google access was not allowed.' : 'Google sign-in didn’t finish. Try again.'));
    };
    try {
      if (!client || clientFor !== clientId) {
        client = globalThis.google.accounts.oauth2.initTokenClient({
          client_id: clientId, scope: SCOPES, callback: r => client._cb && client._cb(r),
          error_callback: e => client._cb && client._cb({ error: e?.type === 'popup_closed' ? 'closed' : (e?.type || 'error') }),
        });
        clientFor = clientId;
      }
      client._cb = done;
      client.requestAccessToken({ prompt: first ? 'consent' : '' });
    } catch (e) { console.error(e); rej(oops('That Google client ID didn’t work. Check it in ⚙ Hub → Google.')); }
  });
}

async function api(url, opts = {}) {
  if (!connected()) throw oops('Connect Google first.');
  const res = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + tok.access, ...(opts.headers || {}) } });
  if (res.status === 401) { forget(); throw oops('Your Google connection ran out. Tap Connect Google again.'); }
  if (res.status === 403) throw oops('Google said no. Check the sheet is yours and the APIs are turned on (README, step 6).');
  if (res.status === 404) throw oops('Google couldn’t find that sheet or file. Check the link in ⚙ Hub → Google.');
  if (!res.ok) { let t = ''; try { t = (await res.json()).error?.message || ''; } catch {} throw oops('Google had a problem' + (t ? ': ' + t : '.')); }
  return res.status === 204 ? null : res.json();
}
const q = s => `'${String(s).replace(/'/g, "''")}'`;

// ---------------- Sheets ----------------
export async function tabs(id) {
  const r = await api(`${SHEETS}${id}?fields=properties.title,sheets.properties(sheetId,title,gridProperties)`);
  return { title: r.properties?.title || '', tabs: (r.sheets || []).map(s => ({ id: s.properties.sheetId, title: s.properties.title, rows: s.properties.gridProperties?.rowCount || 0, cols: s.properties.gridProperties?.columnCount || 0 })) };
}
// Returns { [tab]: rows[][] } for the tabs asked for (formatted values, as you see them in the sheet).
export async function read(id, tabNames) {
  if (!tabNames.length) return {};
  const ranges = tabNames.map(t => 'ranges=' + encodeURIComponent(q(t))).join('&');
  const r = await api(`${SHEETS}${id}/values:batchGet?${ranges}&majorDimension=ROWS`);
  const out = {};
  (r.valueRanges || []).forEach((vr, i) => { out[tabNames[i]] = vr.values || []; });
  return out;
}
export function colLetter(n) { // 0 -> A
  let s = ''; n += 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
// Make sure a tab has at least this many rows and columns, then write whole columns.
// cols: [{ col: 0-based column, top: 1-based first row, values: [...] }]
export async function writeColumns(id, tab, cols) {
  const info = (await tabs(id)).tabs.find(t => t.title === tab);
  if (!info) throw oops(`Your sheet has no “${tab}” tab any more.`);
  const needCols = Math.max(...cols.map(c => c.col + 1)), needRows = Math.max(...cols.map(c => c.top + c.values.length - 1));
  const reqs = [];
  if (needCols > info.cols) reqs.push({ appendDimension: { sheetId: info.id, dimension: 'COLUMNS', length: needCols - info.cols } });
  if (needRows > info.rows) reqs.push({ appendDimension: { sheetId: info.id, dimension: 'ROWS', length: needRows - info.rows } });
  if (reqs.length) await api(`${SHEETS}${id}:batchUpdate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requests: reqs }) });
  const data = cols.map(c => ({
    range: `${q(tab)}!${colLetter(c.col)}${c.top}:${colLetter(c.col)}${c.top + c.values.length - 1}`,
    majorDimension: 'COLUMNS', values: [c.values.map(v => (v == null ? '' : v))],
  }));
  // RAW: what you typed goes in as text or numbers, never as a formula.
  await api(`${SHEETS}${id}/values:batchUpdate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ valueInputOption: 'RAW', data }) });
}

// ---------------- Drive backups ----------------
export const FOLDER = 'Teacher hub backups';
export async function ensureFolder(folderId) {
  if (folderId) {
    try { const f = await api(`${DRIVE}/${folderId}?fields=id,trashed`); if (f && !f.trashed) return f.id; } catch (e) { if (!/couldn’t find/.test(e.userMsg || '')) throw e; }
  }
  const found = await api(`${DRIVE}?q=${encodeURIComponent(`name = ${q(FOLDER)} and mimeType = 'application/vnd.google-apps.folder' and trashed = false`)}&fields=files(id)`);
  if (found.files?.length) return found.files[0].id;
  const f = await api(`${DRIVE}?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }) });
  return f.id;
}
export async function listBackups(folderId) {
  const r = await api(`${DRIVE}?q=${encodeURIComponent(`${q(folderId)} in parents and trashed = false`)}&fields=files(id,name,createdTime)&orderBy=name desc&pageSize=200`);
  return r.files || [];
}
// Saves one file a day (same name replaces that day's copy) and keeps about four weeks.
export async function saveBackup(folderId, name, text, keepDays = 28, keepAtLeast = 5) {
  const files = await listBackups(folderId);
  const same = files.find(f => f.name === name);
  const meta = same ? {} : { name, parents: [folderId], mimeType: 'application/json' };
  const b = 'hubbackup' + Math.random().toString(36).slice(2);
  const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${text}\r\n--${b}--`;
  await api(same ? `${UPLOAD}/${same.id}?uploadType=multipart&fields=id` : `${UPLOAD}?uploadType=multipart&fields=id`,
    { method: same ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body });
  const cut = new Date(Date.now() - keepDays * 864e5).toISOString().slice(0, 10);
  const mine = files.filter(f => /^teacher-hub-locked-backup-\d{4}-\d{2}-\d{2}\.json$/.test(f.name) && f.name !== name).sort((a, b2) => b2.name.localeCompare(a.name));
  const old = mine.slice(Math.max(0, keepAtLeast - 1)).filter(f => f.name.slice(26, 36) < cut);
  for (const f of old) { try { await api(`${DRIVE}/${f.id}`, { method: 'DELETE' }); } catch (e) { console.warn(e); } }
  return { replaced: !!same, removed: old.length };
}

// For tests only.
export const _test = { setToken: t => { tok = t; } };
