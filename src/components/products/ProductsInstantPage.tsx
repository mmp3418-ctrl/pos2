"use client";

import { useSearchParams } from "next/navigation";

import { InstantModule } from "@/components/layout/InstantModule";
import { ProductsWorkspace } from "@/components/products/ProductsWorkspace";
import { loadProductsModule } from "@/lib/data/inventory";
import { createClient } from "@/lib/supabase/client";
import { useAppSync } from "@/providers/AppSyncProvider";

export function ProductsInstantPage() {
  const searchParams = useSearchParams();
  const initialSearch = searchParams.get("q") ?? "";
  const lowStock = searchParams.get("stock") === "low";
  const { profile } = useAppSync();

  if (!profile.id) {
    return null;
  }

  return (
    <InstantModule
      cacheKey="products"
      title="المنتجات والمخزون"
      hideHeader
      load={() => loadProductsModule(createClient(), profile.role)}
    >
      {(catalog) => (
        <ProductsWorkspace
          key={`${initialSearch}|${lowStock}`}
          initialLowStockOnly={lowStock}
          role={profile.role}
          userId={profile.id}
          store={catalog.store}
          categories={catalog.categories}
          products={catalog.products}
          initialSearch={initialSearch}
        />
      )}
    </InstantModule>
  );
}
