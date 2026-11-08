// The private halves of one-time output keys, kept on the device that approved
// a write until its secret output has been shown. IndexedDB keeps a CryptoKey
// as it is: it can't be exported, even by this page, and never leaves here.
const database = "workbench-secrets";
const store = "output-keys";

function opened(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function run<T>(
  mode: IDBTransactionMode,
  action: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await opened();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(store, mode);
      const request = action(t.objectStore(store));
      t.oncomplete = () => resolve(request.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}
/** Where a write's key is kept: its batch and its place in it. */
export const outputKeyName = (batchId: string, index: number) =>
  `${batchId}:${index}`;
export const keepOutputKey = (name: string, key: CryptoKey) =>
  run("readwrite", (s) => s.put({ key, at: new Date().toISOString() }, name));
export async function outputKeyFor(name: string) {
  const value = await run<{ key: CryptoKey } | undefined>("readonly", (s) =>
    s.get(name),
  );
  return value?.key;
}
export const forgetOutputKey = (name: string) =>
  run("readwrite", (s) => s.delete(name));
