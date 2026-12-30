import { restorePosSession } from "@/lib/auth/pos-session";
import { kvGet, readOfflineStoreSettings } from "@/lib/offline-db";
import { hydrateLocalSettings } from "@/lib/settings/local-store";
import { readRemoteConfigured } from "@/lib/setup/remote";
import { hydrateLocalSetupFlag, saveLocalSetupFlag } from "@/lib/setup/state";
import { createClient } from "@/lib/supabase/client";

async function readCachedConfigured(): Promise<boolean | null> {
  if ((await restorePosSession())?.user.is_active) {
    return true;
  }
  const flag = await hydrateLocalSetupFlag();
  if (flag !== null) {
    return flag;
  }
  const [settings, shell, local] = await Promise.all([
    readOfflineStoreSettings<{ setup_completed?: boolean }>(),
    kvGet<{ profile?: { id?: string } }>("shell"),
    hydrateLocalSettings(),
  ]);
  if (settings?.setup_completed === true || shell?.profile?.id || local?.session?.id) {
    return true;
  }
  return null;
}

/**
 * Asks the database whether the store is in use and remembers the answer.
 * The copy on this device is used only when the database cannot answer.
 */
export async function checkStoreConfigured(): Promise<{ configured: boolean | null; remote: boolean }> {
  const remote = navigator.onLine ? await readRemoteConfigured(createClient()) : null;
  if (remote !== null) {
    await saveLocalSetupFlag(remote);
    return { configured: remote, remote: true };
  }
  return { configured: await readCachedConfigured(), remote: false };
}
