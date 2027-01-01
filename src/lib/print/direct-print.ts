import { printDirectReceipt } from "@/lib/hardware/printerManager";
import type { CompletedReceipt, PosStore } from "@/lib/pos/types";
import type { SalesStore } from "@/lib/sales/types";
import type { RefundRecord } from "@/lib/print/documents";
import { refundReceiptLines, saleReceiptLines } from "@/lib/print/receipt-lines";

export type DirectPrintResult = {
  ok: boolean;
  message: string;
};

export async function printSaleDirect(receipt: CompletedReceipt, store: PosStore): Promise<DirectPrintResult> {
  const result = await printDirectReceipt(saleReceiptLines(receipt, store));
  return { ok: result.ok && !result.usedFallback, message: result.message };
}

export async function printRefundDirect(refund: RefundRecord, store: PosStore | SalesStore): Promise<DirectPrintResult> {
  const result = await printDirectReceipt(refundReceiptLines(refund, store as PosStore));
  return { ok: result.ok && !result.usedFallback, message: result.message };
}
