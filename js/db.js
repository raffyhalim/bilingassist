// Thin promise wrapper around IndexedDB. All patient data stays on-device.

const DB_NAME = 'bilingassist';
// v2 added the MBS code catalogue, v3 the settings store. Each store is created
// only if missing, so an existing install upgrades in place without touching
// its patients.
const DB_VERSION = 3;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('patients')) {
        const store = db.createObjectStore('patients', { keyPath: 'id' });
        store.createIndex('date', 'date');
      }
      if (!db.objectStoreNames.contains('exports')) {
        db.createObjectStore('exports', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('codes')) {
        db.createObjectStore('codes', { keyPath: 'code' });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeName, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const request = fn(t.objectStore(storeName));
    t.oncomplete = () => resolve(request.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const putPatient = (p) => tx('patients', 'readwrite', (s) => s.put(p));
export const getPatient = (id) => tx('patients', 'readonly', (s) => s.get(id));
export const getAllPatients = () => tx('patients', 'readonly', (s) => s.getAll());
export const deletePatient = (id) => tx('patients', 'readwrite', (s) => s.delete(id));

export const putExport = (e) => tx('exports', 'readwrite', (s) => s.put(e));
export const getExport = (id) => tx('exports', 'readonly', (s) => s.get(id));
export const getAllExports = () => tx('exports', 'readonly', (s) => s.getAll());
export const deleteExport = (id) => tx('exports', 'readwrite', (s) => s.delete(id));

export const getAllCodes = () => tx('codes', 'readonly', (s) => s.getAll());
export const clearCodes = () => tx('codes', 'readwrite', (s) => s.clear());

// One transaction for the whole catalogue — an import is thousands of records,
// and a transaction each would be both slow and non-atomic.
export function putCodes(records) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction('codes', 'readwrite');
    const store = t.objectStore('codes');
    for (const record of records) store.put(record);
    t.oncomplete = () => resolve(records.length);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const putSetting = (key, value) => tx('settings', 'readwrite', (s) => s.put({ key, value }));
export const getSetting = (key) => tx('settings', 'readonly', (s) => s.get(key))
  .then((r) => (r ? r.value : undefined));

// Ask the browser not to evict our data under storage pressure.
export function requestPersistence() {
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }
}
