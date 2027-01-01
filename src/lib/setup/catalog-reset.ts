import { readPosSession } from "@/lib/auth/pos-session";
import { isMissingFunction } from "@/lib/data/pos-users";
import { ensureOnline } from "@/lib/offline/connectivity";
import { invalidateMirror, refreshMirror } from "@/lib/offline/mirror";
import { isUnsynced } from "@/lib/offline/queue";
import { localStoreAvailable, mutateState } from "@/lib/offline/store";
import type { MirroredTable } from "@/lib/offline/tables";
import { createClient } from "@/lib/supabase/client";
import { emitSyncEvent } from "@/lib/sync/bus";
import { beginTx, canUseIdb, OFFLINE_STORES } from "@/lib/offline-db";

export const CATALOG_RESET_CONFIRMATION = "تصفير المنتجات";

const CATALOG_TABLES: MirroredTable[] = ["products", "stock_movements", "sale_refunds", "sale_refund_items"];
const CATALOG_KINDS = new Set(["product_create", "product_update", "stock_adjust", "sale_refund"]);

export function isCatalogResetConfirmed(value: string): boolean {
  return value.trim() === CATALOG_RESET_CONFIRMATION;
}

/** Clears cached products, stock and returns on this device. Sales, debts, shifts, users and settings stay. */
export async function clearLocalCatalogCaches(): Promise<void> {
  if (localStoreAvailable()) {
    await mutateState((state) => {
      for (const table of CATALOG_TABLES) {
        state.tables[table].clear();
      }
      state.queue = state.queue.filter((item) => !(isUnsynced(item) && CATALOG_KINDS.has(item.kind)));
      state.meta.read_at = { ...state.meta.read_at };
      for (const table of CATALOG_TABLES) {
        delete state.meta.read_at?.[table];
        state.meta.columns[table] = undefined;
      }
    });
  }

  if (canUseIdb()) {
    try {
      const tx = await beginTx([OFFLINE_STORES.kv, ...CATALOG_TABLES], "readwrite");
      for (const table of CATALOG_TABLES) {
        tx.objectStore(table).clear();
      }
      tx.objectStore(OFFLINE_STORES.kv).delete("module.products");
      await tx.done;
    } catch (error) {
      console.warn("clearing local catalog caches failed", error);
    }
  }

  if (typeof window !== "undefined") {
    const keys: string[] = [];
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index);
      if (key && key.includes("module.products")) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      window.sessionStorage.removeItem(key);
    }
  }

  invalidateMirror(CATALOG_TABLES);
  emitSyncEvent(["products", "sales", "reports"]);
}

export async function requestCatalogReset(confirmation: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isCatalogResetConfirmed(confirmation)) {
    return { ok: false, error: `اكتب «${CATALOG_RESET_CONFIRMATION}» للتأكيد.` };
  }
  if (readPosSession()?.user.role !== "admin") {
    return { ok: false, error: "هذه العملية متاحة للمدير فقط." };
  }

  if (!(await ensureOnline())) {
    return { ok: false, error: "يلزم الاتصال لتصفير المنتجات والمخزون والمرتجعات." };
  }

  const { error } = await createClient()
    .rpc("reset_pos2_products_stock_returns")
    .abortSignal(AbortSignal.timeout(60_000));
  if (error && isMissingFunction(error)) {
    return { ok: false, error: "دالة تصفير المنتجات غير مثبتة في قاعدة البيانات." };
  }
  if (error) {
    console.warn("reset_pos2_products_stock_returns failed", error.code);
    return { ok: false, error: "تعذر تصفير المنتجات والمخزون والمرتجعات. لم تُحذف المبيعات أو الديون." };
  }

  await clearLocalCatalogCaches();
  if (await ensureOnline()) {
    await refreshMirror(CATALOG_TABLES);
  }
  return { ok: true };
}
