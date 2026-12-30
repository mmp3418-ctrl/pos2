"use client";

import { InstantModule } from "@/components/layout/InstantModule";
import { PurchasesWorkspace } from "@/components/purchases/PurchasesWorkspace";
import { loadPurchasesModule } from "@/lib/data/purchases";
import { createClient } from "@/lib/supabase/client";

export function PurchasesInstantPage() {
  return (
    <InstantModule
      cacheKey="purchases"
      title="المشتريات"
      load={() => loadPurchasesModule(createClient())}
    >
      {(catalog) => (
        <PurchasesWorkspace
          suppliers={catalog.suppliers}
          purchases={catalog.purchases}
          products={catalog.products}
          currency={catalog.currency_code}
          locale={catalog.locale}
          timezone={catalog.timezone}
        />
      )}
    </InstantModule>
  );
}
