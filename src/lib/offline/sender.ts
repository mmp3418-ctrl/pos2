import { fixed } from "@/lib/offline/amounts";
import { adaptColumns } from "@/lib/offline/columns";
import { remapItem } from "@/lib/offline/ids";
import { localInvoiceNumber, type OperationPayloads, type SyncItem } from "@/lib/offline/operations";
import type { Outcome } from "@/lib/offline/queue";
import { asFields, compactShiftArgs, confirmsWrite, installedShiftArgs, isBrokenFunction, isDuplicateAnswer, rpcBody, rpcRejection, saleAnswer, saleExplicitArgs, salePayload, saleStatus, saleTotals, shiftAnswer, shiftPayload } from "@/lib/offline/rpc-contracts";
import { deadline, describeConstraintError, describeRemoteError, isTransient, isUnavailableRpc, mayHaveApplied, observe, type RemoteResponse } from "@/lib/offline/remote";
import type { MirrorMeta } from "@/lib/offline/store";
import type { MirroredTable } from "@/lib/offline/tables";
import { createSyncClient } from "@/lib/supabase/client";
import { normalizeBarcodeInput } from "@/lib/utils";

type Fields = Record<string, unknown>;
type Sent = { outcome: Outcome; ids?: Record<string, string> };

const NETWORK = "تعذر الوصول إلى الخادم. ستتم إعادة المحاولة تلقائيًا.";
const UNCERTAIN = "انقطع الاتصال أثناء الإرسال وقد تكون العملية سُجّلت. راجع السجل قبل إعادة المحاولة.";
const FAILED = "رفضت قاعدة البيانات هذه العملية.";
const SESSION_EXPIRED = "انتهت الجلسة. سجّل الدخول مجددًا لإكمال المزامنة.";
const UNCONFIRMED = "لم يؤكد الخادم استلام العملية. ستتم إعادة المحاولة تلقائيًا.";
const RELOADING = "تعذر إرسال العملية بعد تجربة دوال المزامنة والكتابة المباشرة. أعد المحاولة.";

const keyOf = (item: SyncItem) => item.idempotency_key || item.id;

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
  if (code === "28000" || code === "PGRST301" || code === "PGRST303" || response.status === 401) {
    return new Stop({ status: "retry", error: SESSION_EXPIRED, final: true });
  }
  console.warn("sync rejected", code, response.error?.message);
  return new Stop({ status: code === "23505" ? "conflict" : "failed", error: describeConstraintError(response.error, describeRemoteError(response.error, FAILED)) });
}

/** Accepts a shift only when it belongs to this cashier, and records a missing owner. */
async function ownedShift(id: string, p: OperationPayloads["shift_open"]): Promise<string | null> {
  const shift = (await findRow("shifts", id).catch(() => null)) ?? (await findShiftByKey(p.id));
  if (!shift) {
    return claimShiftOwner(id, p.user_id);
  }
  const owner = shiftOwner(shift);
  if (owner && owner !== p.user_id) {
    return null;
  }
  if (!owner && shift.client_sync_id !== p.id && shift.id !== p.id) {
    return null;
  }
  return claimShiftOwner(String(shift.id), p.user_id);
}

async function claimShiftOwner(id: string, owner: string): Promise<string> {
  const shift = await findRow("shifts", id);
  if (!shift) {
    try {
      await update("shifts", id, { opened_by: owner, cashier_id: owner });
    } catch (error) {
      console.warn("shift owner could not be written yet", error instanceof Stop ? error.outcome : error);
    }
    return id;
  }
  const current = shiftOwner(shift);
  if (current && current !== owner) {
    throw new Stop({ status: "failed", error: "توجد وردية مفتوحة لمستخدم آخر." });
  }
  if (!current) {
    await update("shifts", id, { opened_by: owner, cashier_id: owner });
  }
  return id;
}

/** Opens a shift through the unambiguous RPC, then the explicit overload, then a direct row write. */
async function syncOpenedShift(p: OperationPayloads["shift_open"], full: boolean): Promise<string> {
  const preferred = await rpc("upsert_shift_sync", shiftPayload({
    id: p.id, clientSyncId: p.id, owner: p.user_id, status: "open", openingCash: p.opening_cash, openedAt: p.opened_at,
  }));
  if (!preferred.error) {
    if (full) {
      confirmed(preferred.data);
    } else {
      accepted(preferred.data);
    }
    const opened = await ownedShift(shiftAnswer(preferred.data) ?? p.id, p);
    if (opened) {
      return opened;
    }
  }
  if (isTransient(preferred)) {
    return fallbackOpenedShift(p, preferred);
  }
  if (!canTryNext(preferred)) {
    console.error("upsert_shift_sync rejected", preferred.error?.code, preferred.error?.message);
    throw failure(preferred);
  }

  const explicit = await rpc("upsert_shift_sync", compactShiftArgs({
    clientSyncId: p.id, owner: p.user_id, status: "open", openingCash: p.opening_cash,
  }));
  if (!explicit.error) {
    accepted(explicit.data);
    const opened = await ownedShift(shiftAnswer(explicit.data) ?? p.id, p);
    if (opened) {
      return opened;
    }
  } else if (isTransient(explicit)) {
    return fallbackOpenedShift(p, explicit);
  } else if (!canTryNext(explicit)) {
    console.error("upsert_shift_sync explicit overload rejected", explicit.error?.code, explicit.error?.message);
    throw failure(explicit);
  }

  const installed = await rpc("upsert_shift_sync", installedShiftArgs({
    clientSyncId: p.id, shiftId: p.id, status: "open", openingCash: p.opening_cash,
  }));
  if (!installed.error) {
    accepted(installed.data);
    const opened = await ownedShift(shiftAnswer(installed.data) ?? p.id, p);
    if (opened) {
      return opened;
    }
  } else if (isTransient(installed)) {
    return fallbackOpenedShift(p, installed);
  } else if (!canTryNext(installed)) {
    console.error("upsert_shift_sync installed signature rejected", installed.error?.code, installed.error?.message);
    throw failure(installed);
  }

  return openShiftLegacy(p);
}

/** When the RPC is unreachable, write the shift row directly and keep the same client key. */
async function fallbackOpenedShift(p: OperationPayloads["shift_open"], previous: RemoteResponse): Promise<string> {
  try {
    return await openShiftLegacy(p);
  } catch (error) {
    if (error instanceof Stop) {
      throw error;
    }
    console.error("opening a shift after a network failure failed", previous.error?.code, previous.error?.message, error);
    throw failure(previous);
  }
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

/** Some functions report failure inside a successful response. */
function accepted(data: unknown): unknown {
  if (isDuplicateAnswer(data)) {
    return data;
  }
  const rejection = rpcRejection(data, FAILED);
  if (rejection) {
    throw new Stop({ status: "failed", error: rejection });
  }
  return data;
}

/** For functions that always answer with an object. An empty answer confirms nothing. */
function confirmed(data: unknown): unknown {
  accepted(data);
  if (!confirmsWrite(data) && !(typeof data === "string" && data)) {
    throw new Stop({ status: "retry", error: UNCONFIRMED });
  }
  return data;
}

const canTryNext = (response: RemoteResponse) => isUnavailableRpc(response) || isBrokenFunction(response.error);

/** Tries each signature in turn until the database knows one. */
async function firstKnown(candidates: Array<[string, Fields, boolean]>): Promise<unknown> {
  let last: RemoteResponse | null = null;
  for (const [name, args, keyed] of candidates) {
    last = await rpc(name, args);
    if (!last.error) {
      return accepted(last.data);
    }
    if (!canTryNext(last)) {
      throw failure(last, keyed);
    }
  }
  if (last && (isUnavailableRpc(last) || isBrokenFunction(last.error))) {
    throw new Stop({ status: "retry", error: `${RELOADING} (${candidates.map(([name]) => name).join("، ")})` });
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
  let empty = Object.keys(fields).length === 0;
  if (empty) {
    return;
  }
  const response = await adaptive(table, fields, (body) => {
    // Every changed field is one this database does not store.
    empty = Object.keys(body).length === 0;
    return empty ? Promise.resolve({ data: [], error: null, status: 200 }) : db().from(table).update(body).eq("id", id).select("id").abortSignal(deadline());
  });
  if (empty) {
    return;
  }
  if (response.error) {
    throw failure(response);
  }
  if (!Array.isArray(response.data) || response.data.length === 0) {
    throw new Stop({ status: "failed", error: "السجل غير موجود في قاعدة البيانات أو لا تملك صلاحية تعديله." });
  }
}

const CODES = { barcode: "هذا الباركود مستخدم لصنف آخر.", sku: "رمز الصنف (SKU) مستخدم لصنف آخر." } as const;

/** Product fields with normalized codes. Fails when another product holds one of them. */
async function productFields(id: string, fields: Fields): Promise<Fields> {
  const next = { ...fields };
  for (const key of ["barcode", "sku"] as const) {
    if (fields[key] === undefined) {
      continue;
    }
    const code = normalizeBarcodeInput(typeof fields[key] === "string" ? (fields[key] as string) : "");
    next[key] = code || null;
    if (!code) {
      continue;
    }
    // Case-insensitive, for codes stored before they were normalized.
    const lookup = db().from("products").select("id");
    // PostgREST reads * as a wildcard in patterns.
    const matching = code.includes("*") ? lookup.eq(key, code) : lookup.ilike(key, code.replace(/[\\%_]/g, "\\$&"));
    const response = await send<unknown[]>(matching.neq("id", id).limit(1).abortSignal(deadline()));
    if (key === "sku" && response.error?.code === "42703") {
      continue;
    }
    if (response.error) {
      throw failure(response);
    }
    if (response.data && response.data.length > 0) {
      throw new Stop({ status: "conflict", error: CODES[key] });
    }
  }
  return next;
}

async function findRow(table: MirroredTable, id: string): Promise<Fields | null> {
  return must<Fields>(db().from(table).select("*").eq("id", id).abortSignal(deadline()).maybeSingle());
}

const shiftOwner = (shift: Fields) => shift.cashier_id ?? shift.user_id ?? shift.opened_by ?? null;

async function findShiftByKey(key: string): Promise<Fields | null> {
  const response = await send<Fields[]>(db().from("shifts").select("*").eq("client_sync_id", key).limit(1).abortSignal(deadline()));
  if (response.error?.code === "42703") {
    return null;
  }
  if (response.error) {
    throw failure(response);
  }
  return response.data?.[0] ?? null;
}

/**
 * Opens a shift where the app's own upsert_shift_sync is absent. The compact
 * schema's function rewrites a shift it already knows and hands back any open
 * shift, so it is called only for a new shift and its answer is checked.
 */
async function openShiftLegacy(p: OperationPayloads["shift_open"]): Promise<string> {
  const known = (await findRow("shifts", p.id)) ?? (await findShiftByKey(p.id));
  if (known) {
    return claimShiftOwner(String(known.id), p.user_id);
  }
  const open = (await must<Fields[]>(db().from("shifts").select("*").eq("status", "open").limit(200).abortSignal(deadline()))) ?? [];
  const mine = open.find((s) => shiftOwner(s) === p.user_id);
  if (mine) {
    return String(mine.id);
  }
  if (open.length === 0) {
    const candidates = [
      compactShiftArgs({ clientSyncId: p.id, owner: p.user_id, status: "open", openingCash: p.opening_cash }),
      installedShiftArgs({ clientSyncId: p.id, shiftId: p.id, status: "open", openingCash: p.opening_cash }),
    ];
    for (const args of candidates) {
      const answer = await rpc("upsert_shift_sync", args);
      if (answer.error && !canTryNext(answer)) {
        throw failure(answer);
      }
      if (!answer.error) {
        accepted(answer.data);
        const id = shiftAnswer(answer.data);
        const shift = (id ? await findRow("shifts", id) : null) ?? (await findShiftByKey(p.id));
        if (shift && shiftOwner(shift) === p.user_id) {
          return String(shift.id);
        }
        if (shift && shiftOwner(shift) === null && shift.client_sync_id === p.id) {
          await update("shifts", String(shift.id), { opened_by: p.user_id });
          return String(shift.id);
        }
        break;
      }
    }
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
  const compact = "opened_by" in shift && !("cashier_id" in shift);
  // Given an unknown key, the compact schema's function would insert another shift.
  if (compact && typeof shift.client_sync_id === "string" && shift.client_sync_id && typeof shift.opened_by === "string") {
    const answer = await rpc("upsert_shift_sync", compactShiftArgs({
      clientSyncId: shift.client_sync_id, owner: shift.opened_by, status: "closed",
      openingCash: shift.opening_cash, closingCash: p.closing_cash, notes: p.notes || shift.notes,
    }));
    if (answer.error && !canTryNext(answer)) {
      throw failure(answer);
    }
    if (!answer.error) {
      accepted(answer.data);
      if ((await findRow("shifts", p.id))?.status === "closed") {
        return;
      }
    }
  }
  for (const args of [{ p_shift_id: p.id, p_closing_cash: p.closing_cash, p_notes: p.notes }, { p_shift_id: p.id, p_actual_cash: p.closing_cash }]) {
    const response = await rpc("close_shift", args);
    if (!response.error) {
      accepted(response.data);
      return;
    }
    if (!isUnavailableRpc(response)) {
      throw failure(response);
    }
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
    paid_amount: sale.paid_amount ?? sale.total,
    remaining_amount: sale.remaining_amount ?? 0,
    status: saleStatus(sale.status),
    payment_method: sale.payment_method,
  };
}

/** The id of a sale already recorded under this key. */
async function recordedSale(key: string): Promise<string | null> {
  for (const column of ["idempotency_key", "client_sync_id"]) {
    const response = await send<Fields[]>(db().from("sales").select("id").eq(column, key).limit(1).abortSignal(deadline()));
    if (response.error && !["42703", "22P02", "42501"].includes(response.error.code ?? "")) {
      throw failure(response);
    }
    const id = response.data?.[0]?.id;
    if (typeof id === "string") {
      return id;
    }
  }
  return null;
}

/** Whether create_sale_atomic is installed. A read-only call never records a sale. */
export async function hasAtomicSale(): Promise<boolean | null> {
  const response = await send(db().rpc("create_sale_atomic", { p_payload: {} }, { get: true }).abortSignal(deadline()));
  if (isTransient(response)) {
    return null;
  }
  return !isUnavailableRpc(response) && !isBrokenFunction(response.error) && response.error?.code !== "42501";
}

function stockRejected(error: unknown): boolean {
  return error instanceof Stop && error.outcome.status !== "synced" && /المخزون غير كاف/.test(error.outcome.error);
}

/** Writes the sale row and its lines when every sale function is missing or broken. */
async function writeSaleDirect(key: string, p: OperationPayloads["sale_complete"], actorId: string | null): Promise<Fields> {
  const earlier = await recordedSale(key);
  if (earlier) {
    return saleRow(earlier);
  }
  const totals = saleTotals(p);
  const saleId = p.id;
  const sale = await adaptive(
    "sales",
    {
      id: saleId,
      idempotency_key: key,
      client_sync_id: key,
      invoice_number: localInvoiceNumber(saleId),
      shift_id: p.shift_id,
      customer_id: p.customer_id,
      cashier_id: actorId,
      created_by: actorId,
      subtotal: totals.subtotal,
      discount: totals.discount,
      total: totals.total,
      paid_amount: totals.total,
      remaining_amount: "0.000",
      payment_method: p.payment_method,
      status: "paid",
      store_snapshot: p.store_snapshot,
      created_at: p.created_at,
    },
    (body) => db().from("sales").upsert(body, { onConflict: "id", ignoreDuplicates: true }).abortSignal(deadline()),
  );
  if (sale.error && !(sale.error.code === "23505" && (await recordedSale(key)))) {
    const byKey = await adaptive(
      "sales",
      { id: saleId, idempotency_key: key, shift_id: p.shift_id, customer_id: p.customer_id, subtotal: totals.subtotal, discount: totals.discount, total: totals.total, payment_method: p.payment_method, status: "paid", created_at: p.created_at },
      (body) => db().from("sales").upsert(body, { onConflict: "idempotency_key", ignoreDuplicates: true }).abortSignal(deadline()),
    );
    if (byKey.error && !(await recordedSale(key))) {
      throw failure(byKey.error ? byKey : sale);
    }
  }
  const stored = (await recordedSale(key)) ?? saleId;
  for (const line of totals.items) {
    const known = await send<Fields[]>(db().from("sale_items").select("id").eq("sale_id", stored).eq("product_id", line.product_id).limit(1).abortSignal(deadline()));
    if (known.data?.[0]?.id) {
      continue;
    }
    const itemId = crypto.randomUUID();
    const inserted = await adaptive(
      "sale_items",
      { id: itemId, sale_id: stored, product_id: line.product_id, qty: line.qty, unit_price: line.unit_price, line_total: line.line_total, total: line.total },
      (body) => db().from("sale_items").insert(body).abortSignal(deadline()),
    );
    if (inserted.error && inserted.error.code !== "23505") {
      throw failure(inserted);
    }
  }
  for (const line of totals.items) {
    const product = await findRow("products", line.product_id);
    if (!product) {
      continue;
    }
    const next = fixed(product.stock_qty) - fixed(line.qty);
    try {
      await update("products", line.product_id, { stock_qty: next });
    } catch (error) {
      console.warn("sale stock could not be updated", line.product_id, error instanceof Stop && error.outcome.status !== "synced" ? error.outcome.error : error);
    }
  }
  return saleRow(stored);
}

async function recordSale(key: string, p: OperationPayloads["sale_complete"], actorId: string | null, _full: boolean): Promise<unknown> {
  const base = { p_shift_id: p.shift_id, p_discount: p.discount, p_payment_method: p.payment_method, p_items: p.items, p_customer_id: p.customer_id };
  const signatures: Fields[] = [{ p_payload: salePayload(key, p, actorId) }, saleExplicitArgs(key, p)];
  for (const args of signatures) {
    const atomic = await rpc("create_sale_atomic", args);
    if (!atomic.error) {
      try {
        return confirmed(atomic.data);
      } catch (error) {
        if (!stockRejected(error)) {
          throw error;
        }
      }
    } else if (atomic.error.code === "23505") {
      const earlier = await recordedSale(key);
      if (earlier) {
        return { sale_id: earlier, duplicate: true };
      }
    } else if (!canTryNext(atomic) && !/stock|insufficient|المخزون/i.test(atomic.error.message ?? "")) {
      throw failure(atomic);
    }
  }
  const fallbacks: Array<[string, Fields]> = [
    ["complete_sale_instant", { ...base, p_idempotency_key: key, p_paid_amount: p.paid_amount, p_store_snapshot: p.store_snapshot, p_occurred_at: p.created_at }],
    ["complete_sale_instant_keyed", { ...base, p_idempotency_key: key }],
    ["complete_sale_instant", base],
    ["complete_sale", { ...base, p_paid_amount: p.paid_amount }],
    ["sync_pos_outbox_item", { p_payload: { kind: "sale_complete", idempotency_key: key, ...salePayload(key, p, actorId) } }],
    ["sync_pos_outbox_item", { p_item: { kind: "sale_complete", idempotency_key: key, payload: salePayload(key, p, actorId) } }],
    ["sync_pos_outbox_item", { p_id: key, p_kind: "sale_complete", p_payload: salePayload(key, p, actorId) }],
  ];
  for (const [name, args] of fallbacks) {
    const response = await rpc(name, args);
    if (!response.error) {
      try {
        return accepted(response.data);
      } catch (error) {
        if (!stockRejected(error)) {
          throw error;
        }
      }
      continue;
    }
    if (!canTryNext(response) && !/stock|insufficient|المخزون/i.test(response.error.message ?? "")) {
      throw failure(response);
    }
  }
  return writeSaleDirect(key, p, actorId);
}

async function completeSale(key: string, p: OperationPayloads["sale_complete"], actorId: string | null, repeated: boolean, full: boolean): Promise<Fields> {
  const earlier = repeated ? await recordedSale(key) : null;
  if (earlier) {
    return saleRow(earlier);
  }
  const data = await recordSale(key, p, actorId, full);
  const answer = saleAnswer(data);
  const { fields } = answer;
  const id = answer.id ?? (await recordedSale(key).catch(() => {
    console.warn("recorded sale could not be looked up");
    return null;
  }));
  if (!id) {
    if (full) {
      throw new Stop({ status: "retry", error: UNCONFIRMED });
    }
    if (isDuplicateAnswer(data)) {
      return { ...fields, sale_id: p.id, status: saleStatus(fields.status) };
    }
    throw new Stop({ status: "conflict", error: UNCERTAIN, uncertain: true });
  }
  if (fields.invoice_number != null && fields.total != null && fields.paid_amount != null && saleStatus(fields.status) === fields.status) {
    return { ...fields, sale_id: id, invoice_number: String(fields.invoice_number) };
  }
  try {
    return await saleRow(id);
  } catch (error) {
    // The sale is recorded; only its details are missing.
    console.warn("sale details unavailable after sync", error instanceof Stop ? error.outcome.status : error);
    return { ...fields, sale_id: id, status: saleStatus(fields.status) };
  }
}

async function persistLiveReturn(item: SyncItem, p: OperationPayloads["sale_refund"]): Promise<Fields> {
  const saleItems =
    ((await send<Fields[]>(db().from("sale_items").select("id, product_id, qty, unit_price, total").eq("sale_id", p.sale_id).limit(500).abortSignal(deadline()))).data ??
      (await send<Fields[]>(db().from("sale_items").select("id, product_id, qty, unit_price, line_total").eq("sale_id", p.sale_id).limit(500).abortSignal(deadline()))).data ??
      []) as Fields[];
  const sale = await saleRow(p.sale_id).catch(() => null);
  const refundTotal = p.items.reduce((sum, line) => {
    const match = saleItems.find((row) => row.id === line.sale_item_id) ?? saleItems.find((row) => row.product_id === line.product_id);
    const qty = Number(line.qty ?? 0);
    const price = Number(match?.unit_price ?? 0);
    return sum + (Number.isFinite(qty) && Number.isFinite(price) ? qty * price : 0);
  }, 0);
  const returnsWrite = await send(
    db()
      .from("returns")
      .upsert(
        {
          id: item.id,
          sale_id: p.sale_id,
          total: refundTotal > 0 ? refundTotal : sale?.total ?? 0,
          items: p.items,
          created_at: item.created_at,
        },
        { onConflict: "id" },
      )
      .abortSignal(deadline()),
  );
  if (returnsWrite.error && !isUnavailableTable(returnsWrite)) {
    console.warn("returns write skipped", returnsWrite.error.code);
  }

  if (p.restore_stock !== false) {
    for (const line of p.items) {
      const match = saleItems.find((row) => row.id === line.sale_item_id) ?? saleItems.find((row) => row.product_id === line.product_id);
      const productId = line.product_id ?? (typeof match?.product_id === "string" ? match.product_id : null);
      if (!productId) {
        continue;
      }
      const adjust = await rpc("adjust_stock", {
        p_product_id: productId,
        p_qty_delta: line.qty,
        p_movement_type: "sale_return",
        p_notes: p.notes,
      });
      if (adjust.error && !canTryNext(adjust)) {
        console.warn("stock restore after return failed", adjust.error.code);
      }
    }
  }

  const soldQty = saleItems.reduce((sum, row) => sum + Number(row.qty ?? 0), 0);
  const returnedQty = p.items.reduce((sum, line) => sum + Number(line.qty ?? 0), 0);
  await send(
    db()
      .from("sales")
      .update({ status: soldQty > 0 && returnedQty >= soldQty ? "refunded" : "partial_refund" })
      .eq("id", p.sale_id)
      .abortSignal(deadline()),
  );
  return { refund_id: item.id, id: item.id };
}

function isUnavailableTable(response: RemoteResponse): boolean {
  const code = response.error?.code ?? "";
  return code === "PGRST205" || code === "42P01" || code === "PGRST204";
}

async function payOpenDebts(customerId: string, amount: number): Promise<{ applied: number; leftover: number }> {
  if (!(amount > 0)) {
    return { applied: 0, leftover: amount };
  }
  const listed = await send<Fields[]>(
    db().from("debts").select("id, remaining_amount, paid_amount, status, created_at").eq("customer_id", customerId).order("created_at").limit(200).abortSignal(deadline()),
  );
  if (listed.error) {
    return { applied: 0, leftover: amount };
  }
  let leftover = amount;
  let applied = 0;
  for (const debt of listed.data ?? []) {
    const remaining = Math.max(0, Number(debt.remaining_amount ?? 0) || Math.max(0, Number(debt.total ?? 0) - Number(debt.paid_amount ?? 0)));
    if (remaining <= 0 || debt.status === "paid") {
      continue;
    }
    const slice = Math.min(leftover, remaining);
    const paid = await rpc("pay_pos_debt", { p_debt_id: debt.id, p_amount: slice });
    if (paid.error) {
      if (canTryNext(paid) && applied === 0) {
        return { applied: 0, leftover: amount };
      }
      throw failure(paid, false);
    }
    applied += slice;
    leftover -= slice;
    if (leftover <= 0) {
      break;
    }
  }
  return { applied, leftover };
}

async function persistCustomerPayment(item: SyncItem, p: OperationPayloads["customer_payment"]): Promise<void> {
  const paymentWrite = await send(
    db()
      .from("payments")
      .upsert(
        {
          id: item.id,
          customer_id: p.customer_id,
          amount: p.amount,
          payment_method: p.payment_method,
          notes: p.note,
          created_at: item.created_at,
        },
        { onConflict: "id" },
      )
      .abortSignal(deadline()),
  );
  if (paymentWrite.error && !isUnavailableTable(paymentWrite)) {
    throw failure(paymentWrite, false);
  }
  const customer = await send<Fields>(db().from("customers").select("id, balance").eq("id", p.customer_id).abortSignal(deadline()).maybeSingle());
  if (!customer.error && customer.data) {
    const next = Math.max(0, Number(customer.data.balance ?? 0) - Number(p.amount));
    await send(db().from("customers").update({ balance: next }).eq("id", p.customer_id).abortSignal(deadline()));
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
    return rpcBody(confirmed(response.data));
  }
  if (!isUnavailableRpc(response)) {
    throw failure(response);
  }
  return rpcBody(await firstKnown(await legacy()));
}

const synced = (result: Fields | null = null, ids?: Record<string, string>): Sent => ({ outcome: { status: "synced", result }, ids });
const mapping = (local: string, remote: unknown) => (typeof remote === "string" && remote && remote !== local ? { [local]: remote } : undefined);

const OWN_FUNCTION = new Set<SyncItem["kind"]>(["shift_open", "shift_close", "sale_complete"]);

const CREATES: Partial<Record<SyncItem["kind"], MirroredTable>> = {
  product_create: "products",
  category_create: "categories",
  customer_create: "customers",
  supplier_create: "suppliers",
  expense_create: "expenses",
};

async function dispatchFull(item: SyncItem): Promise<Sent | null> {
  const key = keyOf(item);
  const payload = { ...item.payload, idempotency_key: key, client_sync_id: item.client_sync_id || key };
  const response = await rpc("sync_operation", { p_key: key, p_kind: item.kind, p_payload: payload });
  if (response.error) {
    if (isUnavailableRpc(response) || isBrokenFunction(response.error)) {
      const outbox = await rpc("sync_pos_outbox_item", { p_id: key, p_kind: item.kind, p_payload: payload });
      if (!outbox.error) {
        const result = asFields(rpcBody(accepted(outbox.data)));
        return synced(result, mapping(item.id, result.refund_id ?? result.payment_id ?? result.purchase_id ?? result.id));
      }
      if (!canTryNext(outbox)) {
        throw failure(outbox);
      }
      return null;
    }
    const table = CREATES[item.kind];
    const id = (item.payload as Fields).id;
    if (response.error.code === "23505" && table && typeof id === "string" && (await exists(table, id))) {
      return synced({ id, duplicate: true });
    }
    throw failure(response);
  }
  const result = asFields(rpcBody(confirmed(response.data)));
  return synced(result, mapping(item.id, result.refund_id ?? result.payment_id ?? result.purchase_id ?? result.id));
}

async function dispatch(item: SyncItem, full: boolean): Promise<Sent> {
  if (full && !OWN_FUNCTION.has(item.kind)) {
    const sent = await dispatchFull(item);
    if (sent) {
      return sent;
    }
  }
  switch (item.kind) {
    case "product_create": {
      const p = item.payload;
      await insertOnce("products", p.id, { ...(await productFields(p.id, p.fields)), stock_qty: p.opening_stock });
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
      await update("products", item.payload.id, await productFields(item.payload.id, item.payload.fields));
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
      const result = await keyedOperation(keyOf(item), item.kind, p, async () => [
        ["adjust_stock", { p_product_id: p.product_id, p_qty_delta: p.qty, p_movement_type: p.type, p_notes: p.notes }, false],
        ["adjust_stock", { p_product_id: p.product_id, p_qty_change: p.qty, p_type: p.type === "sale_return" ? "return" : p.type, p_note: p.notes }, false],
      ]);
      return synced(result);
    }
    case "shift_open": {
      const id = await syncOpenedShift(item.payload, full);
      return synced({ shift_id: id }, mapping(item.payload.id, id));
    }
    case "shift_close": {
      const p = item.payload;
      const response = await rpc("upsert_shift_sync", shiftPayload({
        id: p.id, clientSyncId: p.client_sync_id, owner: p.user_id, status: "closed",
        openingCash: p.opening_cash, closingCash: p.closing_cash, notes: p.notes, closedAt: p.closed_at,
      }));
      if (response.error) {
        if (!canTryNext(response)) {
          throw failure(response);
        }
        await closeShiftLegacy(p, item.effects[0]?.set ?? {});
        return synced({});
      }
      return synced(rpcBody(full ? confirmed(response.data) : accepted(response.data)));
    }
    case "sale_complete": {
      const result = await completeSale(keyOf(item), item.payload, item.actor_id, item.attempts > 1, full);
      return synced(result, mapping(item.payload.id, result.sale_id));
    }
    case "sale_refund": {
      const p = item.payload;
      try {
        const result = await keyedOperation(keyOf(item), item.kind, p, async () => {
          const items = await refundLines(p);
          return [
            ["refund_sale", { p_sale_id: p.sale_id, p_items: items, p_notes: p.notes, p_restore_stock: p.restore_stock !== false }, false],
            ["refund_sale", { p_sale_id: p.sale_id, p_items: items, p_notes: p.notes }, false],
            ["refund_sale", { p_sale_id: p.sale_id, p_items: items, p_reason: p.notes }, false],
          ];
        });
        return synced(result, mapping(item.id, result.refund_id));
      } catch (error) {
        if (!(error instanceof Stop) || error.outcome.status !== "retry") {
          throw error;
        }
        if (!String(error.outcome.error ?? "").includes(RELOADING)) {
          throw error;
        }
        const result = await persistLiveReturn(item, p);
        return synced(result, mapping(item.id, result.refund_id ?? result.id));
      }
    }
    case "customer_create":
      await insertOnce("customers", item.payload.id, { is_active: true, ...item.payload.fields, balance: 0 });
      return synced();
    case "customer_update":
      await update("customers", item.payload.id, item.payload.fields);
      return synced();
    case "customer_payment": {
      const p = item.payload;
      const paid = await payOpenDebts(p.customer_id, Number(p.amount));
      if (paid.applied > 0 && paid.leftover <= 0) {
        return synced({ payment_id: item.id, applied: paid.applied });
      }
      const payload = paid.applied > 0 ? { ...p, amount: String(paid.leftover) } : p;
      try {
        const result = await keyedOperation(keyOf(item), item.kind, payload, async () => [
          ["record_customer_payment", { p_customer_id: payload.customer_id, p_amount: payload.amount, p_payment_method: payload.payment_method, p_note: payload.note }, false],
        ]);
        return synced(result, mapping(item.id, result.payment_id));
      } catch (error) {
        if (!(error instanceof Stop) || error.outcome.status !== "retry" || !String(error.outcome.error ?? "").includes(RELOADING)) {
          throw error;
        }
        await persistCustomerPayment(item, payload);
        return synced({ payment_id: item.id });
      }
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
      const result = rpcBody(await firstKnown([
        ["record_supplier_payment", { p_supplier_id: p.supplier_id, p_amount: p.amount, p_payment_method: p.payment_method, p_note: p.note }, false],
      ]));
      return synced(result, mapping(item.id, result.payment_id));
    }
    case "purchase_complete": {
      const p = item.payload;
      const result = rpcBody(await firstKnown([
        ["complete_purchase", { p_supplier_id: p.supplier_id, p_paid_amount: p.paid_amount, p_payment_method: p.payment_method, p_items: p.items }, false],
      ]));
      return synced(result, mapping(item.id, result.purchase_id));
    }
  }
}

/** Operations that may reach a function without deduplication. */
export const UNKEYED_KINDS: ReadonlySet<SyncItem["kind"]> = new Set(["sale_complete", "sale_refund", "customer_payment", "stock_adjust"]);

/** Sends one queued operation to the database. */
export async function sendOperation(item: SyncItem, ids: MirrorMeta["ids"], full = false): Promise<Sent> {
  try {
    return await dispatch(remapItem(item, ids), full);
  } catch (error) {
    if (error instanceof Stop) {
      return { outcome: error.outcome };
    }
    const thrown = { data: null, error: { message: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }, status: -1 };
    if (isTransient(thrown)) {
      const keyed = full || !(UNKEYED_KINDS.has(item.kind) || item.kind === "purchase_complete" || item.kind === "supplier_payment");
      return { outcome: failure(thrown, keyed).outcome };
    }
    console.error("sync failed", item.kind, error);
    return { outcome: { status: "failed", error: FAILED } };
  }
}
