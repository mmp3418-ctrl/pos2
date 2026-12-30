import { idbGet, idbSet, IDB_KEYS } from "@/lib/cache/idb";
import { instanceScoped } from "@/lib/instance";
import { readOfflineSalesQueue } from "@/lib/offline-db";
import type { CartItem, CompletedReceipt, InvoiceIdentitySnapshot } from "@/lib/pos/types";
import type { CompleteSaleInstantArgs, PaymentMethod } from "@/types/database";

const STORAGE_KEY = instanceScoped("manzuma.pos.offline-sales.v1");
export const OFFLINE_QUEUE_EVENT = "manzuma.pos.offline-sales.changed";

export type OfflineSaleStatus = "pending" | "syncing" | "failed" | "synced";

export type QueuedOfflineSale = {
  id: string;
  idempotency_key: string;
  queued_at: string;
  status: OfflineSaleStatus;
  error: string | null;
  shift_id: string;
  discount: string;
  paid_amount: string;
  payment_method: Extract<PaymentMethod, "cash" | "card" | "transfer" | "mixed">;
  items: CompleteSaleInstantArgs["p_items"];
  cart_items: CartItem[];
  receipt: CompletedReceipt;
  snapshot: InvoiceIdentitySnapshot;
};

function isPaymentMethod(
  value: unknown,
): value is QueuedOfflineSale["payment_method"] {
  return value === "cash" || value === "card" || value === "transfer" || value === "mixed";
}

function isQueuedSale(value: unknown): value is QueuedOfflineSale {
  if (!value || typeof value !== "object") {
    return false;
  }

  const sale = value as QueuedOfflineSale;
  return (
    typeof sale.id === "string" &&
    typeof sale.queued_at === "string" &&
    (sale.status === "pending" ||
      sale.status === "syncing" ||
      sale.status === "failed" ||
      sale.status === "synced") &&
    typeof sale.shift_id === "string" &&
    typeof sale.discount === "string" &&
    typeof sale.paid_amount === "string" &&
    isPaymentMethod(sale.payment_method) &&
    Array.isArray(sale.items) &&
    Array.isArray(sale.cart_items) &&
    Boolean(sale.receipt) &&
    Boolean(sale.snapshot)
  );
}

function normalizeQueuedSale(sale: QueuedOfflineSale): QueuedOfflineSale {
  return {
    ...sale,
    idempotency_key: sale.idempotency_key || sale.id,
  };
}

function notifyQueueChange(): void {
  if (typeof window === "undefined") {
    return;
  }

  window.dispatchEvent(new Event(OFFLINE_QUEUE_EVENT));
}

export function loadOfflineSales(): QueuedOfflineSale[] {
  if (typeof window === "undefined") {
    return [];
  }

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.filter(isQueuedSale).map(normalizeQueuedSale);
  } catch {
    return [];
  }
}

export function saveOfflineSales(sales: QueuedOfflineSale[]): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(sales));
    void idbSet(IDB_KEYS.offlineSales, sales);
    notifyQueueChange();
    return true;
  } catch {
    return false;
  }
}

export function enqueueOfflineSale(sale: QueuedOfflineSale): boolean {
  const normalized = normalizeQueuedSale(sale);
  const current = loadOfflineSales().filter(
    (entry) =>
      entry.id !== normalized.id &&
      entry.idempotency_key !== normalized.idempotency_key,
  );
  return saveOfflineSales([...current, normalized]);
}

export function updateOfflineSale(
  id: string,
  patch: Partial<Pick<QueuedOfflineSale, "status" | "error" | "receipt">>,
): boolean {
  const next = loadOfflineSales().map((sale) =>
    sale.id === id ? { ...sale, ...patch } : sale,
  );
  return saveOfflineSales(next);
}

export function removeOfflineSale(id: string): boolean {
  return saveOfflineSales(loadOfflineSales().filter((sale) => sale.id !== id));
}

export function pendingOfflineSales(sales = loadOfflineSales()): QueuedOfflineSale[] {
  return sales.filter(
    (sale) =>
      sale.status === "pending" || sale.status === "failed" || sale.status === "syncing",
  );
}

export async function hydrateOfflineSales(): Promise<QueuedOfflineSale[]> {
  const local = loadOfflineSales();
  if (local.length > 0) {
    void idbSet(IDB_KEYS.offlineSales, local);
    return local;
  }

  const stored =
    (await idbGet<unknown>(IDB_KEYS.offlineSales)) ??
    (await readOfflineSalesQueue<unknown>());
  if (!Array.isArray(stored)) {
    return [];
  }

  const sales = stored.filter(isQueuedSale).map(normalizeQueuedSale);
  if (sales.length > 0) {
    saveOfflineSales(sales);
  }
  return sales;
}
