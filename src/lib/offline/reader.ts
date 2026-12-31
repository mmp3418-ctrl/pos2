import { readPosSession } from "@/lib/auth/pos-session";
import type { AppDb } from "@/lib/data/db";
import { mapSettingsRow } from "@/lib/data/settings";
import { kvGet, kvSet, readOfflinePosUsers, readOfflineStoreSettings } from "@/lib/offline-db";
import { isBrowserOffline } from "@/lib/offline/connectivity";
import { LocalQuery, queryError, type RowSource } from "@/lib/offline/local-query";
import { ensureMirror, isTruncated, refreshMirror } from "@/lib/offline/mirror";
import { deadline, observe } from "@/lib/offline/remote";
import { localStoreAvailable, readState } from "@/lib/offline/store";
import { isMirroredTable, type MirroredTable } from "@/lib/offline/tables";
import { fetchSettingsRow } from "@/lib/settings/canonical-row";
import { hydrateLocalSettings } from "@/lib/settings/local-store";
import { settingsTime } from "@/lib/settings/reconcile";
import { createSyncClient } from "@/lib/supabase/client";

type Row = Record<string, unknown>;
const SETTINGS_KEY = "mirror.settings";
const SETTINGS_FRESH_MS = 5000;
let settingsRead: { at: number; row: Promise<Row | null> } | null = null;

async function fetchSettings(): Promise<Row | null> {
  const response = observe(await fetchSettingsRow(createSyncClient(), "*", { signal: deadline() }));
  if (!response.error && response.data) {
    await kvSet(SETTINGS_KEY, response.data);
    return response.data;
  }
  return null;
}

async function settingsRow(localOnly: boolean): Promise<Row | null> {
  if (!localOnly && !isBrowserOffline()) {
    if (!settingsRead || Date.now() - settingsRead.at > SETTINGS_FRESH_MS) {
      settingsRead = { at: Date.now(), row: fetchSettings() };
    }
    const fresh = await settingsRead.row;
    if (fresh) {
      return fresh;
    }
  }
  const [raw, mapped] = await Promise.all([kvGet<Row>(SETTINGS_KEY), readOfflineStoreSettings<Row>()]);
  if (!raw || !mapped) {
    return raw ?? mapped;
  }
  const rawAt = settingsTime(raw.updated_at);
  const mappedAt = settingsTime(mapped.updated_at);
  if (rawAt !== null && mappedAt !== null && rawAt > mappedAt) {
    return raw;
  }
  // The mapped copy also carries edits made on this device.
  return { ...raw, ...mapped, updated_at: mapped.updated_at ?? raw.updated_at };
}

async function profileRows(): Promise<Row[]> {
  const users = await readOfflinePosUsers<{ id: string; full_name?: string | null; username?: string }>();
  const self = readPosSession()?.user;
  const all = self && !users.some((u) => u.id === self.id) ? [...users, self] : users;
  return all.map((u) => ({ ...u, full_name: u.full_name || u.username || null }));
}

function source(localOnly: boolean): RowSource {
  const loaded = new Map<string, Promise<Row[]>>();
  return async (table) => {
    if (table === "store_settings") {
      const [row] = await Promise.all([settingsRow(localOnly), hydrateLocalSettings()]);
      if (!row) {
        return queryError("LOCAL", "no local store settings");
      }
      // Loaders that select single columns get the same values as the mapped settings.
      const { store_name, currency_code, locale, timezone, logo_url, phone, address, receipt_header, receipt_footer } = mapSettingsRow(row);
      return [{ ...row, store_name, currency_code, locale, timezone, logo_url, phone, address, receipt_header, receipt_footer }];
    }
    if (table === "profiles") {
      return profileRows();
    }
    if (!isMirroredTable(table)) {
      return queryError("PGRST205", `Could not find the table 'public.${table}'`);
    }
    let rows = loaded.get(table);
    if (!rows) {
      rows = (async () => {
        if (!localOnly && !isBrowserOffline()) {
          await refreshMirror([table]);
        }
        return [...(await readState([table])).tables[table].values()];
      })();
      loaded.set(table, rows);
    }
    return rows;
  };
}

/** Makes the next read fetch the settings again. */
export function forgetSettingsRow(): void {
  settingsRead = null;
}

/** The database id of a record created on this device, once known. */
export async function currentId(id: string): Promise<string> {
  if (!localStoreAvailable()) {
    return id;
  }
  try {
    const { meta } = await readState([]);
    return Object.hasOwn(meta.ids, id) ? meta.ids[id] : id;
  } catch (error) {
    console.warn("local id lookup failed", error);
    return id;
  }
}

/**
 * A client for reading `tables` from the local copy, refreshed first when
 * online. Returns `db` itself when no local copy is available.
 */
export async function readerFor(
  db: AppDb,
  tables: readonly MirroredTable[],
  options?: { localOnly?: boolean; fullHistory?: boolean },
): Promise<AppDb> {
  if (!(await ensureMirror())) {
    return db;
  }
  const localOnly = options?.localOnly === true;
  if (!localOnly && !isBrowserOffline()) {
    const refreshed = await refreshMirror(tables);
    if (options?.fullHistory && refreshed && (await isTruncated(tables))) {
      return db;
    }
  }
  const rows = source(localOnly);
  return { from: (table: string) => new LocalQuery(rows, table) } as unknown as AppDb;
}
