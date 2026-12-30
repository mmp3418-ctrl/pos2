"use client";

import { InstantModule } from "@/components/layout/InstantModule";
import { CustomersWorkspace } from "@/components/customers/CustomersWorkspace";
import { PageHeader } from "@/components/ui/PageHeader";
import { loadCustomersModule } from "@/lib/data/customers";
import { createClient } from "@/lib/supabase/client";
import { useAppSync } from "@/providers/AppSyncProvider";

export function CustomersInstantPage() {
  const { profile } = useAppSync();

  if (!profile.id) {
    return <PageHeader title="العملاء والديون" />;
  }

  return (
    <InstantModule
      cacheKey="customers"
      title="العملاء والديون"
      load={() => loadCustomersModule(createClient())}
    >
      {(catalog) => (
        <CustomersWorkspace
          role={profile.role}
          store={catalog.store}
          customers={catalog.customers}
        />
      )}
    </InstantModule>
  );
}
