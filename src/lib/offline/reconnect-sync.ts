import { readShellCache, writeModuleCache, writeShellCache } from "@/lib/cache/session-cache";
import { loadLiveShellState } from "@/lib/data/session";
import { completeSaleInstant } from "@/lib/data/pos";
import { flushPendingSettings } from "@/lib/dual-write-settings";
import { isNetworkCheckoutFailure } from "@/lib/pos/checkout-network";
import {
  pendingOfflineSales,
  removeOfflineSale,
  updateOfflineSale,
  type QueuedOfflineSale,
} from "@/lib/pos/offline-queue";
import { pingSupabaseReachability } from "@/lib/offline/connectivity";
import { flushQueue } from "@/lib/offline/engine";
import { pullAllTables } from "@/lib/offline/mirror";
import { countQueue, isUnsynced } from "@/lib/offline/queue";
import { readQueue } from "@/lib/offline/store";
import { createClient } from "@/lib/supabase/client";
import { emitSyncEvent } from "@/lib/sync/bus";
import { pullModules } from "@/lib/sync/hydrate";
import type { UserRole } from "@/types/database";

export const RECONNECT_SYNC_EVENT = "manzuma.offline.sync";

export type ReconnectSyncStatus = {
  running: boolean;
  message: string | null;
};

let lastStatus: ReconnectSyncStatus = { running: false, message: null };

function setStatus(status: ReconnectSyncStatus): void {
  lastStatus = status;
  window.dispatchEvent(new Event(RECONNECT_SYNC_EVENT));
}

export function getReconnectSyncStatus(): ReconnectSyncStatus {
  return lastStatus;
}

/** Operations recorded on this device that the database has not confirmed. */
export async function countUnsynced(): Promise<number> {
  return (await readQueue()).filter(isUnsynced).length + pendingOfflineSales().length;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

// Sales queued by versions before the shared sync queue.
async function replaySale(sale: QueuedOfflineSale): Promise<"ok" | "retry" | "fail"> {
  updateOfflineSale(sale.id, { status: "syncing", error: null });

  try {
    const { data, error } = await completeSaleInstant(
      createClient(),
      {
        p_shift_id: sale.shift_id,
        p_discount: sale.discount,
        p_payment_method: sale.payment_method,
        p_items: sale.items,
        p_customer_id: null,
      },
      {
        p_customer_id: null,
        p_shift_id: sale.shift_id,
        p_discount: sale.discount,
        p_paid_amount: sale.paid_amount,
        p_payment_method: sale.payment_method,
        p_items: sale.items,
      },
      { idempotencyKey: sale.idempotency_key || sale.id, snapshot: sale.snapshot },
    );

    if (error || !data) {
      if (isNetworkCheckoutFailure(error)) {
        updateOfflineSale(sale.id, { status: "pending", error: error ?? null });
        return "retry";
      }
      updateOfflineSale(sale.id, {
        status: "failed",
        error: error ?? "تعذر مزامنة الفاتورة.",
      });
      return "fail";
    }

    removeOfflineSale(sale.id);
    return "ok";
  } catch (syncError: unknown) {
    const message =
      syncError instanceof Error ? syncError.message : "تعذر مزامنة الفاتورة.";
    if (isNetworkCheckoutFailure(message)) {
      updateOfflineSale(sale.id, { status: "pending", error: message });
      return "retry";
    }
    updateOfflineSale(sale.id, { status: "failed", error: message });
    return "fail";
  }
}

let drainingLegacy: Promise<void> | null = null;

async function drainLegacySales(): Promise<void> {
  const seen = new Set<string>();

  for (const sale of pendingOfflineSales()) {
    const key = sale.idempotency_key || sale.id;
    if (seen.has(key)) {
      removeOfflineSale(sale.id);
      continue;
    }
    seen.add(key);

    let attempt = 0;
    let result: "ok" | "retry" | "fail" = "retry";
    while (attempt < 3 && result === "retry") {
      result = await replaySale(sale);
      if (result === "retry") {
        attempt += 1;
        if (attempt < 3) {
          await wait(400 * 2 ** (attempt - 1));
        }
      }
    }

    if (result === "retry") {
      break;
    }
  }
}

/** Sends everything queued, oldest first. */
export async function flushPendingOperations(): Promise<void> {
  drainingLegacy ??= drainLegacySales().finally(() => {
    drainingLegacy = null;
  });
  await drainingLegacy;
  await flushQueue();
}

async function refreshOfflineCatalogs(userId: string): Promise<void> {
  const pulled = await pullAllTables();
  const shell = await loadLiveShellState(createClient(), userId);

  if (shell.profile?.is_active) {
    const failed = await pullModules(shell.profile);
    if (!pulled && (failed.includes("pos") || failed.includes("products"))) {
      throw new Error(`catalog refresh failed: ${failed.join(", ")}`);
    }
    // Read again, so edits saved while the modules loaded are kept.
    const latest = await loadLiveShellState(createClient(), userId);
    if (latest.profile?.is_active && !latest.storeSettings.uninitialized) {
      writeShellCache({
        storeSettings: latest.storeSettings,
        profile: latest.profile,
        activeShift: latest.shiftKnown ? latest.activeShift : (readShellCache<{ activeShift?: unknown }>()?.activeShift ?? null),
      });
      writeModuleCache("settings", latest.storeSettings);
    }
  }
}

export async function runReconnectSync(input: {
  userId: string;
  role: UserRole;
}): Promise<ReconnectSyncStatus> {
  if (lastStatus.running) {
    return lastStatus;
  }
  setStatus({ running: true, message: null });

  try {
    if (!(await pingSupabaseReachability())) {
      setStatus({ running: false, message: "تعذر الوصول إلى الخادم. العمليات محفوظة على هذا الجهاز." });
      return lastStatus;
    }
    await flushPendingSettings();
    await flushPendingOperations();
    await refreshOfflineCatalogs(input.userId);
    emitSyncEvent("all");
    const { pending } = countQueue(await readQueue());
    setStatus({
      running: false,
      message: pending > 0 ? "بعض العمليات تنتظر عملية سابقة أو حساب صاحبها." : null,
    });
  } catch (error) {
    console.warn("sync failed", error);
    setStatus({ running: false, message: "تعذر إكمال المزامنة. أعد المحاولة." });
  }

  return lastStatus;
}
