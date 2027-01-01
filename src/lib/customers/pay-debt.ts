import type { AppDb } from "@/lib/data/db";
import { remainingBalance } from "@/lib/sales/balance";
import { isMissingColumn, isMissingRelation } from "@/lib/sales/schema";
import { createSyncClient } from "@/lib/supabase/client";

type DebtRow = {
  id: string;
  remaining_amount?: string | number | null;
  paid_amount?: string | number | null;
  total?: string | number | null;
  status?: string | null;
  created_at?: string | null;
};

function asNumber(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string" && value.trim()) {
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : 0;
  }
  return 0;
}

function debtRemaining(row: DebtRow): number {
  if (row.remaining_amount !== undefined && row.remaining_amount !== null && row.remaining_amount !== "") {
    return Math.max(0, asNumber(row.remaining_amount));
  }
  return remainingBalance(asNumber(row.total), asNumber(row.paid_amount));
}

function isOpenDebt(row: DebtRow): boolean {
  if (row.status === "paid" || row.status === "closed" || row.status === "settled") {
    return false;
  }
  return debtRemaining(row) > 0;
}

/** Pays open customer debts FIFO through `pay_pos_debt`. Returns leftover amount if the RPC is missing. */
export async function payPosDebtsFifo(
  db: AppDb,
  customerId: string,
  amount: number,
): Promise<{ applied: number; leftover: number; missing: boolean; error: string | null }> {
  if (!(amount > 0)) {
    return { applied: 0, leftover: 0, missing: false, error: "أدخل مبلغًا أكبر من صفر." };
  }

  void db;
  const remote = createSyncClient();
  const listed = await remote
    .from("debts")
    .select("id, remaining_amount, paid_amount, status, created_at")
    .eq("customer_id", customerId)
    .order("created_at", { ascending: true })
    .limit(200);

  if (listed.error) {
    if (isMissingRelation(listed.error, "debts") || isMissingColumn(listed.error, "remaining_amount")) {
      return { applied: 0, leftover: amount, missing: true, error: null };
    }
    return { applied: 0, leftover: amount, missing: false, error: "تعذر تحميل ديون العميل." };
  }

  const open = ((listed.data ?? []) as DebtRow[]).filter(isOpenDebt);
  if (open.length === 0) {
    return { applied: 0, leftover: amount, missing: false, error: null };
  }

  let leftover = amount;
  let applied = 0;
  for (const debt of open) {
    if (leftover <= 0) {
      break;
    }
    const slice = Math.min(leftover, debtRemaining(debt));
    const { error } = await remote.rpc("pay_pos_debt", { p_debt_id: debt.id, p_amount: slice });
    if (error) {
      const missing =
        error.code === "PGRST202" ||
        error.code === "PGRST203" ||
        (error.message ?? "").includes("Could not find the function");
      if (missing && applied === 0) {
        return { applied: 0, leftover: amount, missing: true, error: null };
      }
      return { applied, leftover, missing: false, error: "تعذر تسجيل دفعة الدين." };
    }
    applied += slice;
    leftover -= slice;
  }

  return { applied, leftover, missing: false, error: null };
}
