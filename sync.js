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
export async function signOut() { await load(); if (unsub) unsub(); unsub = null; return fb.signOut(auth); }
export function currentUser() { return auth?.currentUser || null; }

function stateRef(uidv) { return fb.doc(db, 'users', uidv, 'planner', 'state'); }

// Read what's saved and write the answer in one step, so another device can't save in between.
// decide(saved state or null) returns the state to save, or null to leave the saved one as it is.
// Resolves to the state that is saved afterwards. Fails when offline (the app tries again later).
export async function exchange(decide) {
  const u = currentUser(); if (!u) return null;
  return fb.runTransaction(db, async t => {
    const s = await t.get(stateRef(u.uid));
    const saved = s.exists() ? JSON.parse(s.data().json) : null;
    const out = decide(saved);
    if (out) t.set(stateRef(u.uid), { json: JSON.stringify(out), updatedAt: out.updatedAt });
    return out || saved;
  });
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
