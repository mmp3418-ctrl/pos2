"use client";

import { FormEvent, useCallback, useState } from "react";

import { PageHeader } from "@/components/ui/PageHeader";
import { loadExpensesModule, saveExpense, type ExpenseRow } from "@/lib/data/expenses";
import { closeShift, type LiveShift } from "@/lib/data/shifts";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { cashDifferenceMinor } from "@/lib/math";
import { getCurrencyScale, minorToDecimalString, parseMoneyInput } from "@/lib/money";
import { createClient } from "@/lib/supabase/client";
import { useAppSync, useDomainSync } from "@/providers/AppSyncProvider";

type ExpensesWorkspaceProps = {
  userId: string;
  initialShift: LiveShift | null;
  initialExpenses: ExpenseRow[];
  currency: string;
  locale: string;
  timezone: string;
};

export function ExpensesWorkspace({
  userId,
  initialShift,
  initialExpenses,
  currency,
  locale,
  timezone,
}: ExpensesWorkspaceProps) {
  const { storeSettings, activeShift } = useAppSync();
  const liveCurrency = storeSettings.currency_code || currency;
  const liveLocale = storeSettings.locale || locale;
  const liveTimezone = storeSettings.timezone || timezone;
  const scale = getCurrencyScale(liveCurrency, liveLocale);
  const [shift, setShift] = useState(initialShift);
  const [expenses, setExpenses] = useState(initialExpenses);
  const [category, setCategory] = useState("");
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  const [closingCash, setClosingCash] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const refresh = useCallback(async () => {
    const catalog = await loadExpensesModule(createClient(), userId);
    setShift(catalog.shift);
    setExpenses(catalog.expenses);
  }, [userId]);

  useDomainSync(["expenses", "shifts", "sales", "settings"], refresh);

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) {
      return;
    }

    setPending(true);
    setError(null);
    const result = await saveExpense(createClient(), {
      userId,
      shiftId: (activeShift ?? shift)?.id ?? null,
      category,
      amount,
      notes: notes.trim() || null,
    });
    setPending(false);

    if (result.error) {
      setError(result.error);
      return;
    }

    setCategory("");
    setAmount("");
    setNotes("");
    await refresh();
  }

  async function handleCloseShift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const current = activeShift ?? shift;
    if (!current || pending) {
      return;
    }

    const closingMinor = parseMoneyInput(closingCash, scale);
    if (closingMinor === null || closingMinor < 0) {
      setError("أدخل نقد الإغلاق الفعلي.");
      return;
    }

    setPending(true);
    setError(null);
    const result = await closeShift(createClient(), {
      shiftId: current.id,
      closingCash: minorToDecimalString(closingMinor, scale),
    });
    setPending(false);

    if (result.error) {
      setError(result.error);
      return;
    }

    setClosingCash("");
    await refresh();
  }

  const currentShift = activeShift ?? shift;
  const closingMinorPreview = parseMoneyInput(closingCash, scale);
  const differenceMinor =
    currentShift && closingMinorPreview !== null
      ? cashDifferenceMinor(closingMinorPreview, currentShift.expected_cash_minor)
      : null;

  return (
    <div className="expenses-workspace space-y-4">
      <PageHeader
        title="المصروفات والورديات"
        description="سجّل مصروفات الوردية وأغلق الصندوق عند انتهاء العمل."
      />

      {currentShift ? (
        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <article className="app-card">
            <p className="text-sm text-muted">افتتاح الصندوق</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">
              {formatCurrency(currentShift.opening_cash_minor, liveCurrency, liveLocale)}
            </p>
          </article>
          <article className="app-card">
            <p className="text-sm text-muted">مبيعات نقدية</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">
              {formatCurrency(currentShift.cash_sales_minor, liveCurrency, liveLocale)}
            </p>
          </article>
          <article className="app-card">
            <p className="text-sm text-muted">مصروفات الوردية</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">
              {formatCurrency(currentShift.cash_expenses_minor, liveCurrency, liveLocale)}
            </p>
          </article>
          <article className="app-card">
            <p className="text-sm text-muted">النقد المتوقع</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">
              {formatCurrency(currentShift.expected_cash_minor, liveCurrency, liveLocale)}
            </p>
          </article>
        </section>
      ) : (
        <p className="app-empty">
          لا توجد وردية مفتوحة. افتح وردية من نقطة البيع قبل تسجيل مصروف مرتبط بالصندوق.
        </p>
      )}

      <form className="grid gap-3 app-card md:grid-cols-3" onSubmit={handleSave} noValidate>
        <label className="space-y-2 text-sm">
          <span className="font-medium">التصنيف</span>
          <input
            value={category}
            onChange={(event) => setCategory(event.target.value)}
            className="app-field"
          />
        </label>
        <label className="space-y-2 text-sm">
          <span className="font-medium">المبلغ</span>
          <input
            dir="ltr"
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            className="app-field"
          />
        </label>
        <label className="space-y-2 text-sm">
          <span className="font-medium">ملاحظة</span>
          <input
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            className="app-field"
          />
        </label>
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-60 md:col-span-3"
        >
          {pending ? "جارٍ الحفظ..." : "حفظ المصروف"}
        </button>
      </form>

      {currentShift ? (
        <form className="grid gap-3 app-card md:grid-cols-[1fr_auto]" onSubmit={handleCloseShift} noValidate>
          <label className="space-y-2 text-sm">
            <span className="font-medium">نقد الإغلاق الفعلي</span>
            <input
              dir="ltr"
              inputMode="decimal"
              value={closingCash}
              onChange={(event) => setClosingCash(event.target.value)}
              className="app-field"
            />
          </label>
          <button
            type="submit"
            disabled={pending}
            className="min-h-11 self-end rounded-md border border-border px-4 text-sm font-semibold disabled:opacity-60"
          >
            إغلاق الوردية
          </button>
          {differenceMinor !== null ? (
            <p className="text-sm text-muted md:col-span-2">
              الفرق:{" "}
              <span className="tabular-nums">
                {formatCurrency(differenceMinor, liveCurrency, liveLocale)}
              </span>
            </p>
          ) : null}
        </form>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-foreground font-medium">
          {error}
        </p>
      ) : null}

      {expenses.length === 0 ? (
        <p className="app-empty">
          لا توجد مصروفات مسجّلة بعد.
        </p>
      ) : (
        <div className="app-panel table-scroll">
          <table className="min-w-full text-sm">
            <thead className="bg-surface-raised text-muted">
              <tr>
                <th className="px-3 py-3 text-start font-medium">التاريخ</th>
                <th className="px-3 py-3 text-start font-medium">التصنيف</th>
                <th className="px-3 py-3 text-start font-medium">ملاحظة</th>
                <th className="px-3 py-3 text-end font-medium">المبلغ</th>
              </tr>
            </thead>
            <tbody>
              {expenses.map((expense) => (
                <tr key={expense.id} className="border-t border-border">
                  <td className="px-3 py-3">{formatDateTime(expense.created_at, { locale: liveLocale, timeZone: liveTimezone })}</td>
                  <td className="px-3 py-3">{expense.category}</td>
                  <td className="px-3 py-3">{expense.notes ?? "—"}</td>
                  <td className="px-3 py-3 text-end tabular-nums">
                    {formatCurrency(expense.amount_minor, liveCurrency, liveLocale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
