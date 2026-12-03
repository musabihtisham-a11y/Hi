// Keeps converted results on this device (IndexedDB), so they survive the
// phone closing the tab while you switch apps. Newest first, capped.
const DB = 'doc-to-markdown';
const STORE = 'results';
const KEEP = 30;

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  });
}

export async function all() {
  const rows = await tx('readonly', (s) => s.getAll());
  return rows.sort((a, b) => b.created - a.created);
}

export async function put(result) {
  await tx('readwrite', (s) => s.put(result));
  const rows = await all();
  if (rows.length > KEEP) {
    await tx('readwrite', (s) => rows.slice(KEEP).forEach((r) => s.delete(r.id)));
  }
}

export const remove = (id) => tx('readwrite', (s) => s.delete(id));
export const clear = () => tx('readwrite', (s) => s.clear());
