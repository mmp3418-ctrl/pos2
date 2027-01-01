import { formatCurrency, getPaymentMethodLabel } from "@/lib/format";
import type { CompletedReceipt, PosStore } from "@/lib/pos/types";
import { formatQty, qtyToMilli } from "@/lib/qty";
import type { RefundRecord } from "@/lib/print/documents";

export function saleReceiptLines(receipt: CompletedReceipt, store: PosStore): string[] {
  const money = (minor: number) => formatCurrency(minor, store.currency_code, store.locale);
  return [
    store.store_name,
    store.receipt_header ?? "",
    `فاتورة ${receipt.invoice_number}`,
    receipt.cashier_name,
    receipt.customer_name ?? "",
    getPaymentMethodLabel(receipt.payment_method),
    ...receipt.items.map((item) => `${item.name} × ${formatQty(qtyToMilli(item.qty))} ${money(item.line_total_minor ?? item.unit_price_minor * item.qty)}`),
    `الإجمالي ${money(receipt.total_minor)}`,
    `المدفوع ${money(receipt.paid_minor)}`,
    receipt.remaining_minor > 0 ? `المتبقي ${money(receipt.remaining_minor)}` : "",
    store.receipt_footer ?? "",
  ].filter((line) => line.trim());
}

export function refundReceiptLines(refund: RefundRecord, store: PosStore): string[] {
  const money = (minor: number) => formatCurrency(minor, store.currency_code, store.locale);
  return [
    store.store_name,
    "إشعار مرتجع",
    refund.refund_number,
    `الفاتورة ${refund.invoice_number}`,
    ...refund.items.map((item) => `${item.name} × ${formatQty(item.qty_milli)} ${money(item.line_total_minor)}`),
    `قيمة المرتجع ${money(refund.total_minor)}`,
    refund.notes ?? "",
  ].filter((line) => line.trim());
}
