import { isBrowserOffline } from "@/lib/offline/connectivity";
import { isBrokenFunction } from "@/lib/offline/rpc-contracts";
import { deadline, isTransient, isUnavailableRpc, observe, type RemoteResponse } from "@/lib/offline/remote";
import { beginTx, canUseIdb, OFFLINE_STORES } from "@/lib/offline-db";
import { createSyncClient } from "@/lib/supabase/client";

export type OutboxKind = "cash_drawer_open" | "sale_cancel" | "pay_pos_debt" | "customer_payment";

export type OutboxRecord = {
  id: string;
  kind: OutboxKind | string;
  payload: Record<string, unknown>;
  status: "pending" | "synced";
  created_at: string;
  source?: "rpc" | "sync_queue";
};

async function put(record: OutboxRecord): Promise<boolean> {
  if (!canUseIdb()) {
    return false;
  }
  try {
    const tx = await beginTx(OFFLINE_STORES.syncOutbox, "readwrite");
    tx.objectStore(OFFLINE_STORES.syncOutbox).put(record);
    await tx.done;
    return true;
  } catch (error) {
    console.warn("saving the local outbox failed", error);
    return false;
  }
}

async function pending(): Promise<OutboxRecord[]> {
  if (!canUseIdb()) {
    return [];
  }
  try {
    const tx = await beginTx(OFFLINE_STORES.syncOutbox, "readonly");
    const rows = await new Promise<OutboxRecord[]>((resolve, reject) => {
      const request = tx.objectStore(OFFLINE_STORES.syncOutbox).getAll();
      request.onsuccess = () => resolve((request.result as OutboxRecord[]) ?? []);
      request.onerror = () => reject(request.error);
    });
    await tx.done;
    return rows.filter((row) => row.status !== "synced" && row.source !== "sync_queue");
  } catch (error) {
    console.warn("reading the local outbox failed", error);
    return [];
  }
}

function queueable(response: RemoteResponse): boolean {
  return isTransient(response) || isUnavailableRpc(response) || isBrokenFunction(response.error);
}

async function call(name: string, args: Record<string, unknown>): Promise<RemoteResponse> {
  return observe((await createSyncClient().rpc(name, args).abortSignal(deadline())) as RemoteResponse);
}

async function sendOutboxItem(record: OutboxRecord): Promise<boolean> {
  const payload = { kind: record.kind, ...record.payload };
  for (const args of [
    { p_payload: payload },
    { p_item: { id: record.id, kind: record.kind, payload: record.payload } },
    { p_id: record.id, p_kind: record.kind, p_payload: record.payload },
  ]) {
    const response = await call("sync_pos_outbox_item", args);
    if (!response.error) {
      return true;
    }
    if (!isUnavailableRpc(response) && !isBrokenFunction(response.error)) {
      return false;
    }
  }
  return false;
}

async function sendRecord(record: OutboxRecord): Promise<boolean> {
  if (await sendOutboxItem(record)) {
    return true;
  }
  if (record.kind === "cash_drawer_open") {
    const response = await call("log_cash_drawer_open", { p_shift_id: record.payload.shift_id ?? null });
    return !response.error;
  }
  if (record.kind === "sale_cancel") {
    const response = await call("cancel_sale_atomic", { p_sale_id: record.payload.sale_id ?? null });
    return !response.error;
  }
  if (record.kind === "pay_pos_debt") {
    const response = await call("pay_pos_debt", {
      p_debt_id: record.payload.debt_id ?? null,
      p_amount: record.payload.amount ?? null,
    });
    return !response.error;
  }
  if (record.kind === "customer_payment") {
    const response = await call("record_customer_payment", {
      p_customer_id: record.payload.customer_id ?? null,
      p_amount: record.payload.amount ?? null,
      p_payment_method: record.payload.payment_method ?? "cash",
      p_note: record.payload.note ?? null,
    });
    return !response.error;
  }
  return false;
}

/** Keeps a cashier action on this device when the database cannot take it now. */
export async function enqueueOutbox(kind: OutboxKind, payload: Record<string, unknown>, id = `${kind}:${Date.now()}`): Promise<void> {
  await put({ id, kind, payload, status: "pending", created_at: new Date().toISOString(), source: "rpc" });
}

async function attempt(kind: OutboxKind, payload: Record<string, unknown>, name: string, args: Record<string, unknown>): Promise<void> {
  if (isBrowserOffline()) {
    await enqueueOutbox(kind, payload);
    return;
  }
  try {
    const response = await call(name, args);
    if (!response.error) {
      return;
    }
    if (queueable(response)) {
      await enqueueOutbox(kind, payload);
    }
  } catch (error) {
    console.warn(`${name} failed`, error);
    await enqueueOutbox(kind, payload);
  }
}

export function logCashDrawerOpen(shiftId: string | null): Promise<void> {
  return attempt("cash_drawer_open", { shift_id: shiftId }, "log_cash_drawer_open", { p_shift_id: shiftId });
}

export function cancelSaleAtomic(saleId: string): Promise<void> {
  return attempt("sale_cancel", { sale_id: saleId }, "cancel_sale_atomic", { p_sale_id: saleId });
}

/** Sends drawer and cancel actions that waited in sync_outbox. */
export async function flushOutbox(): Promise<void> {
  if (isBrowserOffline()) {
    return;
  }
  for (const record of await pending()) {
    try {
      if (await sendRecord(record)) {
        await put({ ...record, status: "synced" });
      }
    } catch (error) {
      console.warn("flushing the local outbox failed", error);
      return;
    }
  }
}
