"use client";

import { useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronUp, Pin, PinOff, Search } from "lucide-react";

import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import {
  PINNED_LIMIT,
  isPinned,
  movePinned,
  pinProduct,
  reorderPinned,
  unpinProduct,
  type PinnedRef,
} from "@/lib/pos/pinned-items";
import { pinnedServerSnapshot, pinnedSnapshot, savePinned, subscribePinned, type PinnedState } from "@/lib/pos/pinned-store";
import type { PosProduct } from "@/lib/pos/types";
import { cn, normalizeBarcodeInput } from "@/lib/utils";

export function usePinnedItems(): PinnedState {
  return useSyncExternalStore(subscribePinned, pinnedSnapshot, pinnedServerSnapshot);
}

const SYNC_TEXT: Record<PinnedState["sync"], string> = {
  loading: "جارٍ تحميل المثبتات...",
  synced: "المثبتات متزامنة مع قاعدة البيانات.",
  pending: "تغييرات المثبتات محفوظة على هذا الجهاز وستُرسل عند الاتصال.",
  local: "المثبتات محفوظة على هذا الجهاز.",
  error: "تعذرت مزامنة المثبتات. ستتم إعادة المحاولة تلقائيًا.",
};

export function PinnedSyncNote({ state }: { state: PinnedState }) {
  return (
    <p role="status" className="text-sm text-zinc-600">
      {state.localOnly ? "المثبتات محفوظة على هذا الجهاز حتى تتوفر مزامنتها في قاعدة البيانات." : SYNC_TEXT[state.sync]}
    </p>
  );
}

/** Pin or unpin one product. Shows the limit notice through `onNotice`. */
export function PinToggle({
  productId,
  name,
  refs,
  onNotice,
  className,
}: {
  productId: string;
  name: string;
  refs: readonly PinnedRef[];
  onNotice?: (message: string | null) => void;
  className?: string;
}) {
  const pinned = isPinned(refs, productId);
  const label = pinned ? "إلغاء التثبيت" : "تثبيت";
  return (
    <button
      type="button"
      aria-pressed={pinned}
      aria-label={`${label}: ${name}`}
      title={label}
      onClick={() => {
        if (pinned) {
          savePinned(unpinProduct(refs, productId));
          onNotice?.(null);
          return;
        }
        const result = pinProduct(refs, productId);
        onNotice?.(result.error);
        if (!result.error) {
          savePinned(result.refs);
        }
      }}
      className={cn("btn-icon", pinned ? "text-primary" : "text-zinc-500", className)}
    >
      <Icon icon={pinned ? PinOff : Pin} size="sm" />
    </button>
  );
}

type StockLevel = "out" | "low" | "ok";

function stockLevel(product: PosProduct, lowStockAt: number | null): StockLevel {
  if (product.stock_qty <= 0) return "out";
  return lowStockAt !== null && product.stock_qty <= lowStockAt ? "low" : "ok";
}

function StockBadge({ product, level }: { product: PosProduct; level: StockLevel }) {
  if (level === "out") {
    return <span className="rounded-md bg-danger/10 px-1.5 text-xs font-medium text-danger">نفد</span>;
  }
  return (
    <span className={cn("text-xs tabular-nums font-medium", level === "low" ? "text-warning" : "text-zinc-600")}>
      {level === "low" ? "منخفض " : ""}
      {product.stock_qty}
    </span>
  );
}

/**
 * Compact dock of pinned products. A horizontal strip on small screens and a
 * side rail on large ones. One click adds the product to the cart.
 */
export function PinnedRail({
  products,
  lowStockAt,
  disabled,
  onAdd,
  onEdit,
}: {
  products: PosProduct[];
  lowStockAt: number | null;
  disabled: boolean;
  onAdd: (product: PosProduct) => void;
  onEdit: () => void;
}) {
  const state = usePinnedItems();
  const byId = new Map(products.map((product) => [product.id, product]));

  return (
    <aside aria-label="الأصناف المثبتة" className="app-card flex min-h-0 min-w-0 shrink-0 flex-col gap-2 overflow-x-clip p-2 lg:w-40 lg:overflow-y-auto xl:w-44">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 px-1">
        <h2 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-zinc-900">
          <Icon icon={Pin} size="sm" />
          <span>المثبتة</span>
          <span className="tabular-nums font-medium text-zinc-600">
            {state.refs.length}/{PINNED_LIMIT}
          </span>
        </h2>
        <button type="button" onClick={onEdit} className="min-h-10 shrink-0 rounded-lg px-2 text-sm font-medium text-primary hover:bg-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-900/15">
          تعديل المثبتات
        </button>
      </div>
      {state.refs.length === 0 ? (
        <p className="px-1 pb-1 text-sm leading-6 text-zinc-600">
          {state.sync === "loading" ? "جارٍ التحميل..." : "ثبّت الأصناف الأكثر بيعًا لتصل إليها بنقرة واحدة."}
        </p>
      ) : (
        <ul className="-m-1 flex min-h-0 gap-2 overflow-x-auto p-1 lg:flex-1 lg:flex-col lg:overflow-y-auto lg:overflow-x-hidden">
          {state.refs.map((ref) => {
            const product = byId.get(ref.product_id);
            if (!product) {
              return (
                <li key={ref.product_id} className="flex min-h-12 w-36 shrink-0 items-center rounded-xl border border-dashed border-zinc-300 px-3 text-xs text-zinc-600 lg:w-auto">
                  صنف غير متاح
                </li>
              );
            }
            const level = stockLevel(product, lowStockAt);
            return (
              <li key={ref.product_id} className="w-36 shrink-0 lg:w-auto">
                <button
                  type="button"
                  disabled={disabled || level === "out"}
                  onClick={() => onAdd(product)}
                  className="flex min-h-14 w-full flex-col justify-between gap-1 rounded-xl border border-zinc-200/80 bg-white px-3 py-2 text-start transition-[border-color,scale] duration-150 hover:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-900/15 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className="line-clamp-2 text-sm font-medium text-zinc-900">{product.name}</span>
                  <StockBadge product={product} level={level} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}

/** Quick selector: reorder or unpin pinned products, and pin others. */
export function PinnedEditor({ open, products, onClose }: { open: boolean; products: PosProduct[]; onClose: () => void }) {
  const state = usePinnedItems();
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const byId = new Map(products.map((product) => [product.id, product]));
  const full = state.refs.length >= PINNED_LIMIT;
  const text = query.trim().toLowerCase();
  const code = normalizeBarcodeInput(query.trim());
  const candidates = products
    .filter((product) => !isPinned(state.refs, product.id))
    .filter((product) => !text || product.name.toLowerCase().includes(text) || (product.barcode ? normalizeBarcodeInput(product.barcode).includes(code) : false))
    .slice(0, 50);

  return (
    <Dialog title="تعديل المثبتات" open={open} onClose={onClose} wide>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="tabular-nums font-medium">
            المثبتة: {state.refs.length} من {PINNED_LIMIT}
          </p>
          <PinnedSyncNote state={state} />
        </div>
        {full || notice ? (
          <p role="alert" className="text-sm font-medium text-zinc-900">
            {notice ?? `بلغت المثبتات الحد الأقصى (${PINNED_LIMIT}). ألغِ تثبيت صنف لإضافة غيره.`}
          </p>
        ) : null}

        <section aria-labelledby="pinned-order" className="space-y-2">
          <h3 id="pinned-order" className="font-semibold">الترتيب</h3>
          {state.refs.length === 0 ? (
            <p className="text-zinc-600">لا توجد أصناف مثبتة بعد. اختر من القائمة أدناه.</p>
          ) : (
            <ol className="divide-y divide-border rounded-xl border border-zinc-200/80">
              {state.refs.map((ref, index) => {
                const name = byId.get(ref.product_id)?.name ?? "صنف غير متاح";
                return (
                  <li
                    key={ref.product_id}
                    draggable
                    onDragStart={() => setDragId(ref.product_id)}
                    onDragEnd={() => setDragId(null)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={() => {
                      if (dragId) savePinned(reorderPinned(state.refs, dragId, ref.product_id));
                      setDragId(null);
                    }}
                    className="flex items-center gap-2 px-3 py-1.5"
                  >
                    <span className="w-6 shrink-0 tabular-nums text-zinc-600">{index + 1}</span>
                    <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                    <button type="button" className="btn-icon" disabled={index === 0} aria-label={`نقل لأعلى: ${name}`} title="نقل لأعلى" onClick={() => savePinned(movePinned(state.refs, ref.product_id, -1))}>
                      <Icon icon={ChevronUp} size="sm" />
                    </button>
                    <button type="button" className="btn-icon" disabled={index === state.refs.length - 1} aria-label={`نقل لأسفل: ${name}`} title="نقل لأسفل" onClick={() => savePinned(movePinned(state.refs, ref.product_id, 1))}>
                      <Icon icon={ChevronDown} size="sm" />
                    </button>
                    <PinToggle productId={ref.product_id} name={name} refs={state.refs} onNotice={setNotice} />
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        <section aria-labelledby="pinned-add" className="space-y-2">
          <h3 id="pinned-add" className="font-semibold">إضافة صنف</h3>
          <div className="relative">
            <label htmlFor="pinned-search" className="sr-only">بحث في الأصناف</label>
            <Icon icon={Search} size="sm" className="field-icon" />
            <input id="pinned-search" value={query} onChange={(event) => setQuery(event.target.value)} className="app-field ps-10" placeholder="ابحث بالاسم أو الباركود" />
          </div>
          {candidates.length === 0 ? (
            <p className="text-zinc-600">لا توجد أصناف مطابقة.</p>
          ) : (
            <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-xl border border-zinc-200/80">
              {candidates.map((product) => (
                <li key={product.id} className="flex items-center gap-2 px-3 py-1.5">
                  <span className="min-w-0 flex-1 truncate">{product.name}</span>
                  <span className="text-xs tabular-nums text-zinc-600">{product.stock_qty}</span>
                  <PinToggle productId={product.id} name={product.name} refs={state.refs} onNotice={setNotice} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Dialog>
  );
}
