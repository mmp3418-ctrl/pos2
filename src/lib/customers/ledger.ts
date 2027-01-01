import type { AppDb } from "@/lib/data/db";
import { getCurrencyScale, majorToMinor } from "@/lib/money";
import { paidOrTotal, remainingBalance } from "@/lib/sales/balance";
import { isMissingColumn } from "@/lib/sales/schema";
import { createClient } from "@/lib/supabase/client";

import type {
  CustomerLedger,
  CustomerPaymentRow,
  CustomerSaleRow,
  CustomersStore,
} from "./types";

function asNumber(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string" && value.trim()) {
    return Number(value);
  }

  return 0;
}

type SaleQueryRow = {
  id: string;
  invoice_number?: string | null;
  idempotency_key?: string | null;
  total: string | number;
  paid_amount?: string | number | null;
  remaining_amount?: string | number | null;
  payment_method: CustomerSaleRow["payment_method"];
  status: CustomerSaleRow["status"];
  created_at: string;
};

type PaymentQueryRow = {
  id: string;
  amount: string | number;
  payment_method: CustomerPaymentRow["payment_method"];
  notes?: string | null;
  note?: string | null;
  sale_id?: string | null;
  created_at: string;
};

export async function fetchCustomerLedger(
  customerId: string,
  store: CustomersStore,
  supabase: AppDb = createClient(),
): Promise<CustomerLedger> {
  const scale = getCurrencyScale(store.currency_code, store.locale);

  const canonicalSales = await supabase
    .from("sales")
    .select(
      "id, invoice_number, total, paid_amount, remaining_amount, payment_method, status, created_at",
    )
    .eq("customer_id", customerId)
    .order("created_at", { ascending: false })
    .limit(50);

  const fallbackSales =
    canonicalSales.error &&
    (isMissingColumn(canonicalSales.error, "remaining_amount") ||
      isMissingColumn(canonicalSales.error, "paid_amount") ||
      isMissingColumn(canonicalSales.error, "invoice_number"))
      ? await supabase
          .from("sales")
          .select(
            "id, invoice_number, total, paid_amount, payment_method, status, created_at",
          )
          .eq("customer_id", customerId)
          .order("created_at", { ascending: false })
          .limit(50)
      : null;

  const compactSales =
    fallbackSales?.error &&
    (isMissingColumn(fallbackSales.error, "invoice_number") ||
      isMissingColumn(fallbackSales.error, "paid_amount"))
      ? await supabase
          .from("sales")
          .select("id, total, payment_method, status, created_at, idempotency_key")
          .eq("customer_id", customerId)
          .order("created_at", { ascending: false })
          .limit(50)
      : null;

  const salesResult = compactSales ?? fallbackSales ?? canonicalSales;
  if (salesResult.error) {
    throw new Error("تعذر تحميل فواتير العميل.");
  }

  const salesRows = (salesResult.data ?? []) as SaleQueryRow[];
  const saleIds = salesRows.map((sale) => sale.id);

  const paymentLoad = await loadCustomerPayments(supabase, customerId, saleIds);
  const paymentRows = paymentLoad.rows;

  return {
    sales: salesRows.map((sale) => {
      const total = asNumber(sale.total);
      const paid =
        sale.paid_amount === undefined || sale.paid_amount === null || sale.paid_amount === ""
          ? sale.payment_method === "credit"
            ? 0
            : paidOrTotal(undefined, sale.total)
          : paidOrTotal(sale.paid_amount, sale.total);
      const remaining =
        sale.remaining_amount === undefined || sale.remaining_amount === null
          ? remainingBalance(total, paid)
          : asNumber(sale.remaining_amount);
      const totalMinor = majorToMinor(total, scale);
      const paidMinor = majorToMinor(paid, scale);
      const remainingMinor = majorToMinor(remaining, scale);

      return {
        id: sale.id,
        invoice_number: sale.invoice_number || (sale.idempotency_key ? `محلي-${sale.idempotency_key.slice(0, 8)}` : sale.id),
        total_minor: totalMinor,
        paid_minor: paidMinor,
        remaining_minor: remainingMinor,
        payment_method: sale.payment_method,
        status: sale.status,
        created_at: sale.created_at,
      };
    }),
    payments: paymentRows.map((payment) => ({
      id: payment.id,
      amount_minor: majorToMinor(asNumber(payment.amount), scale),
      payment_method: payment.payment_method,
      notes: payment.notes ?? payment.note ?? null,
      sale_id: payment.sale_id ?? null,
      created_at: payment.created_at,
    })),
    payments_unavailable: paymentLoad.unavailable,
  };
}

function asPaymentRows(data: unknown): PaymentQueryRow[] {
  return Array.isArray(data) ? (data as PaymentQueryRow[]) : [];
}

function mergePayments(
  current: PaymentQueryRow[],
  incoming: PaymentQueryRow[],
): PaymentQueryRow[] {
  const seen = new Set(current.map((payment) => payment.id));
  const merged = [...current];

  for (const payment of incoming) {
    if (!seen.has(payment.id)) {
      seen.add(payment.id);
      merged.push(payment);
    }
  }

  return merged;
}

async function loadCustomerPayments(
  supabase: AppDb,
  customerId: string,
  saleIds: string[],
): Promise<{ rows: PaymentQueryRow[]; unavailable: boolean }> {
  let rows: PaymentQueryRow[] = [];
  let scoped = false;

  const canonical = await supabase
    .from("payments")
    .select("id, amount, payment_method, notes, sale_id, created_at")
    .eq("customer_id", customerId)
    .order("created_at", { ascending: false })
    .limit(50);

  if (!canonical.error) {
    rows = mergePayments(rows, asPaymentRows(canonical.data));
    scoped = true;
  } else if (isMissingColumn(canonical.error, "notes")) {
    const noteFallback = await supabase
      .from("payments")
      .select("id, amount, payment_method, note, sale_id, created_at")
      .eq("customer_id", customerId)
      .order("created_at", { ascending: false })
      .limit(50);

    if (!noteFallback.error) {
      rows = mergePayments(rows, asPaymentRows(noteFallback.data));
      scoped = true;
    } else if (isMissingColumn(noteFallback.error, "sale_id")) {
      const liveCustomerPayments = await supabase
        .from("payments")
        .select("id, amount, payment_method, note, created_at")
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false })
        .limit(50);

      if (!liveCustomerPayments.error) {
        rows = mergePayments(
          rows,
          asPaymentRows(liveCustomerPayments.data),
        );
        scoped = true;
      } else if (!isMissingColumn(liveCustomerPayments.error, "customer_id")) {
        throw new Error("تعذر تحميل مدفوعات العميل.");
      }
    } else if (!isMissingColumn(noteFallback.error, "customer_id")) {
      throw new Error("تعذر تحميل مدفوعات العميل.");
    }
  } else if (
    !isMissingColumn(canonical.error, "customer_id") &&
    !isMissingColumn(canonical.error, "sale_id")
  ) {
    throw new Error("تعذر تحميل مدفوعات العميل.");
  }

  if (saleIds.length > 0) {
    const salePayments = await supabase
      .from("payments")
      .select("id, amount, payment_method, notes, sale_id, created_at")
      .in("sale_id", saleIds)
      .order("created_at", { ascending: false })
      .limit(50);

    if (!salePayments.error) {
      rows = mergePayments(rows, asPaymentRows(salePayments.data));
      scoped = true;
    } else if (isMissingColumn(salePayments.error, "notes")) {
      const saleNoteFallback = await supabase
        .from("payments")
        .select("id, amount, payment_method, note, sale_id, created_at")
        .in("sale_id", saleIds)
        .order("created_at", { ascending: false })
        .limit(50);

      if (!saleNoteFallback.error) {
        rows = mergePayments(
          rows,
          asPaymentRows(saleNoteFallback.data),
        );
        scoped = true;
      } else if (!isMissingColumn(saleNoteFallback.error, "sale_id")) {
        throw new Error("تعذر تحميل مدفوعات العميل.");
      }
    } else if (!isMissingColumn(salePayments.error, "sale_id")) {
      throw new Error("تعذر تحميل مدفوعات العميل.");
    }
  }

  rows.sort(
    (left, right) =>
      new Date(right.created_at).getTime() - new Date(left.created_at).getTime(),
  );

  return {
    rows,
    unavailable: !scoped,
  };
}
