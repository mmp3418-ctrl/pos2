import { fixed } from "@/lib/offline/amounts";
import { adaptColumns } from "@/lib/offline/columns";
import { remapItem } from "@/lib/offline/mirror";
import type { OperationPayloads, SyncItem } from "@/lib/offline/operations";
import type { Outcome } from "@/lib/offline/queue";
import { deadline, describeRemoteError, isMissingFunction, isTransient, mayHaveApplied, observe, type RemoteResponse } from "@/lib/offline/remote";
import type { MirrorMeta } from "@/lib/offline/store";
import type { MirroredTable } from "@/lib/offline/tables";
import { createSyncClient } from "@/lib/supabase/client";

type Fields = Record<string, unknown>;
type Sent = { outcome: Outcome; ids?: Record<string, string> };

const NETWORK = "تعذر الوصول إلى الخادم. ستتم إعادة المحاولة تلقائيًا.";
const UNCERTAIN = "انقطع الاتصال أثناء الإرسال وقد تكون العملية سُجّلت. راجع السجل قبل إعادة المحاولة.";
const FAILED = "رفضت قاعدة البيانات هذه العملية.";

const asFields = (value: unknown): Fields => (value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {});

class Stop {
  readonly outcome: Outcome;
  constructor(outcome: Outcome) {
    this.outcome = outcome;
  }
}

function failure(response: RemoteResponse, keyed = true): Stop {
  if (isTransient(response)) {
    return !keyed && mayHaveApplied(response)
      ? new Stop({ status: "retry", error: UNCERTAIN, uncertain: true })
      : new Stop({ status: "retry", error: NETWORK });
  }
  const code = response.error?.code ?? "";
  if (code === "28000" || response.status === 401) {
    return new Stop({ status: "retry", error: "انتهت الجلسة. سجّل الدخول مجددًا لإكمال المزامنة." });
  }
  console.warn("sync rejected", code, response.error?.message);
  return new Stop({ status: code === "23505" ? "conflict" : "failed", error: describeRemoteError(response.error, FAILED) });
}

async function send<T = unknown>(request: PromiseLike<unknown>): Promise<RemoteResponse<T>> {
  return observe((await request) as RemoteResponse<T>);
}

async function must<T = unknown>(request: PromiseLike<unknown>, keyed = true): Promise<T | null> {
  const response = await send<T>(request);
  if (response.error) {
    throw failure(response, keyed);
  }
  return response.data;
}

const db = () => createSyncClient();
const rpc = (name: string, args: Fields) => send(db().rpc(name, args).abortSignal(deadline()));

/** Tries each signature in turn until the database knows one. */
async function firstKnown(candidates: Array<[string, Fields, boolean]>): Promise<unknown> {
  let last: RemoteResponse | null = null;
  for (const [name, args, keyed] of candidates) {
    last = await rpc(name, args);
    if (!last.error) {
      return last.data;
    }
    if (!isMissingFunction(last)) {
      throw failure(last, keyed);
    }
  }
  throw failure(last ?? { data: null, error: null, status: 404 });
}

/** Writes a row, dropping or renaming columns this database does not have. */
async function adaptive(table: MirroredTable, row: Fields, write: (row: Fields) => PromiseLike<unknown>): Promise<RemoteResponse> {
  const current = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined));
  for (;;) {
    const response = await send(write(current));
    if (!response.error || !adaptColumns(table, current, response.error)) {
      return response;
    }
  }
}

async function exists(table: MirroredTable, id: string): Promise<boolean> {
  return (await must(db().from(table).select("id").eq("id", id).abortSignal(deadline()).maybeSingle())) !== null;
}

/** Inserts once. Falls back to the primary key where client_sync_id has no unique index. */
async function insertOnce(table: MirroredTable, id: string, fields: Fields): Promise<void> {
  if (await exists(table, id)) {
    return;
  }
  const upsert = (row: Fields, onConflict: string) =>
    adaptive(table, row, (body) => db().from(table).upsert(body, { onConflict, ignoreDuplicates: true }).abortSignal(deadline()));
  let response = await upsert({ ...fields, id, client_sync_id: id }, "client_sync_id");
  if (response.error?.code === "42P10" || (response.error?.code === "42703" && response.error.message?.includes("client_sync_id"))) {
    response = await upsert({ ...fields, id, client_sync_id: id }, "id");
  }
  if (response.error && !(response.error.code === "23505" && (await exists(table, id)))) {
    throw failure(response);
  }
}

async function update(table: MirroredTable, id: string, fields: Fields): Promise<void> {
  const response = await adaptive(table, fields, (body) => db().from(table).update(body).eq("id", id).select("id").abortSignal(deadline()));
  if (response.error) {
    throw failure(response);
  }
  if (!Array.isArray(response.data) || response.data.length === 0) {
    throw new Stop({ status: "failed", error: "السجل غير موجود في قاعدة البيانات أو لا تملك صلاحية تعديله." });
  }
}

async function guardBarcode(id: string, barcode: unknown): Promise<void> {
  if (typeof barcode !== "string" || !barcode.trim()) {
    return;
  }
  const taken = await must<unknown[]>(db().from("products").select("id").eq("barcode", barcode.trim()).neq("id", id).limit(1).abortSignal(deadline()));
  if (taken && taken.length > 0) {
    throw new Stop({ status: "conflict", error: "هذا الباركود مستخدم لصنف آخر." });
  }
}

async function findRow(table: MirroredTable, id: string): Promise<Fields | null> {
  return must<Fields>(db().from(table).select("*").eq("id", id).abortSignal(deadline()).maybeSingle());
}

async function openShiftLegacy(p: OperationPayloads["shift_open"]): Promise<string> {
  if (await findRow("shifts", p.id)) {
    return p.id;
  }
  const open = (await must<Fields[]>(db().from("shifts").select("*").eq("status", "open").limit(200).abortSignal(deadline()))) ?? [];
  const mine = open.find((s) => (s.cashier_id ?? s.user_id ?? s.opened_by) === p.user_id);
  if (mine) {
    return String(mine.id);
  }
  const row: Fields = { id: p.id, client_sync_id: p.id, cashier_id: p.user_id, status: "open", opening_cash: p.opening_cash, opened_at: p.opened_at };
  let response = await adaptive("shifts", row, (body) => db().from("shifts").insert(body).abortSignal(deadline()));
  if (response.error?.code === "23502" && /opened_by/.test(response.error.message ?? "")) {
    response = await adaptive("shifts", { ...row, opened_by: p.user_id }, (body) => db().from("shifts").insert(body).abortSignal(deadline()));
  }
  if (response.error && !(await findRow("shifts", p.id))) {
    throw failure(response);
  }
  return p.id;
}

async function closeShiftLegacy(p: OperationPayloads["shift_close"], local: Fields): Promise<void> {
  const shift = await findRow("shifts", p.id);
  if (!shift) {
    throw new Stop({ status: "failed", error: "الوردية غير موجودة في قاعدة البيانات." });
  }
  if (shift.status === "closed") {
    return;
  }
  for (const args of [{ p_shift_id: p.id, p_closing_cash: p.closing_cash, p_notes: p.notes }, { p_shift_id: p.id, p_actual_cash: p.closing_cash }]) {
    const response = await rpc("close_shift", args);
    if (!response.error) {
      return;
    }
    if (!isMissingFunction(response)) {
      throw failure(response);
    }
  }
  // Only the compact schema, which has no closing function, is written directly.
  if (!("opened_by" in shift) || "cashier_id" in shift) {
    throw failure({ data: null, error: { code: "PGRST202" }, status: 404 });
  }
  const totals = Object.fromEntries(["expected_cash", "difference", "sales_total"].filter((key) => key in shift && local[key] != null).map((key) => [key, local[key]]));
  const response = await adaptive(
    "shifts",
    { ...totals, status: "closed", closing_cash: p.closing_cash, closed_at: p.closed_at, ...(p.notes ? { notes: p.notes } : {}) },
    (body) => db().from("shifts").update(body).eq("id", p.id).eq("status", "open").select("id").abortSignal(deadline()),
  );
  if (response.error) {
    throw failure(response);
  }
  if ((!Array.isArray(response.data) || response.data.length === 0) && (await findRow("shifts", p.id))?.status !== "closed") {
    throw new Stop({ status: "failed", error: "تعذر إغلاق الوردية في قاعدة البيانات." });
  }
}

async function saleRow(id: string): Promise<Fields> {
  const sale = (await findRow("sales", id)) ?? {};
  return {
    sale_id: id,
    invoice_number: String(sale.invoice_number ?? ""),
    subtotal: sale.subtotal,
    discount: sale.discount,
    total: sale.total,
    paid_amount: sale.paid_amount,
    remaining_amount: sale.remaining_amount ?? 0,
    status: sale.status === "completed" ? "paid" : (sale.status ?? "paid"),
    payment_method: sale.payment_method,
  };
}

async function completeSale(key: string, p: OperationPayloads["sale_complete"]): Promise<Fields> {
  const base = { p_shift_id: p.shift_id, p_discount: p.discount, p_payment_method: p.payment_method, p_items: p.items, p_customer_id: p.customer_id };
  const result = await firstKnown([
    ["complete_sale_instant", { ...base, p_idempotency_key: key, p_paid_amount: p.paid_amount, p_store_snapshot: p.store_snapshot, p_occurred_at: p.created_at }, true],
    ["complete_sale_instant_keyed", { ...base, p_idempotency_key: key }, true],
    ["complete_sale_instant", base, false],
    ["complete_sale", { ...base, p_paid_amount: p.paid_amount }, false],
  ]);
  const fields = asFields(result);
  const id = fields.sale_id ?? fields.id ?? (typeof result === "string" ? result : null);
  if (typeof id !== "string") {
    throw new Stop({ status: "conflict", error: UNCERTAIN, uncertain: true });
  }
  if (fields.invoice_number != null && fields.total != null && fields.status !== "completed") {
    return { ...fields, sale_id: id, invoice_number: String(fields.invoice_number) };
  }
  try {
    return await saleRow(id);
  } catch (error) {
    // The sale is recorded; only its details are missing.
    console.warn("sale details unavailable after sync", error instanceof Stop ? error.outcome.status : error);
    return { ...fields, sale_id: id };
  }
}

async function refundLines(p: OperationPayloads["sale_refund"]): Promise<Fields[]> {
  const lines = (await must<Fields[]>(db().from("sale_items").select("id, product_id").eq("sale_id", p.sale_id).limit(500).abortSignal(deadline()))) ?? [];
  return p.items.map((item) => {
    const match = lines.find((l) => l.id === item.sale_item_id) ?? lines.find((l) => l.product_id === item.product_id);
    return { sale_item_id: match?.id ?? item.sale_item_id, qty: item.qty };
  });
}

async function keyedOperation(key: string, kind: string, payload: Fields, legacy: () => Promise<Array<[string, Fields, boolean]>>): Promise<Fields> {
  const response = await rpc("sync_operation", { p_key: key, p_kind: kind, p_payload: payload });
  if (!response.error) {
    return asFields(response.data);
  }
  if (!isMissingFunction(response)) {
    throw failure(response);
  }
  return asFields(await firstKnown(await legacy()));
}

const synced = (result: Fields | null = null, ids?: Record<string, string>): Sent => ({ outcome: { status: "synced", result }, ids });
const mapping = (local: string, remote: unknown) => (typeof remote === "string" && remote && remote !== local ? { [local]: remote } : undefined);

const OWN_FUNCTION = new Set<SyncItem["kind"]>(["shift_open", "shift_close", "sale_complete"]);

async function dispatchFull(item: SyncItem): Promise<Sent> {
  const result = asFields(await must(db().rpc("sync_operation", { p_key: item.id, p_kind: item.kind, p_payload: item.payload }).abortSignal(deadline())));
  return synced(result, mapping(item.id, result.refund_id ?? result.payment_id ?? result.purchase_id ?? result.id));
}

async function dispatch(item: SyncItem, full: boolean): Promise<Sent> {
  if (full && !OWN_FUNCTION.has(item.kind)) {
    return dispatchFull(item);
  }
  switch (item.kind) {
    case "product_create": {
      const p = item.payload;
      await guardBarcode(p.id, p.fields.barcode);
      await insertOnce("products", p.id, { ...p.fields, stock_qty: p.opening_stock });
      if (fixed(p.opening_stock) > 0 && !(await exists("stock_movements", p.id))) {
        const response = await adaptive(
          "stock_movements",
          { id: p.id, product_id: p.id, movement_type: "adjustment", qty: p.opening_stock, qty_before: "0", qty_after: p.opening_stock, notes: "رصيد افتتاحي عند إنشاء الصنف", created_by: item.actor_id },
          (body) => db().from("stock_movements").upsert(body, { onConflict: "id", ignoreDuplicates: true }).abortSignal(deadline()),
        );
        if (response.error) {
          throw failure(response);
        }
      }
      return synced({ id: p.id });
    }
    case "product_update":
      await guardBarcode(item.payload.id, item.payload.fields.barcode);
      await update("products", item.payload.id, item.payload.fields);
      return synced();
    case "category_create": {
      const p = item.payload;
      if (!(await exists("categories", p.id))) {
        const response = await adaptive("categories", { id: p.id, name: p.name, is_active: true }, (body) =>
          db().from("categories").upsert(body, { onConflict: "id", ignoreDuplicates: true }).abortSignal(deadline()));
        if (response.error) {
          throw failure(response);
        }
      }
      return synced();
    }
    case "category_rename":
      await update("categories", item.payload.id, { name: item.payload.name });
      return synced();
    case "category_delete":
      await must(db().from("categories").delete().eq("id", item.payload.id).abortSignal(deadline()));
      return synced();
    case "stock_adjust": {
      const p = item.payload;
      const result = await keyedOperation(item.id, item.kind, p, async () => [
        ["adjust_stock", { p_product_id: p.product_id, p_qty_delta: p.qty, p_movement_type: p.type, p_notes: p.notes }, false],
        ["adjust_stock", { p_product_id: p.product_id, p_qty_change: p.qty, p_type: p.type === "sale_return" ? "return" : p.type, p_note: p.notes }, false],
      ]);
      return synced(result);
    }
    case "shift_open": {
      const p = item.payload;
      const response = await rpc("upsert_shift_sync", { p_client_sync_id: p.id, p_shift_id: p.id, p_status: "open", p_opening_cash: p.opening_cash, p_occurred_at: p.opened_at });
      if (response.error && !isMissingFunction(response)) {
        throw failure(response);
      }
      const id = response.error ? await openShiftLegacy(p) : asFields(response.data).shift_id;
      return synced({ shift_id: id }, mapping(p.id, id));
    }
    case "shift_close": {
      const p = item.payload;
      const response = await rpc("upsert_shift_sync", {
        p_client_sync_id: p.client_sync_id, p_shift_id: p.id, p_status: "closed", p_opening_cash: p.opening_cash,
        p_closing_cash: p.closing_cash, p_notes: p.notes, p_occurred_at: p.closed_at,
      });
      if (response.error) {
        if (!isMissingFunction(response)) {
          throw failure(response);
        }
        await closeShiftLegacy(p, item.effects[0]?.set ?? {});
      }
      return synced(asFields(response.data));
    }
    case "sale_complete": {
      const result = await completeSale(item.id, item.payload);
      return synced(result, mapping(item.payload.id, result.sale_id));
    }
    case "sale_refund": {
      const p = item.payload;
      const result = await keyedOperation(item.id, item.kind, p, async () => {
        const items = await refundLines(p);
        return [
          ["refund_sale", { p_sale_id: p.sale_id, p_items: items, p_notes: p.notes }, false],
          ["refund_sale", { p_sale_id: p.sale_id, p_items: items, p_reason: p.notes }, false],
        ];
      });
      return synced(result, mapping(item.id, result.refund_id));
    }
    case "customer_create":
      await insertOnce("customers", item.payload.id, { is_active: true, ...item.payload.fields, balance: 0 });
      return synced();
    case "customer_update":
      await update("customers", item.payload.id, item.payload.fields);
      return synced();
    case "customer_payment": {
      const p = item.payload;
      const result = await keyedOperation(item.id, item.kind, p, async () => [
        ["record_customer_payment", { p_customer_id: p.customer_id, p_amount: p.amount, p_payment_method: p.payment_method, p_note: p.note }, false],
      ]);
      return synced(result, mapping(item.id, result.payment_id));
    }
    case "expense_create": {
      const { id, ...fields } = item.payload;
      await insertOnce("expenses", id, { ...fields, created_by: item.actor_id });
      return synced();
    }
    case "supplier_create":
      await insertOnce("suppliers", item.payload.id, { is_active: true, ...item.payload.fields, balance: 0 });
      return synced();
    case "supplier_payment": {
      const p = item.payload;
      const result = asFields(await firstKnown([
        ["record_supplier_payment", { p_supplier_id: p.supplier_id, p_amount: p.amount, p_payment_method: p.payment_method, p_note: p.note }, false],
      ]));
      return synced(result, mapping(item.id, result.payment_id));
    }
    case "purchase_complete": {
      const p = item.payload;
      const result = asFields(await firstKnown([
        ["complete_purchase", { p_supplier_id: p.supplier_id, p_paid_amount: p.paid_amount, p_payment_method: p.payment_method, p_items: p.items }, false],
      ]));
      return synced(result, mapping(item.id, result.purchase_id));
    }
  }
}

/** Sends one queued operation to the database. */
export async function sendOperation(item: SyncItem, ids: MirrorMeta["ids"], full = false): Promise<Sent> {
  try {
    return await dispatch(remapItem(item, ids), full);
  } catch (error) {
    if (error instanceof Stop) {
      return { outcome: error.outcome };
    }
    console.error("sync failed", item.kind, error);
    return { outcome: { status: "failed", error: FAILED } };
  }
}
