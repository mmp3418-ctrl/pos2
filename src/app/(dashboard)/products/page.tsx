"use client";

import { Suspense } from "react";
import { Plus } from "lucide-react";

import { ProductsAddProductHost } from "@/components/products/ProductsAddProductHost";
import { ProductsInstantPage } from "@/components/products/ProductsInstantPage";
import { Icon } from "@/components/ui/Icon";
import { PageHeader } from "@/components/ui/PageHeader";
import { openAddProduct } from "@/lib/products/add-product-ui";

export default function ProductsPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="المنتجات والمخزون"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div id="products-toolbar" className="contents" />
            <button
              type="button"
              onClick={() => openAddProduct()}
              className="btn-primary active:scale-[0.98]"
            >
              <Icon icon={Plus} />
              إضافة المنتجات
            </button>
          </div>
        }
      />

      <ProductsAddProductHost />

      <Suspense fallback={null}>
        <ProductsInstantPage />
      </Suspense>
    </div>
  );
}
