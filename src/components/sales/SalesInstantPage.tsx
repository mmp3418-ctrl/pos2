"use client";

import { InstantModule } from "@/components/layout/InstantModule";
import { SalesWorkspace } from "@/components/sales/SalesWorkspace";
import { loadSalesModule } from "@/lib/data/sales";
import { createClient } from "@/lib/supabase/client";

export function SalesInstantPage() {
  return (
    <InstantModule
      cacheKey="sales"
      title="المبيعات والمرتجعات"
      load={() => loadSalesModule(createClient())}
    >
      {(catalog) => (
        <SalesWorkspace
          store={catalog.store}
          sales={catalog.sales}
          truncated={catalog.truncated}
        />
      )}
    </InstantModule>
  );
}
