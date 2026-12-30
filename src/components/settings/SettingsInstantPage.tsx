"use client";

import { SettingsWorkspace } from "@/components/settings/SettingsWorkspace";
import { readModuleCache } from "@/lib/cache/session-cache";
import type { LiveStoreSettings } from "@/lib/data/settings";
import { useAppSync } from "@/providers/AppSyncProvider";

export function SettingsInstantPage({ initialTab }: { initialTab?: string }) {
  const { storeSettings } = useAppSync();
  const cached = readModuleCache<LiveStoreSettings>("settings");
  const initial = cached?.store_name ? cached : storeSettings;

  return <SettingsWorkspace initial={initial} initialTab={initialTab} />;
}
