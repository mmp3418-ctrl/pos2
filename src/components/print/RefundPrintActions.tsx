"use client";

import { useCallback, useEffect, useState } from "react";

import { DocumentPrintPreview, PrintButton, type PrintRequest } from "@/components/print/PrintPreview";
import { loadProductCodes, loadSaleRefunds, refundFromSale } from "@/lib/data/print-documents";
import { printRefundDirect } from "@/lib/print/direct-print";
import { formatCurrency } from "@/lib/format";
import { buildRefundDocument, type RefundRecord } from "@/lib/print/documents";
import type { SaleDetails, SalesStore } from "@/lib/sales/types";
import { createClient } from "@/lib/supabase/client";
import { useAppSync, useDomainSync } from "@/providers/AppSyncProvider";

function refundRequest(refund: RefundRecord): PrintRequest {
  return {
    snapshotRef: { type: "refund", key: refund.id },
    build: (ctx) => buildRefundDocument(refund, ctx),
  };
}

async function loadRefunds(details: SaleDetails, store: SalesStore, withCodes: boolean) {
  const db = createClient();
  const refunds = await loadSaleRefunds(db, details, store, withCodes);
  if (refunds && refunds.length > 0) {
    return refunds;
  }
  const codes = withCodes ? await loadProductCodes(db, details.items.map((item) => item.product_id)) : {};
  return [refundFromSale(details, codes)];
}

/** Lists the refund notices recorded against a sale. */
export function RefundPrintActions({ details, store }: { details: SaleDetails; store: SalesStore }) {
  const { storeSettings } = useAppSync();
  const withCodes = storeSettings.show_sku_on_receipt;
  const [refunds, setRefunds] = useState<RefundRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [request, setRequest] = useState<PrintRequest | null>(null);

  const hasRefund =
    details.sale.refunded_minor > 0 ||
    details.sale.status === "refunded" ||
    details.sale.status === "partial_refund" ||
    details.items.some((item) => item.refunded_qty_milli > 0);

  const load = useCallback(async () => {
    if (!hasRefund) {
      return;
    }
    try {
      setRefunds(await loadRefunds(details, store, withCodes));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تحميل إشعارات المرتجع.");
    }
  }, [details, hasRefund, store, withCodes]);

  useDomainSync(["sales"], load);

  if (!hasRefund) {
    return null;
  }

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">إشعارات المرتجع</h3>
      {error ? (
        <p role="alert" className="font-medium">
          {error}
        </p>
      ) : !refunds ? (
        <p className="text-muted">جارٍ تحميل إشعارات المرتجع...</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {refunds.map((refund) => (
            <li key={refund.id} className="flex items-center justify-between gap-3 px-3 py-1.5">
              <bdi dir="ltr" className="tabular-nums">
                {refund.refund_number}
              </bdi>
              <span className="flex items-center gap-2">
                <span className="tabular-nums">
                  {formatCurrency(refund.total_minor, store.currency_code, store.locale)}
                </span>
                <PrintButton
                  compact
                  label={`طباعة إشعار المرتجع ${refund.refund_number}`}
                  onClick={() => setRequest(refundRequest(refund))}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
      {request ? <DocumentPrintPreview request={request} onClose={() => setRequest(null)} /> : null}
    </section>
  );
}

/** Opens the newest refund notice right after a refund is recorded. */
export function LatestRefundPrint({
  details,
  store,
  onClose,
}: {
  details: SaleDetails;
  store: SalesStore;
  onClose: () => void;
}) {
  const { storeSettings } = useAppSync();
  const withCodes = storeSettings.show_sku_on_receipt;
  const [request, setRequest] = useState<PrintRequest | null>(null);
  const [fallback, setFallback] = useState<PrintRequest | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function printLatest() {
      try {
        const refunds = await loadSaleRefunds(createClient(), details, store, withCodes);
        const refund = refunds?.[0] ?? refundFromSale(details);
        const printed = await printRefundDirect(refund, store);
        if (cancelled) {
          return;
        }
        if (printed.ok) {
          onClose();
          return;
        }
        setMessage(printed.message);
        setFallback(refundRequest(refund));
      } catch (cause: unknown) {
        console.warn("refund notice unavailable", cause);
        if (!cancelled) {
          onClose();
        }
      }
    }
    void printLatest();
    return () => {
      cancelled = true;
    };
  }, [details, onClose, store, withCodes]);

  if (request) {
    return <DocumentPrintPreview request={request} onClose={onClose} />;
  }

  if (!fallback) {
    return null;
  }

  return (
    <div className="no-print fixed inset-x-4 bottom-4 z-30 mx-auto flex max-w-lg flex-wrap items-center gap-3 rounded-xl border border-zinc-400 bg-white px-4 py-3 text-zinc-900 shadow-sm">
      <p className="min-w-40 flex-1 text-sm font-medium">{message ?? "تعذر الإرسال المباشر إلى الطابعة."}</p>
      <button type="button" className="btn-secondary" onClick={() => setRequest(fallback)}>
        معاينة / طباعة يدوية
      </button>
      <button type="button" className="btn-ghost" onClick={onClose}>
        إغلاق
      </button>
    </div>
  );
}
