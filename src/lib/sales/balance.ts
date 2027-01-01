/** Remaining debt on an invoice: total minus paid. Never below zero. */
export function remainingBalance(total: number, paid: number): number {
  if (!Number.isFinite(total) || !Number.isFinite(paid)) {
    return 0;
  }
  return Math.max(0, total - paid);
}

export function paidOrTotal(paid: string | number | null | undefined, total: string | number | null | undefined): number {
  if (paid === undefined || paid === null || paid === "") {
    const amount = typeof total === "number" ? total : Number(total ?? 0);
    return Number.isFinite(amount) ? amount : 0;
  }
  const amount = typeof paid === "number" ? paid : Number(paid);
  return Number.isFinite(amount) ? amount : 0;
}
