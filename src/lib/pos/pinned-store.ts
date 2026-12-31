import { readPosSession } from "@/lib/auth/pos-session";
import { instanceKey, instanceScoped } from "@/lib/instance";
import { isOnline, subscribeConnectivity } from "@/lib/offline/connectivity";
import { isBrokenFunction } from "@/lib/offline/rpc-contracts";
import { deadline, isTransient, isUnavailableRpc, observe, type RemoteResponse } from "@/lib/offline/remote";
import { PINNED_LIMIT, normalizePinned, samePinned, type PinnedRef } from "@/lib/pos/pinned-items";
import { createSyncClient } from "@/lib/supabase/client";

export type PinnedSync = "loading" | "synced" | "pending" | "local" | "error";

export type PinnedState = {
  refs: PinnedRef[];
  sync: PinnedSync;
  /** The database has no pinned-items functions yet; pins stay on this device. */
  localOnly: boolean;
};

type Stored = { v: 1; refs: PinnedRef[]; synced_refs: PinnedRef[]; dirty: boolean; updated_at: string };

// Instance-scoped, so pos1, pos1_demo and pos2 never read each other's pins.
const STORAGE_KEY = instanceScoped("manzuma.pinned-pos.v1");
const CHANNEL = instanceScoped("manzuma-pinned-pos");
const RETRY_MS = 30_000;

const LOADING: PinnedState = { refs: [], sync: "loading", localOnly: false };
let state: PinnedState = LOADING;
let stored: Stored | null = null;
let started = false;
let syncing: Promise<void> | null = null;
let again = false;
let channel: BroadcastChannel | null = null;
const listeners = new Set<() => void>();

function readStored(): Stored | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const value = raw ? (JSON.parse(raw) as Partial<Stored>) : null;
    if (!value || value.v !== 1) {
      return null;
    }
    const refs = normalizePinned(value.refs);
    return {
      v: 1,
      refs,
      synced_refs: normalizePinned(value.synced_refs ?? (value.dirty ? [] : refs)),
      dirty: value.dirty === true,
      updated_at: typeof value.updated_at === "string" ? value.updated_at : "",
    };
  } catch (error) {
    console.warn("pinned items could not be read", error);
    return null;
  }
}

function publish(next: PinnedState): void {
  state = next;
  listeners.forEach((listener) => listener());
}

function persist(refs: PinnedRef[], dirty: boolean): void {
  stored = { v: 1, refs, synced_refs: dirty ? (stored?.synced_refs ?? []) : refs, dirty, updated_at: new Date().toISOString() };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch (error) {
    console.warn("pinned items could not be saved", error);
  }
  publish({ ...state, refs, sync: dirty ? "pending" : state.sync });
  channel?.postMessage("changed");
}

/** The database lacks the functions, or this deployment's role cannot call them. Pins stay local. */
function unavailable(response: RemoteResponse): boolean {
  return isUnavailableRpc(response) || isBrokenFunction(response.error) || response.error?.code === "42501" || response.status === 401 || response.status === 403;
}

function pinnedIds(refs: readonly PinnedRef[]): string[] {
  return refs.map((ref) => ref.product_id);
}

/** Live POS2 writes one pin at a time, then stores the order. */
async function savePinnedRemote(refs: readonly PinnedRef[], previous: readonly PinnedRef[]): Promise<RemoteResponse> {
  const userId = readPosSession()?.user.id ?? null;
  const next = new Set(pinnedIds(refs));
  const before = new Set(pinnedIds(previous));
  for (const productId of [...before].filter((id) => !next.has(id)).concat([...next].filter((id) => !before.has(id)))) {
    const toggled = await rpc("toggle_pinned_pos_item", {
      p_instance_id: instanceKey,
      p_max_items: PINNED_LIMIT,
      p_product_id: productId,
      p_user_id: userId,
    });
    if (toggled.error) {
      return toggled;
    }
    const body = toggled.data && typeof toggled.data === "object" ? (toggled.data as { ok?: unknown; error?: unknown }) : null;
    if (body?.ok === false) {
      return { ...toggled, error: { code: "P0001", message: typeof body.error === "string" ? body.error : "تعذر حفظ المثبتات." } };
    }
  }
  return rpc("reorder_pinned_pos_items", { p_instance_id: instanceKey, p_product_ids: pinnedIds(refs) });
}

function rpc(name: string, args?: Record<string, unknown>): Promise<RemoteResponse> {
  return Promise.resolve(createSyncClient().rpc(name, args).abortSignal(deadline())).then((response) => observe(response as RemoteResponse));
}

async function synchronize(): Promise<void> {
  if (!isOnline()) {
    publish({ ...state, sync: stored?.dirty ? "pending" : state.sync === "loading" ? "local" : state.sync });
    return;
  }
  try {
    if (stored?.dirty) {
      const sent = stored.refs;
      const saved = await savePinnedRemote(sent, stored.synced_refs);
      if (saved.error) {
        if (unavailable(saved) || isTransient(saved)) {
          publish({ ...state, sync: unavailable(saved) ? "local" : "pending", localOnly: unavailable(saved) });
          return;
        }
        publish({ ...state, sync: "error" });
        return;
      }
      // A change made while saving stays pending for the next run.
      if (stored.dirty && samePinned(stored.refs, sent)) {
        persist(stored.refs, false);
      }
    }
    if (stored?.dirty) {
      again = true;
      return;
    }
    const listed = await rpc("list_pinned_pos_items");
    if (listed.error) {
      // POS2 has toggle and reorder, and no list function. The local list stays authoritative.
      publish({ ...state, sync: unavailable(listed) ? "synced" : "error", localOnly: unavailable(listed) });
      return;
    }
    const remote = normalizePinned(listed.data);
    if (!stored?.dirty && !samePinned(remote, state.refs)) {
      persist(remote, false);
    }
    publish({ ...state, sync: "synced", localOnly: false });
  } catch (error) {
    console.warn("pinned items sync failed", error);
    publish({ ...state, sync: "error" });
  }
}

/** Sends pending changes and reads the store's list. One run at a time. */
export function syncPinnedItems(): Promise<void> {
  if (syncing) {
    again = true;
    return syncing;
  }
  syncing = synchronize()
    .finally(() => {
      syncing = null;
      if (again) {
        again = false;
        void syncPinnedItems();
      }
    });
  return syncing;
}

function start(): void {
  if (started || typeof window === "undefined") {
    return;
  }
  started = true;
  stored = readStored();
  publish({ refs: stored?.refs ?? [], sync: stored?.dirty ? "pending" : "loading", localOnly: false });
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = () => {
      const next = readStored();
      if (next) {
        stored = next;
        publish({ ...state, refs: next.refs });
      }
    };
  }
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) {
      const next = readStored();
      if (next) {
        stored = next;
        publish({ ...state, refs: next.refs });
      }
    }
  });
  subscribeConnectivity(() => {
    if (isOnline()) {
      void syncPinnedItems();
    }
  });
  window.setInterval(() => {
    if (stored?.dirty || state.sync === "error" || state.sync === "loading") {
      void syncPinnedItems();
    }
  }, RETRY_MS);
  void syncPinnedItems();
}

export function subscribePinned(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const pinnedSnapshot = (): PinnedState => state;
export const pinnedServerSnapshot = (): PinnedState => LOADING;

/** Saves the new order on this device at once, then sends it when online. */
export function savePinned(refs: PinnedRef[]): void {
  start();
  persist(normalizePinned(refs), true);
  void syncPinnedItems();
}
