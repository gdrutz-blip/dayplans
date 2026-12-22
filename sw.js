// Day Plans service worker: keeps the app itself on the phone so this week's and today's plans open
// with weak or no Wi-Fi. Your plans already live in this browser's storage; this only caches the app's files.
// Never caches Google sign-in, Sheets, Drive or Firebase data calls: those always go to the network.
const V = '?v=41';
const CACHE = 'dayplans' + V;
const SHELL = ['./', './index.html', './config.js', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-180.png',
  'styles.css', 'app.js', 'engine.js', 'sync.js', 'hub.js', 'google.js', 'daysheet.js', 'guides.js', 'sheets.js', 'timetable.js']
  .map(f => (/\.(js|css)$/.test(f) && f !== './config.js' ? './' + f + V : f));
const FIREBASE = 'https://www.gstatic.com/firebasejs/';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('dayplans') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const put = (req, res) => { if (res && res.ok && res.type !== 'opaque') caches.open(CACHE).then(c => c.put(req, res)); };
async function fromNet(req, ms) {
  const net = fetch(req).then(res => { put(req, res.clone()); return res; });
  if (!ms) return net;
  // On slow Wi-Fi, use the saved copy after a few seconds rather than wait.
  return Promise.race([net, new Promise((_, no) => setTimeout(() => no(new Error('slow')), ms))]);
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (req.mode === 'navigate') {
      // The page: fresh when the network answers quickly, the saved copy otherwise.
      // no-store: skip the browser's own 10-minute copy of the page, so an update shows on the next open.
      e.respondWith(fromNet(new Request(req.url, { cache: 'no-store', credentials: 'same-origin' }), 3500).catch(async () => (await caches.match('./index.html')) || (await caches.match('./')) || fromNet(req)));
      return;
    }
    if (url.search.includes('v=')) {
      // Versioned files never change, so the saved copy is always right.
      e.respondWith(caches.match(req).then(hit => hit || fromNet(req)));
      return;
    }
    // Everything else from the site: saved copy now, refreshed in the background.
    e.respondWith(caches.match(req).then(hit => {
      const net = fromNet(req).catch(() => hit);
      return hit || net;
    }));
    return;
  }
  if (url.href.startsWith(FIREBASE)) {
    // Firebase's own code (pinned version), so sign-in can start with weak Wi-Fi.
    e.respondWith(caches.match(req).then(hit => hit || fromNet(req)));
  }
});
