/** A small key-value store on this device: IndexedDB, or memory for tests. Values are structured-cloned. */
export interface Store {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export function memoryStore(): Store {
  const held = new Map<string, unknown>();
  return {
    get: async (key) => structuredClone(held.get(key)),
    set: async (key, value) => { held.set(key, structuredClone(value)); },
    delete: async (key) => { held.delete(key); },
    keys: async () => [...held.keys()],
  };
}

export function indexedStore(name = "sync.private"): Store {
  let opened: Promise<IDBDatabase> | null = null;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("kv"); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  });
  const run = async <T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = (await open()).transaction("kv", mode, mode === "readwrite" ? { durability: "strict" } : {});
    const request = work(tx.objectStore("kv"));
    return new Promise((resolve, reject) => {
      // A write counts only once the transaction has committed.
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (key) => run("readonly", (s) => s.get(key)),
    set: async (key, value) => { await run("readwrite", (s) => s.put(value, key)); },
    delete: async (key) => { await run("readwrite", (s) => s.delete(key)); },
    keys: async () => (await run("readonly", (s) => s.getAllKeys())).map(String),
  };
}

export const VAULT_PREFIX = "vault|";
/** At sign-out: every wallet kept on this device, whoever's. */
export async function forgetAllVaults(store: Store): Promise<void> {
  for (const key of await store.keys()) if (key.startsWith(VAULT_PREFIX)) await store.delete(key);
}
