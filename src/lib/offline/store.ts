import { instanceScoped } from "@/lib/instance";
import { OFFLINE_STORES, canUseIdb, offlineWritesFrozen, openOfflineDb } from "@/lib/offline-db";
import type { SyncItem } from "@/lib/offline/operations";
import { inOrder } from "@/lib/offline/queue";
import { MIRRORED_TABLES, emptyTables, type MirroredTable, type Row, type Tables } from "@/lib/offline/tables";

export const SYNC_QUEUE_EVENT = "manzuma.sync-queue.changed";
const CHANNEL = instanceScoped("manzuma-sync-queue");

export type MirrorMeta = {
  owner: string | null;
  pulled_at: string | null;
  /** Operations were recorded here before any copy of the database arrived. */
  local_only?: boolean;
  seq: number;
  /** Columns each table has in the database; null marks a missing table. */
  columns: Partial<Record<MirroredTable, string[] | null>>;
  /** Local id to database id, where the database chose its own. */
  ids: Record<string, string>;
  /** Tables with more rows in the database than this device keeps. */
  truncated?: MirroredTable[];
  /** When the read behind each table's copy started, shared across tabs. */
  read_at?: Partial<Record<MirroredTable, number>>;
  /** Whether sales reach a function that deduplicates them. */
  keyed_sales?: boolean;
  /** Whether migration 021 is installed. */
  keyed?: boolean;
  /** Whether sync_operation accepts every kind of operation. */
  full?: boolean;
};

const META_KEY = "mirror.meta";
const emptyMeta = (): MirrorMeta => ({ owner: null, pulled_at: null, seq: 0, columns: {}, ids: {} });

export type LocalState = { tables: Tables; queue: SyncItem[]; meta: MirrorMeta };

let channel: BroadcastChannel | null = null;

function bus(): BroadcastChannel | null {
  if (!channel && typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = () => window.dispatchEvent(new Event(SYNC_QUEUE_EVENT));
  }
  return channel;
}

export function notifyQueue(): void {
  window.dispatchEvent(new Event(SYNC_QUEUE_EVENT));
  bus()?.postMessage("changed");
}

export function subscribeQueue(listener: () => void): () => void {
  bus();
  window.addEventListener(SYNC_QUEUE_EVENT, listener);
  return () => window.removeEventListener(SYNC_QUEUE_EVENT, listener);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function load(tx: IDBTransaction, names: readonly MirroredTable[]): Promise<LocalState> {
  const tables = emptyTables();
  const [queue, meta] = await Promise.all([
    request(tx.objectStore(OFFLINE_STORES.syncQueue).getAll() as IDBRequest<SyncItem[]>),
    request(tx.objectStore(OFFLINE_STORES.kv).get(META_KEY) as IDBRequest<MirrorMeta | undefined>),
    ...names.map(async (name) => {
      const rows = await request(tx.objectStore(name).getAll() as IDBRequest<Row[]>);
      tables[name] = new Map(rows.map((row) => [row.id, row]));
    }),
  ]);
  return { tables, queue: inOrder(queue), meta: { ...emptyMeta(), ...meta } };
}

export function localStoreAvailable(): boolean {
  return canUseIdb() && !offlineWritesFrozen();
}

export async function readState(names: readonly MirroredTable[] = MIRRORED_TABLES): Promise<LocalState> {
  const db = await openOfflineDb();
  return load(db.transaction([OFFLINE_STORES.kv, OFFLINE_STORES.syncQueue, ...names], "readonly"), names);
}

export async function readQueue(): Promise<SyncItem[]> {
  return localStoreAvailable() ? (await readState([])).queue : [];
}

/**
 * Runs `change` on the stored state and writes every difference in the same
 * IndexedDB transaction. `change` must be synchronous; throwing discards it.
 */
export async function mutateState<T>(change: (state: LocalState) => T): Promise<T> {
  if (!localStoreAvailable()) {
    throw new Error("local storage unavailable");
  }
  const db = await openOfflineDb();
  const tx = db.transaction([OFFLINE_STORES.kv, OFFLINE_STORES.syncQueue, ...MIRRORED_TABLES], "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("local transaction aborted"));
  });
  done.catch(() => undefined);

  let result: T;
  let queueChanged = false;
  try {
    const state = await load(tx, MIRRORED_TABLES);
    const before = MIRRORED_TABLES.map((name) => new Map(state.tables[name]));
    const queueBefore = new Map(state.queue.map((item) => [item.id, item]));
    const metaBefore = JSON.stringify(state.meta);
    result = change(state);

    MIRRORED_TABLES.forEach((name, index) => {
      const store = tx.objectStore(name);
      const old = before[index];
      const next = state.tables[name];
      for (const id of old.keys()) {
        if (!next.has(id)) store.delete(id);
      }
      for (const [id, row] of next) {
        const prior = old.get(id);
        if (prior !== row && (!prior || JSON.stringify(prior) !== JSON.stringify(row))) store.put(row);
      }
    });
    const queue = tx.objectStore(OFFLINE_STORES.syncQueue);
    for (const item of state.queue) {
      if (queueBefore.get(item.id) !== item) {
        queue.put(item);
        queueChanged = true;
      }
      queueBefore.delete(item.id);
    }
    for (const id of queueBefore.keys()) {
      queue.delete(id);
      queueChanged = true;
    }
    if (JSON.stringify(state.meta) !== metaBefore) {
      tx.objectStore(OFFLINE_STORES.kv).put(state.meta, META_KEY);
    }
  } catch (error) {
    tx.abort();
    throw error;
  }
  await done;
  if (queueChanged) {
    notifyQueue();
  }
  return result;
}
