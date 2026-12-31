import { instanceKey, instanceScoped } from "@/lib/instance";
import { kvGet, kvSet } from "@/lib/offline-db";
import { readSetting, settingsColumn, type SettingsPatch } from "@/lib/settings/columns";
import { reconcileSettings, settingsTime, type RetainedSetting } from "@/lib/settings/reconcile";

export { SETTINGS_COLUMN_ALIASES, readSetting, settingsColumn, toSettingsColumns, type SettingsPatch } from "@/lib/settings/columns";
export { toSettingsPayload } from "@/lib/settings/reconcile";

export type LocalSessionSnapshot = {
  id: string | null;
  username: string;
  full_name: string | null;
  role: string;
};

export type LocalSettingsRecord = {
  settings: SettingsPatch;
  /** Values saved on this device that the database has not accepted yet. */
  pending: SettingsPatch;
  pending_db_sync: boolean;
  db_error: string | null;
  setup_completed: boolean;
  session: LocalSessionSnapshot | null;
  updated_at: string;
  remote_updated_at?: string | null;
  retained?: Record<string, RetainedSetting>;
  instance?: string;
};

export const LOCAL_SETTINGS_EVENT = "manzuma.local-settings.changed";
const STORAGE_KEY = instanceScoped("manzuma.store-settings.v1");
// Outside the "module." prefix so clearing caches keeps unsynced changes.
const IDB_KEY = "settings.dual-write";

// Used when web storage is unavailable or has not been refilled from IndexedDB.
let memory: LocalSettingsRecord | null = null;

function asPatch(value: unknown): SettingsPatch {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as SettingsPatch) : {};
}

export function parseLocalSettings(value: unknown): LocalSettingsRecord | null {
  const record = asPatch(value);
  if (typeof record.updated_at !== "string") {
    return null;
  }
  if (typeof record.instance === "string" && record.instance !== instanceKey) {
    return null;
  }
  const pending = asPatch(record.pending);
  const retained = Object.fromEntries(
    Object.entries(asPatch(record.retained)).filter(([, entry]) => "value" in asPatch(entry)),
  ) as Record<string, RetainedSetting>;
  return {
    settings: asPatch(record.settings),
    pending,
    pending_db_sync: record.pending_db_sync === true && Object.keys(pending).length > 0,
    db_error: typeof record.db_error === "string" ? record.db_error : null,
    setup_completed: record.setup_completed === true,
    session: (record.session as LocalSessionSnapshot | null) ?? null,
    updated_at: record.updated_at,
    ...("remote_updated_at" in record
      ? { remote_updated_at: typeof record.remote_updated_at === "string" ? record.remote_updated_at : null }
      : {}),
    ...(Object.keys(retained).length > 0 ? { retained } : {}),
    ...(typeof record.instance === "string" ? { instance: record.instance } : {}),
  };
}

export function readLocalSettingsRaw(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? window.sessionStorage.getItem(STORAGE_KEY);
  } catch (error) {
    console.warn("local settings unavailable", error);
    return null;
  }
}

export function parseLocalSettingsRaw(raw: string | null): LocalSettingsRecord | null {
  if (!raw) {
    return null;
  }
  try {
    return parseLocalSettings(JSON.parse(raw));
  } catch (error) {
    console.warn("ignoring unreadable local settings", error);
    return null;
  }
}

export function readLocalSettings(): LocalSettingsRecord | null {
  return parseLocalSettingsRaw(readLocalSettingsRaw()) ?? memory;
}

function writeWebStorage(record: LocalSettingsRecord): boolean {
  memory = record;
  const raw = JSON.stringify(record);
  let stored = false;
  for (const name of ["localStorage", "sessionStorage"] as const) {
    try {
      window[name].setItem(STORAGE_KEY, raw);
      stored = true;
    } catch (error) {
      console.warn(`settings not saved to ${name}`, error);
    }
  }
  window.dispatchEvent(new Event(LOCAL_SETTINGS_EVENT));
  return stored;
}

export async function writeLocalSettings(unsaved: LocalSettingsRecord): Promise<void> {
  const record = { ...unsaved, instance: instanceKey };
  const web = writeWebStorage(record);
  const idb = await kvSet(IDB_KEY, record);
  if (!web || !idb) {
    throw new Error(web ? "تخزين IndexedDB غير متاح في هذا المتصفح" : "تخزين المتصفح غير متاح");
  }
}

const LEGACY_OVERRIDES_KEY = instanceScoped("manzuma.store-overrides.v1");

/** Keeps settings earlier versions held on the device, for columns the database lacks. */
async function adoptLegacyOverrides(): Promise<LocalSettingsRecord | null> {
  try {
    const raw = window.localStorage.getItem(LEGACY_OVERRIDES_KEY);
    if (!raw) {
      return null;
    }
    const legacy = asPatch(JSON.parse(raw));
    const settings = { ...asPatch(legacy.options), ...asPatch(legacy.identity) };
    window.localStorage.removeItem(LEGACY_OVERRIDES_KEY);
    if (Object.keys(settings).length === 0) {
      return null;
    }
    if (typeof settings.logo_url === "string" && settings.logo_url.startsWith("data:")) {
      delete settings.logo_url;
    }
    const completed = window.localStorage.getItem(instanceScoped("manzuma.setup-completed.v1")) === "1";
    const record: LocalSettingsRecord = {
      settings,
      pending: {},
      pending_db_sync: false,
      db_error: null,
      setup_completed: completed,
      session: null,
      updated_at: new Date().toISOString(),
    };
    writeWebStorage(record);
    await kvSet(IDB_KEY, record);
    return record;
  } catch (error) {
    console.warn("legacy local settings ignored", error);
    return null;
  }
}

/** Restores the newer copy when one of the two stores lost it. */
export async function hydrateLocalSettings(): Promise<LocalSettingsRecord | null> {
  if (typeof window === "undefined") {
    return null;
  }
  const idb = parseLocalSettings(await kvGet(IDB_KEY));
  const web = parseLocalSettingsRaw(readLocalSettingsRaw());
  if (!web && !idb) {
    return adoptLegacyOverrides();
  }
  const webAt = settingsTime(web?.updated_at) ?? 0;
  const idbAt = settingsTime(idb?.updated_at) ?? 0;
  if (idb && (!web || idbAt > webAt)) {
    writeWebStorage(idb);
    return idb;
  }
  if (web && (!idb || webAt > idbAt)) {
    await kvSet(IDB_KEY, web);
  }
  return web;
}

export function subscribeLocalSettings(onChange: () => void): () => void {
  window.addEventListener(LOCAL_SETTINGS_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(LOCAL_SETTINGS_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/**
 * Local values that take precedence over a database row: newer or unsynced
 * changes, saved identity values the row lost, and settings it has no column for.
 */
export function localSettingsOverlay(
  row: SettingsPatch,
  record: LocalSettingsRecord | null,
): SettingsPatch {
  if (!record || isAbandonedSetup(record)) {
    return {};
  }
  return reconcileSettings(row, record).overlay;
}

/** An onboarding attempt whose admin account was never created. */
export function isAbandonedSetup(record: LocalSettingsRecord): boolean {
  return record.pending_db_sync && record.session !== null && record.session.id === null;
}

/** Replaces the values this device holds with what the database stores. */
export function mergeRemoteSettings(local: SettingsPatch, row: SettingsPatch): SettingsPatch {
  const merged = { ...local };
  for (const key of Object.keys(local)) {
    if (settingsColumn(key, row)) {
      merged[key] = readSetting(key, row);
    }
  }
  return merged;
}
