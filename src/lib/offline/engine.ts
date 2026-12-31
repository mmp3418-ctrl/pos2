import { readPosSession } from "@/lib/auth/pos-session";
import { instanceScoped } from "@/lib/instance";
import { isBrowserOffline, pingSupabaseReachability, subscribeConnectivity } from "@/lib/offline/connectivity";
import { applyEffect, revertEffect } from "@/lib/offline/effects";
import { claimMirror, ensureMirror, invalidateMirror, refreshMirror, remapIds } from "@/lib/offline/mirror";
import { OPERATION_MUTATION, OperationRejected, normalizeProductFields, planOperation, type Operation, type SyncItem } from "@/lib/offline/operations";
import { drainQueue, isFailed, isUnsynced, withDependents } from "@/lib/offline/queue";
import { deadline, isMissingFunction, isTransient, observe, type RemoteResponse } from "@/lib/offline/remote";
import { UNKEYED_KINDS, hasAtomicSale, sendOperation } from "@/lib/offline/sender";
import { localStoreAvailable, mutateState, readQueue, readState, type LocalState } from "@/lib/offline/store";
import { MIRRORED_TABLES, emptyTables, type MirroredTable } from "@/lib/offline/tables";
import { createSyncClient } from "@/lib/supabase/client";
import { emitSyncEvent } from "@/lib/sync/bus";
import { domainsForMutation } from "@/lib/sync/domains";

const WAIT_MS = 5000;
const NO_LOCAL_COPY = "بيانات المتجر غير محفوظة على هذا الجهاز بعد. اتصل بالإنترنت مرة واحدة لتحميلها.";
const KEEP_SYNCED = 30;
const KEEP_IDS = 1000;
const LOCK = instanceScoped("manzuma-sync-flush");

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const now = () => new Date().toISOString();

export function newId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // randomUUID is missing on plain-HTTP LAN addresses.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function announce(items: SyncItem[]): void {
  if (items.length > 0) {
    emitSyncEvent(items.flatMap((item) => domainsForMutation(OPERATION_MUTATION[item.kind])));
  }
}

function touchedTables(items: SyncItem[]): MirroredTable[] {
  const tables = new Set(items.flatMap((item) => item.effects.map((e) => e.table)));
  if (tables.has("sales")) {
    tables.add("payments").add("sale_items");
  }
  if (tables.has("purchases")) {
    tables.add("payments");
  }
  return [...tables];
}

function drop(state: LocalState, items: SyncItem[]): void {
  const ids = new Set(items.map((i) => i.id));
  for (const item of [...items].reverse()) {
    for (const effect of [...item.effects].reverse()) {
      revertEffect(state.tables, remapIds(effect, state.meta.ids));
    }
  }
  state.queue = state.queue.filter((i) => !ids.has(i.id));
  // Edits made after the dropped ones stay in effect.
  const from = Math.min(...items.map((i) => i.seq));
  const reverted = new Set(items.flatMap((i) => i.effects.filter((e) => e.set).map((e) => `${e.table}.${e.id}`)));
  for (const later of state.queue) {
    if (later.seq <= from || !isUnsynced(later)) {
      continue;
    }
    for (const effect of remapIds(later.effects, state.meta.ids)) {
      if (effect.set && reverted.has(`${effect.table}.${effect.id}`)) {
        applyEffect(state.tables, { table: effect.table, id: effect.id, set: effect.set });
      }
    }
  }
}

function prepared(operation: Operation, state: LocalState, remap: boolean): Operation {
  const next = (remap ? { ...operation, payload: remapIds(operation.payload, state.meta.ids) } : operation) as Operation;
  if (next.kind === "product_create") {
    return { ...next, payload: { ...next.payload, fields: normalizeProductFields(next.payload.fields) } };
  }
  if (next.kind === "product_update") {
    return { ...next, payload: { ...next.payload, fields: normalizeProductFields(next.payload.fields, state.tables.products.get(next.payload.id)) } };
  }
  return next;
}

type Support = { keyed: boolean; full: boolean; keyed_sales: boolean };
let confirmed: Support | null = null;

/** Null when the database could not be reached. */
async function probeSupport(): Promise<Support | null> {
  if (confirmed) {
    return confirmed;
  }
  const response = observe((await createSyncClient().rpc("sync_operation", { p_key: "", p_kind: "probe", p_payload: {} }).abortSignal(deadline())) as RemoteResponse);
  if (isTransient(response)) {
    return null;
  }
  const keyed = !isMissingFunction(response) && response.status !== 404;
  const keyedSales = keyed || (await hasAtomicSale());
  if (keyedSales === null) {
    return null;
  }
  const support = { keyed, full: keyed && (response.data as { all_operations?: unknown } | null)?.all_operations === true, keyed_sales: keyedSales };
  confirmed = keyed ? support : null;
  return support;
}

async function detectSupport(): Promise<Support> {
  const support = confirmed ?? (isBrowserOffline() ? null : await probeSupport());
  if (!support) {
    const { meta } = await readState([]);
    return { keyed: meta.keyed === true, full: meta.full === true, keyed_sales: meta.keyed === true || meta.keyed_sales === true };
  }
  await mutateState((state) => {
    state.meta = { ...state.meta, ...support };
  });
  return support;
}

/** Whether the database accepts writes only through its sync functions. */
export async function acceptsOnlySyncFunctions(): Promise<boolean> {
  if (localStoreAvailable()) {
    return (await detectSupport()).full;
  }
  return !isBrowserOffline() && (await probeSupport())?.full === true;
}

const FULL_ONLY = new Set<SyncItem["kind"]>(["purchase_complete", "supplier_payment"]);

async function flushOnce(): Promise<{ synced: number; interrupted: boolean }> {
  const user = readPosSession()?.user;
  const queue = await readQueue();
  if (!user || !queue.some((i) => isUnsynced(i) && !isFailed(i))) {
    return { synced: 0, interrupted: false };
  }
  const { keyed, full, keyed_sales: keyedSales } = await detectSupport();
  if (isBrowserOffline()) {
    return { synced: 0, interrupted: true };
  }
  let ids = { ...(await readState([])).meta.ids };
  const done: SyncItem[] = [];

  const result = await drainQueue(queue, {
    wait,
    now,
    offline: isBrowserOffline,
    repeatable: (item) =>
      full || (!FULL_ONLY.has(item.kind) && (keyed || !UNKEYED_KINDS.has(item.kind) || (item.kind === "sale_complete" && keyedSales))),
    allowed: (item) => readPosSession()?.user.id === user.id && (item.actor_id === user.id || user.role === "admin"),
    send: async (item) => {
      const sent = await sendOperation(item, ids, full);
      if (sent.ids) {
        ids = { ...ids, ...sent.ids };
        const learned = sent.ids;
        await mutateState((state) => {
          state.meta = { ...state.meta, ids: Object.fromEntries(Object.entries({ ...state.meta.ids, ...learned }).slice(-KEEP_IDS)) };
          for (const table of MIRRORED_TABLES) {
            state.tables[table] = new Map([...state.tables[table].values()].map((row) => {
              const next = remapIds(row, learned);
              return [next.id, next];
            }));
          }
        });
      }
      return sent.outcome;
    },
    save: async (item) => {
      if (item.status === "synced") {
        done.push(item);
      }
      await mutateState((state) => {
        state.queue = state.queue.map((i) => (i.id === item.id ? item : i));
      });
    },
  });

  if (done.length > 0) {
    const tables = touchedTables(done);
    invalidateMirror(tables);
    await refreshMirror(tables);
    await mutateState((state) => {
      const old = new Set(state.queue.filter((i) => !isUnsynced(i)).slice(0, -KEEP_SYNCED).map((i) => i.id));
      state.queue = state.queue.filter((i) => !old.has(i.id));
    });
    announce(done);
  }
  return result;
}

let flushing: Promise<void> | null = null;
let again = false;

/** Sends queued operations in order. Only one tab sends at a time. */
export function flushQueue(): Promise<void> {
  if (!localStoreAvailable() || isBrowserOffline()) {
    return Promise.resolve();
  }
  if (flushing) {
    again = true;
    return flushing;
  }
  const run = async () => {
    do {
      again = false;
      const { interrupted } = await flushOnce();
      if (interrupted) {
        break;
      }
    } while (again && !isBrowserOffline());
  };
  flushing = (navigator.locks ? navigator.locks.request(LOCK, run) : run())
    .then(() => undefined)
    .catch((error: unknown) => console.error("flushing the sync queue failed", error))
    .finally(() => {
      flushing = null;
    });
  return flushing;
}

function wentOffline(): Promise<void> {
  return new Promise((resolve) => {
    const stop = subscribeConnectivity(() => {
      if (isBrowserOffline()) {
        stop();
        resolve();
      }
    });
    setTimeout(stop, WAIT_MS);
  });
}

export type Submitted = { error: string | null; item: SyncItem | null };

type Build = (id: string, at: string, state: LocalState) => Operation;

/** Without local storage, databases that accept writes only through functions are called directly. */
async function sendDirectly(build: Build, actorId: string, id: string): Promise<Submitted | null> {
  if (isBrowserOffline() || !(await probeSupport())?.full) {
    return null;
  }
  const at = now();
  const empty: LocalState = { tables: emptyTables(), queue: [], meta: { owner: null, pulled_at: null, seq: 0, columns: {}, ids: {} } };
  const operation = prepared(build(id, at, empty), empty, false);
  const item = { ...operation, id, seq: 0, label: "", actor_id: actorId, status: "syncing", attempts: 1, error: null, created_at: at, creates: [], refs: [], effects: [] } as SyncItem;
  const { outcome } = await sendOperation(item, {}, true);
  if (outcome.status !== "synced") {
    return { error: outcome.error, item: null };
  }
  const done = { ...item, status: "synced", result: outcome.result ?? null } as SyncItem;
  announce([done]);
  return { error: null, item: done };
}

/**
 * Applies an operation locally and queues it. When online, waits briefly for
 * the database so a rejection reaches the caller. Returns null when no local
 * copy is available and the caller should use the database directly.
 */
export async function submitOperation(build: Build, options?: { id?: string; standalone?: boolean; ownFallback?: boolean }): Promise<Submitted | null> {
  const user = readPosSession()?.user;
  if (!user) {
    return null;
  }
  if (!(await ensureMirror())) {
    if (!isBrowserOffline() || !localStoreAvailable()) {
      return sendDirectly(build, user.id, options?.id ?? newId());
    }
    // Operations that need no earlier records can still wait in the queue.
    if (!options?.standalone) {
      return options?.ownFallback ? null : { error: NO_LOCAL_COPY, item: null };
    }
    await mutateState((state) => {
      claimMirror(state, user.id);
      state.meta = { ...state.meta, local_only: true };
    });
  }
  const id = options?.id ?? newId();
  const at = now();
  let item: SyncItem;
  try {
    item = await mutateState((state) => {
      claimMirror(state, user.id);
      const existing = state.queue.find((i) => i.id === id);
      if (existing && isFailed(existing) && !existing.uncertain) {
        // Submitting the same operation again retries it.
        const again: SyncItem = { ...existing, status: "pending", error: null };
        state.queue = state.queue.map((i) => (i.id === id ? again : i));
        return again;
      }
      if (existing) {
        return existing;
      }
      const built = build(id, at, state);
      // A screen opened before a sync may still hold a local id.
      const operation = prepared(built, state, true);
      const plan = planOperation(state.tables, operation, { id, actor: user, now: at, newId });
      const seq = Math.max(state.meta.seq, state.queue.at(-1)?.seq ?? 0) + 1;
      state.meta = { ...state.meta, seq };
      const next = { ...operation, ...plan, id, seq, actor_id: user.id, status: "pending", attempts: 0, error: null, created_at: at } as SyncItem;
      state.queue.push(next);
      return next;
    });
  } catch (error) {
    if (error instanceof OperationRejected) {
      return { error: error.message, item: null };
    }
    console.error("saving operation locally failed", error);
    return { error: "تعذر حفظ العملية على هذا الجهاز. تحقق من مساحة التخزين.", item: null };
  }

  if (!isBrowserOffline()) {
    await Promise.race([flushQueue(), wait(WAIT_MS), wentOffline()]);
    const settled = await mutateState((state) => {
      const current = state.queue.find((i) => i.id === id) ?? item;
      const group = withDependents(state.queue, id);
      if (isFailed(current) && !current.uncertain && group.length === 1) {
        drop(state, group);
        return { current, dropped: true };
      }
      return { current, dropped: false };
    });
    if (settled.dropped) {
      invalidateMirror(touchedTables([item]));
      return { error: settled.current.error ?? "رفضت قاعدة البيانات هذه العملية.", item: null };
    }
    item = settled.current;
  }
  if (isUnsynced(item)) {
    announce([item]);
  }
  return { error: null, item };
}

export async function retryOperation(id: string): Promise<void> {
  await mutateState((state) => {
    state.queue = state.queue.map((i) => (i.id === id && isFailed(i) ? { ...i, status: "pending", error: null, uncertain: false } : i));
  });
  if (isBrowserOffline()) {
    await pingSupabaseReachability();
  }
  await flushQueue();
}

/** Removes a failed operation and those built on it, undoing their local effect. */
export async function discardOperation(id: string): Promise<void> {
  const dropped = await mutateState((state) => {
    const group = withDependents(state.queue, id);
    if (!group[0] || !isFailed(group[0])) {
      return [];
    }
    drop(state, group);
    return group;
  });
  invalidateMirror(MIRRORED_TABLES);
  announce(dropped);
  await flushQueue();
}
