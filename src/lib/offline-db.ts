import { instanceScoped } from "@/lib/instance";
import { MIRRORED_TABLES } from "@/lib/offline/tables";

const DB_NAME = instanceScoped("manzuma-offline");
const DB_VERSION = 4;
// Some browsers never answer an open request; callers must not wait forever.
const OPEN_TIMEOUT_MS = 8000;
export const LOCAL_SETTINGS_ID = "default";

export const OFFLINE_STORES = {
  kv: "kv",
  products: "products",
  storeSettings: "store_settings",
  posUsers: "pos_users",
  profiles: "profiles",
  heldCarts: "held_carts",
  offlineSalesQueue: "offline_sales_queue",
  syncQueue: "sync_queue",
} as const;

export type OfflineHeldCartRecord = {
  id: string;
  held_at: string;
  payload: unknown;
};

export type OfflineSaleQueueRecord = {
  id: string;
  idempotency_key: string;
  queued_at: string;
  status: string;
  payload: unknown;
};

export function canUseIdb(): boolean {
  return typeof window !== "undefined" && typeof window.indexedDB !== "undefined";
}

function ensureStore(
  db: IDBDatabase,
  name: string,
  options?: IDBObjectStoreParameters,
): void {
  if (!db.objectStoreNames.contains(name)) {
    db.createObjectStore(name, options);
  }
}

let connection: Promise<IDBDatabase> | null = null;

function connect(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    let abandoned = false;
    const timer = setTimeout(() => {
      abandoned = true;
      reject(new Error("تعذر فتح التخزين المحلي."));
    }, OPEN_TIMEOUT_MS);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      ensureStore(db, OFFLINE_STORES.kv);
      ensureStore(db, OFFLINE_STORES.storeSettings, { keyPath: "id" });
      ensureStore(db, OFFLINE_STORES.profiles, { keyPath: "id" });
      ensureStore(db, OFFLINE_STORES.heldCarts, { keyPath: "id" });
      ensureStore(db, OFFLINE_STORES.offlineSalesQueue, { keyPath: "id" });
      ensureStore(db, OFFLINE_STORES.posUsers, { keyPath: "id" });
      ensureStore(db, OFFLINE_STORES.syncQueue, { keyPath: "id" });
      for (const table of MIRRORED_TABLES) {
        ensureStore(db, table, { keyPath: "id" });
      }
      // Earlier versions kept a reduced catalog here; the next pull refills it.
      if (event.oldVersion > 0 && event.oldVersion < 3) {
        request.transaction?.objectStore(OFFLINE_STORES.products).clear();
      }
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (abandoned) {
        db.close();
        return;
      }
      const forget = () => {
        connection = null;
      };
      db.onversionchange = () => {
        db.close();
        forget();
      };
      db.onclose = forget;
      resolve(db);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error ?? new Error("تعذر فتح التخزين المحلي."));
    };
  });
}

export function openOfflineDb(): Promise<IDBDatabase> {
  connection ??= connect().catch((error: unknown) => {
    connection = null;
    throw error;
  });
  return connection;
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | null> {
  if (!canUseIdb()) {
    return null;
  }

  try {
    const db = await openOfflineDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const request = run(store);
      if (!request) {
        tx.oncomplete = () => resolve(null);
        tx.onerror = () => reject(tx.error);
        return;
      }
      request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
      request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error ?? new Error("local transaction aborted"));
    });
  } catch {
    return null;
  }
}

/** Like kvGet, but a storage failure throws. */
export async function kvGetStrict<T>(key: string): Promise<T | null> {
  if (!canUseIdb()) {
    return null;
  }
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_STORES.kv, "readonly");
    const request = tx.objectStore(OFFLINE_STORES.kv).get(key);
    request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
    request.onerror = () => reject(request.error);
    tx.onabort = () => reject(tx.error ?? new Error("local transaction aborted"));
  });
}

export async function kvGet<T>(key: string): Promise<T | null> {
  return withStore<T>(OFFLINE_STORES.kv, "readonly", (store) => store.get(key));
}

export async function kvSet(key: string, value: unknown): Promise<boolean> {
  if (!canUseIdb() || writesFrozen) {
    return false;
  }

  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORES.kv, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(OFFLINE_STORES.kv).put(value, key);
    });
    return true;
  } catch {
    return false;
  }
}

let writesFrozen = false;

export function offlineWritesFrozen(): boolean {
  return writesFrozen;
}

/** Drops cached shell and page data while keeping queued operations and frozen snapshots. */
export async function clearCachedShells(): Promise<void> {
  if (!canUseIdb()) {
    return;
  }

  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        [OFFLINE_STORES.kv, OFFLINE_STORES.storeSettings, OFFLINE_STORES.posUsers, OFFLINE_STORES.syncQueue, ...MIRRORED_TABLES],
        "readwrite",
      );
      const kv = tx.objectStore(OFFLINE_STORES.kv);
      kv.delete("shell");
      kv.delete("auth.unlock");
      kv.delete("store_settings.current");
      kv.delete(IDBKeyRange.bound("module.", "module.\uffff"));
      tx.objectStore(OFFLINE_STORES.storeSettings).clear();
      tx.objectStore(OFFLINE_STORES.posUsers).clear();
      // Unsynced operations keep their working copy; the next account resets it.
      const queue = tx.objectStore(OFFLINE_STORES.syncQueue).getAll();
      queue.onsuccess = () => {
        if ((queue.result as Array<{ status?: string }>).some((item) => item.status !== "synced")) {
          return;
        }
        for (const table of MIRRORED_TABLES) {
          tx.objectStore(table).clear();
        }
        kv.delete(IDBKeyRange.bound("mirror.", "mirror.\uffff"));
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (error) {
    console.warn("clearing cached shell failed", error);
  }
}

/** Clears every store and blocks later writes until the page reloads. */
export async function clearOfflineDb(): Promise<boolean> {
  if (!canUseIdb()) {
    return true;
  }

  writesFrozen = true;
  try {
    const db = await openOfflineDb();
    const names = Array.from(db.objectStoreNames);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(names, "readwrite");
      for (const name of names) {
        tx.objectStore(name).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch (error) {
    console.error("clearing offline storage failed", error);
    return false;
  }
}

async function replaceAll(
  storeName: string,
  rows: Array<Record<string, unknown>>,
): Promise<boolean> {
  if (!canUseIdb() || writesFrozen) {
    return false;
  }

  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      store.clear();
      for (const row of rows) {
        store.put(row);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

async function getAll<T>(storeName: string): Promise<T[]> {
  if (!canUseIdb()) {
    return [];
  }

  try {
    const db = await openOfflineDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const request = tx.objectStore(storeName).getAll();
      request.onsuccess = () => resolve((request.result as T[]) ?? []);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return [];
  }
}

export async function persistOfflinePosUsers(users: Array<{ id: string }>): Promise<boolean> {
  return replaceAll(OFFLINE_STORES.posUsers, users.map((user) => ({ ...user })));
}

export async function readOfflinePosUsers<T>(): Promise<T[]> {
  return getAll<T>(OFFLINE_STORES.posUsers);
}

export async function persistOfflineStoreSettings(
  settings: Record<string, unknown>,
): Promise<boolean> {
  // The shell placeholder shown before settings load has no name.
  if (!settings.store_name || settings.uninitialized === true) {
    return false;
  }
  await kvSet("store_settings.current", settings);
  return replaceAll(OFFLINE_STORES.storeSettings, [
    { ...settings, id: LOCAL_SETTINGS_ID, remote_id: settings.remote_id ?? settings.id },
  ]);
}

export async function readOfflineStoreSettings<T>(): Promise<T | null> {
  const rows = await getAll<T & { id?: string; remote_id?: string | boolean }>(OFFLINE_STORES.storeSettings);
  // Earlier versions stored the row under "current".
  const current = rows.find((row) => row.id === LOCAL_SETTINGS_ID) ?? rows.find((row) => row.id === "current") ?? rows[0];
  if (current) {
    if (current.remote_id === undefined) {
      return current;
    }
    const { remote_id: id, ...rest } = current;
    return { ...rest, id } as unknown as T;
  }
  return kvGet<T>("store_settings.current");
}

export async function persistOfflineProfile(
  profile: Record<string, unknown> & { id: string },
): Promise<boolean> {
  if (!canUseIdb() || writesFrozen || !profile.id) {
    return false;
  }

  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORES.profiles, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(OFFLINE_STORES.profiles).put(profile);
    });
    await kvSet("profiles.current", profile);
    return true;
  } catch {
    return false;
  }
}

export async function readOfflineProfile<T extends { id?: string }>(): Promise<T | null> {
  const cached = await kvGet<T>("profiles.current");
  if (cached?.id) {
    return cached;
  }
  const rows = await getAll<T>(OFFLINE_STORES.profiles);
  return rows[0] ?? null;
}

export async function persistOfflineHeldCarts(
  carts: Array<{ id: string; held_at?: string }>,
): Promise<boolean> {
  await kvSet("pos.held-carts", carts);
  return replaceAll(
    OFFLINE_STORES.heldCarts,
    carts.map((cart) => ({
      id: cart.id,
      held_at: cart.held_at ?? "",
      payload: cart,
    })),
  );
}

export async function readOfflineHeldCarts<T>(): Promise<T[]> {
  const rows = await getAll<OfflineHeldCartRecord>(OFFLINE_STORES.heldCarts);
  if (rows.length > 0) {
    return rows.map((row) => row.payload as T);
  }
  const cached = await kvGet<T[]>("pos.held-carts");
  return Array.isArray(cached) ? cached : [];
}

export async function persistOfflineSalesQueue(
  sales: Array<{ id: string; idempotency_key?: string; queued_at?: string; status?: string }>,
): Promise<boolean> {
  await kvSet("pos.offline-sales", sales);
  return replaceAll(
    OFFLINE_STORES.offlineSalesQueue,
    sales.map((sale) => ({
      id: sale.id,
      idempotency_key: sale.idempotency_key || sale.id,
      queued_at: sale.queued_at ?? "",
      status: sale.status ?? "pending",
      payload: sale,
    })),
  );
}

export async function readOfflineSalesQueue<T>(): Promise<T[]> {
  const rows = await getAll<OfflineSaleQueueRecord>(OFFLINE_STORES.offlineSalesQueue);
  if (rows.length > 0) {
    return rows.map((row) => row.payload as T);
  }
  const cached = await kvGet<T[]>("pos.offline-sales");
  return Array.isArray(cached) ? cached : [];
}
