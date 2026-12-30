import type { AppDb } from "@/lib/data/db";
import { loadHardwareRegistry, saveHardwareRegistry } from "@/lib/hardware/storage";
import type { HardwareRegistry } from "@/lib/hardware/types";
import { isMissingColumn } from "@/lib/sales/schema";

export async function persistHardwareConfig(
  db: AppDb,
  registry: HardwareRegistry = loadHardwareRegistry(),
): Promise<{ storedRemotely: boolean }> {
  const { error } = await db
    .from("store_settings")
    .update({ hardware_config: registry as never })
    .eq("id", true);

  if (!error) {
    return { storedRemotely: true };
  }

  if (isMissingColumn(error, "hardware_config")) {
    return { storedRemotely: false };
  }

  return { storedRemotely: false };
}

export async function loadHardwareConfigFromStore(db: AppDb): Promise<HardwareRegistry | null> {
  const { data, error } = await db
    .from("store_settings")
    .select("hardware_config")
    .eq("id", true)
    .maybeSingle();

  if (error || !data || typeof data !== "object" || !("hardware_config" in data)) {
    return null;
  }

  const config = (data as { hardware_config?: unknown }).hardware_config;
  if (!config || typeof config !== "object") {
    return null;
  }

  return config as HardwareRegistry;
}

export function applyRemoteHardwareRegistry(registry: HardwareRegistry): void {
  const local = loadHardwareRegistry();
  const merged = { ...local };
  for (const role of Object.keys(registry) as Array<keyof HardwareRegistry>) {
    if (!local[role]?.device && registry[role]) {
      merged[role] = {
        transport: registry[role].transport,
        device: registry[role].device,
      };
    }
  }
  saveHardwareRegistry(merged);
}
