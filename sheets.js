// Read lessons live from a Google Sheet in your personal Google account.
// The Sheet must be shared as "Anyone with the link can view". Nothing is ever written to it.
import { parseCSV } from './engine.js?v=42';

export function sheetId(link) {
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/.exec(link || '');
  return m ? m[1] : null;
}
function csvUrl(link, tab) {
  if (/output=csv/.test(link)) return link; // a "Publish to web" CSV link
  const id = sheetId(link); if (!id) return null;
  return `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&headers=1${tab ? '&sheet=' + encodeURIComponent(tab) : ''}`;
}

// Returns [{tab, table}] where table is rows of cells.
export async function fetchSheet(link, tabsText) {
  const tabs = String(tabsText || '').split(',').map(t => t.trim()).filter(Boolean);
  if (!tabs.length) tabs.push('');
  const out = []; const bodies = new Set();
  for (const tab of tabs) {
    const url = csvUrl(link, tab);
    if (!url) throw new Error('That does not look like a Google Sheets link.');
    let res;
    let text;
    // Give up after 20 seconds, so very slow Wi-Fi shows an error instead of checking forever.
    try { res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout?.(20000) }); text = await res.text(); }
    catch { throw new Error('Could not reach Google Sheets. Check the internet connection.'); }
    if (!res.ok || /^\s*</.test(text)) throw new Error('Google would not share the Sheet. In the Sheet, tap Share → General access → “Anyone with the link” (Viewer).');
    if (bodies.has(text)) continue; // a tab name that doesn't exist returns the first tab again
    bodies.add(text);
    out.push({ tab, table: parseCSV(text) });
  }
  return out;
}
