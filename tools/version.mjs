// One version for the whole app. Phones keep files with ?v=N forever (sw.js serves them from its cache),
// so index.html, sw.js and every import must use the same N, or a phone mixes old and new files.
//   node tools/version.mjs          check that every ?v= matches (exits 1 if not)
//   node tools/version.mjs --bump   move every ?v= to the next number
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = fs.readdirSync(root).filter(f => /\.(js|html|css)$/.test(f));
const RE = /\?v=(\d+)/g;

const found = []; // [file, line, version]
for (const f of files) {
  fs.readFileSync(path.join(root, f), 'utf8').split('\n').forEach((line, i) => {
    for (const m of line.matchAll(RE)) found.push([f, i + 1, Number(m[1])]);
  });
}
const versions = [...new Set(found.map(x => x[2]))];
const need = ['index.html', 'sw.js'];
const missing = need.filter(f => !found.some(x => x[0] === f));
// Every relative import of one of the app's own modules must carry ?v=.
const bare = [];
for (const f of files.filter(f => f.endsWith('.js'))) {
  fs.readFileSync(path.join(root, f), 'utf8').split('\n').forEach((line, i) => {
    const m = line.match(/^\s*import\b[^'"]*['"](\.\/[^'"]+\.js)(\?[^'"]*)?['"]/);
    if (m && !/v=\d+/.test(m[2] || '')) bare.push(`${f}:${i + 1} ${m[1]}`);
  });
}

if (process.argv.includes('--bump')) {
  if (versions.length !== 1) { console.error('Versions differ, fix them first:', versions.join(', ')); process.exit(1); }
  const next = versions[0] + 1;
  for (const f of files) {
    const p = path.join(root, f), s = fs.readFileSync(p, 'utf8');
    const t = s.replace(RE, `?v=${next}`);
    if (t !== s) fs.writeFileSync(p, t);
  }
  console.log(`Version ${versions[0]} -> ${next}`);
  process.exit(0);
}

let bad = false;
if (versions.length !== 1) {
  bad = true;
  console.error('Different versions in use:');
  for (const v of versions) console.error(`  v=${v}: ` + found.filter(x => x[2] === v).map(x => `${x[0]}:${x[1]}`).join(', '));
}
if (missing.length) { bad = true; console.error('No ?v= found in: ' + missing.join(', ')); }
if (bare.length) { bad = true; console.error('Imports without ?v=:\n  ' + bare.join('\n  ')); }
if (bad) process.exit(1);
console.log(`OK: v=${versions[0]} in ${new Set(found.map(x => x[0])).size} files (${found.length} places)`);
