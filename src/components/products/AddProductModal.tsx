"use client";

import { FormEvent, useState } from "react";
import { Barcode, Check, Printer } from "lucide-react";

import { Dialog } from "@/components/ui/Dialog";
import { Icon } from "@/components/ui/Icon";
import { saveProduct } from "@/lib/data/inventory";
import { loadPosCatalog } from "@/lib/data/pos";
import { loadProductsModule } from "@/lib/data/inventory";
import { writeModuleCache } from "@/lib/cache/session-cache";
import { normalizeBarcodeInput } from "@/lib/format";
import {
  getCurrencyScale,
  minorToDecimalString,
  parseMoneyInput,
} from "@/lib/money";
import { generateUniqueBarcode } from "@/lib/products/barcode";
import type { CatalogStore } from "@/lib/products/types";
import { milliToQtyString, parseQtyInput } from "@/lib/qty";
import { createClient } from "@/lib/supabase/client";
import type { UserRole } from "@/types/database";

export type SavedProductPreview = {
  id?: string;
  name: string;
  barcode: string;
  salePriceMinor: number;
};

type AddProductModalProps = {
  open: boolean;
  store: CatalogStore;
  barcodePrefix: string;
  role: UserRole;
  userId: string;
  onClose: () => void;
  onSaved: (product: SavedProductPreview) => void;
};

export function AddProductModal({
  open,
  store,
  barcodePrefix,
  role,
  userId,
  onClose,
  onSaved,
}: AddProductModalProps) {
  const scale = getCurrencyScale(store.currency_code, store.locale);
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [wholesalePrice, setWholesalePrice] = useState("");
  const [barcode, setBarcode] = useState("");
  const [stockQty, setStockQty] = useState("0");
  const [allowBackorder, setAllowBackorder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [generating, setGenerating] = useState(false);

  if (!open) {
    return null;
  }

  async function refreshCaches() {
    const supabase = createClient();
    const [catalog, posCatalog] = await Promise.all([
      loadProductsModule(supabase, role),
      loadPosCatalog(supabase),
    ]);
    writeModuleCache("products", catalog);
    writeModuleCache("pos", posCatalog);
  }

  async function handleGenerateBarcode() {
    if (generating || pending) {
      return;
    }

    setGenerating(true);
    setError(null);
    const result = await generateUniqueBarcode(createClient(), barcodePrefix);
    setGenerating(false);

    if (result.error || !result.barcode) {
      setError(result.error ?? "تعذر توليد باركود فريد.");
      return;
    }

    setBarcode(result.barcode);
  }

  async function persist() {
    if (pending) {
      return;
    }

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("أدخل اسم المنتج.");
      return;
    }

    const saleMinor = parseMoneyInput(price, scale);
    const wholesaleMinor = parseMoneyInput(wholesalePrice, scale);
    if (saleMinor === null || wholesaleMinor === null) {
      setError("أدخل أسعارًا صحيحة دون تجاوز دقة العملة.");
      return;
    }

    const stockMilli = parseQtyInput(stockQty.trim() || "0");
    if (stockMilli === null || stockMilli < 0) {
      setError("أدخل كمية صحيحة لا تقل عن صفر.");
      return;
    }

    let nextBarcode = barcode.trim() ? normalizeBarcodeInput(barcode) : "";
    if (!nextBarcode) {
      const generated = await generateUniqueBarcode(createClient(), barcodePrefix);
      if (generated.error || !generated.barcode) {
        setError(generated.error ?? "تعذر توليد باركود فريد.");
        return;
      }
      nextBarcode = generated.barcode;
      setBarcode(nextBarcode);
    }

    setPending(true);
    setError(null);

    const result = await saveProduct(createClient(), {
      productId: null,
      userId,
      payload: {
        name: trimmedName,
        category_id: null,
        barcode: nextBarcode,
        cost_price: minorToDecimalString(0, scale),
        sale_price: minorToDecimalString(saleMinor, scale),
        wholesale_price: minorToDecimalString(wholesaleMinor, scale),
        min_stock_alert: "0",
        is_active: true,
        allow_backorder: allowBackorder,
      },
      openingStock: milliToQtyString(stockMilli),
    });

    if (result.error && !result.productId) {
      setPending(false);
      setError(result.error);
      return;
    }

    try {
      await refreshCaches();
    } catch {
      // The products page still refetches from the sync event.
    }

    setPending(false);
    onSaved({
      id: result.productId,
      name: trimmedName,
      barcode: nextBarcode,
      salePriceMinor: saleMinor,
    });
    onClose();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await persist();
  }

  return (
    <Dialog title="إضافة المنتجات" open={open} onClose={onClose}>
      <form className="grid gap-4" onSubmit={handleSubmit} noValidate>
        <label className="space-y-2 text-sm">
          <span className="font-medium">اسم المنتج</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="app-field"
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-2 text-sm">
            <span className="font-medium">سعر المنتج</span>
            <input
              dir="ltr"
              inputMode="decimal"
              value={price}
              onChange={(event) => setPrice(event.target.value)}
              className="app-field"
            />
          </label>
          <label className="space-y-2 text-sm">
            <span className="font-medium">سعر جملة المنتج</span>
            <input
              dir="ltr"
              inputMode="decimal"
              value={wholesalePrice}
              onChange={(event) => setWholesalePrice(event.target.value)}
              className="app-field"
            />
          </label>
        </div>

        <label className="space-y-2 text-sm">
          <span className="font-medium">رقم الباركود</span>
          <div className="flex gap-2">
            <input
              dir="ltr"
              value={barcode}
              onChange={(event) => setBarcode(event.target.value)}
              className="app-field min-w-0 flex-1"
              placeholder="أدخل الباركود أو ولّده"
            />
            <button
              type="button"
              disabled={generating || pending}
              onClick={() => {
                void handleGenerateBarcode();
              }}
              className="btn-secondary shrink-0"
            >
              <Icon icon={Barcode} />
              {generating ? "جارٍ التوليد..." : "توليد باركود"}
            </button>
          </div>
        </label>

        <label className="space-y-2 text-sm">
          <span className="font-medium">كمية المنتج</span>
          <input
            dir="ltr"
            inputMode="decimal"
            value={stockQty}
            onChange={(event) => setStockQty(event.target.value)}
            className="app-field"
          />
        </label>

        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={allowBackorder}
            onChange={(event) => setAllowBackorder(event.target.checked)}
          />
          بيع المنتج بدون مخزون
        </label>

        {error ? (
          <p role="alert" className="text-sm font-medium text-foreground">
            {error}
          </p>
        ) : null}

        <div className="grid gap-2 sm:grid-cols-2">
          <button
            type="submit"
            disabled={pending}
            className="btn-primary"
          >
            <Icon icon={Check} />
            {pending ? "جارٍ الحفظ..." : "حفظ المنتج"}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              void persist();
            }}
            className="btn-secondary"
          >
            <Icon icon={Printer} />
            حفظ وطباعة الباركود
          </button>
        </div>
      </form>
    </Dialog>
  );
}
