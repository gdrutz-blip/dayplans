// Optional free sync with Google Firebase (Spark plan). Loaded only when config.js has values.
// Data layout in Firestore:
//   users/{uid}/planner/state  -> { json, updatedAt }   (only you can read/write)
//   shares/{shareId}           -> { owner, json, updatedAt }  (anyone with the link can read; only you can write)

const V = '13.4.0';
let fb = null, auth = null, db = null, unsub = null;

async function load() {
  if (fb) return fb;
  const base = `https://www.gstatic.com/firebasejs/${V}/`;
  const [app, a, f] = await Promise.all([
    import(base + 'firebase-app.js'), import(base + 'firebase-auth.js'), import(base + 'firebase-firestore.js'),
  ]);
  const inst = app.initializeApp(window.PLANNER_FIREBASE);
  auth = a.getAuth(inst);
  db = f.getFirestore(inst);
  fb = { ...a, ...f };
  return fb;
}

export function configured() { return !!(window.PLANNER_FIREBASE && window.PLANNER_FIREBASE.apiKey); }

export async function onUser(cb) {
  if (!configured()) { cb(null); return; }
  await load();
  fb.onAuthStateChanged(auth, cb);
}
export async function signIn(email, pw) { await load(); return fb.signInWithEmailAndPassword(auth, email, pw); }
export async function signUp(email, pw) { await load(); return fb.createUserWithEmailAndPassword(auth, email, pw); }
export async function resetPw(email) { await load(); return fb.sendPasswordResetEmail(auth, email); }
export async function signOut() { await load(); if (unsub) unsub(); unsub = null; hubUnwatch(); return fb.signOut(auth); }
export function currentUser() { return auth?.currentUser || null; }

function stateRef(uidv) { return fb.doc(db, 'users', uidv, 'planner', 'state'); }

export async function pull() {
  const u = currentUser(); if (!u) return null;
  const s = await fb.getDoc(stateRef(u.uid));
  return s.exists() ? JSON.parse(s.data().json) : null;
}
export async function push(state) {
  const u = currentUser(); if (!u) return false;
  await fb.setDoc(stateRef(u.uid), { json: JSON.stringify(state), updatedAt: state.updatedAt });
  return true;
}
export function watch(cb) {
  const u = currentUser(); if (!u) return;
  if (unsub) unsub();
  unsub = fb.onSnapshot(stateRef(u.uid), snap => {
    if (snap.metadata.hasPendingWrites || !snap.exists()) return;
    try { cb(JSON.parse(snap.data().json)); } catch (e) { console.warn(e); }
  });
}

export async function publishShare(shareId, snapshot) {
  const u = currentUser(); if (!u) throw new Error('Sign in to sync first.');
  await fb.setDoc(fb.doc(db, 'shares', shareId), { owner: u.uid, json: JSON.stringify(snapshot), updatedAt: Date.now() });
}
export async function readShare(shareId) {
  await load();
  const s = await fb.getDoc(fb.doc(db, 'shares', shareId));
  return s.exists() ? JSON.parse(s.data().json) : null;
}
export async function deleteShare(shareId) {
  await load();
  await fb.deleteDoc(fb.doc(db, 'shares', shareId));
}

// ---------------- Teacher hub ----------------
// Each hub entry is its own document, locked on the device before it is sent, so Firestore only ever holds scrambled text.
//   users/{uid}/hub/{id}      -> { c, iv, del, at }  (c and iv: the locked entry; at: server time, used to pick up changes)
//   users/{uid}/hubmeta/ring  -> { json }            (the hub key, itself locked by your passphrase and your recovery code)
// Both sit under users/{uid}, so the rules above already keep them yours alone. Supply links never read them.
let hubUnsub = null;
function ringRef(u) { return fb.doc(db, 'users', u, 'hubmeta', 'ring'); }
export async function hubGetRing() {
  await load(); const u = currentUser(); if (!u) return null;
  const s = await fb.getDoc(ringRef(u.uid));
  return s.exists() ? JSON.parse(s.data().json) : null;
}
export async function hubSetRing(ring) {
  await load(); const u = currentUser(); if (!u) throw new Error('Sign in first.');
  await fb.setDoc(ringRef(u.uid), { json: JSON.stringify(ring), updatedAt: Date.now() });
}
export async function hubPut(id, rec) {
  await load(); const u = currentUser(); if (!u) throw new Error('Sign in first.');
  await fb.setDoc(fb.doc(db, 'users', u.uid, 'hub', id),
    { c: rec.c || '', iv: rec.iv || '', del: !!rec.del, at: fb.serverTimestamp() });
}
// Calls cb([{ id, c, iv, del, at }]) with every entry changed after sinceMs (server time), now and as changes come in.
export async function hubWatch(sinceMs, cb, onErr) {
  await load(); const u = currentUser(); if (!u) return;
  hubUnwatch();
  const q = fb.query(fb.collection(db, 'users', u.uid, 'hub'), fb.where('at', '>', fb.Timestamp.fromMillis(sinceMs || 0)));
  hubUnsub = fb.onSnapshot(q, snap => {
    const out = [];
    snap.docChanges().forEach(ch => {
      if (ch.type === 'removed' || ch.doc.metadata.hasPendingWrites) return;
      const x = ch.doc.data();
      out.push({ id: ch.doc.id, c: x.c, iv: x.iv, del: !!x.del, at: x.at?.toMillis ? x.at.toMillis() : 0 });
    });
    if (out.length) cb(out);
  }, e => onErr && onErr(e));
}
export function hubUnwatch() { if (hubUnsub) hubUnsub(); hubUnsub = null; }
