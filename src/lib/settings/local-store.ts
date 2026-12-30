import { instanceScoped } from "@/lib/instance";
import { kvGet, kvSet } from "@/lib/offline-db";
import { normalizeCurrencyCode } from "@/lib/settings/currency";

export type SettingsPatch = Record<string, unknown>;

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
};

export const LOCAL_SETTINGS_EVENT = "manzuma.local-settings.changed";
const STORAGE_KEY = instanceScoped("manzuma.store-settings.v1");
// Outside the "module." prefix so clearing caches keeps unsynced changes.
const IDB_KEY = "settings.dual-write";

/** Other column names the same settings are stored under. */
export const SETTINGS_COLUMN_ALIASES: Record<string, string> = {
  store_name: "name",
  currency_code: "currency",
  business_activity: "business_category",
  rounding_rule: "rounding_mode",
  show_sku_on_receipt: "show_barcode_on_receipt",
  session_lock_minutes: "auto_lock_minutes",
  theme_palette: "theme_key",
  theme_accent: "accent_hex",
};

/** Names used by the compact schema; written only where that column exists. */
const COMPACT_ALIASES: Record<string, string> = {
  business_activity: "activity_type",
  default_discount_type: "default_discount_mode",
};

/** The column of `row` that holds a setting, if any. */
export function settingsColumn(key: string, row: SettingsPatch): string | null {
  return [key, SETTINGS_COLUMN_ALIASES[key], COMPACT_ALIASES[key]].find((column) => column && column in row) ?? null;
}

/** Reads a setting from `row` under whichever name it is stored. */
export function readSetting(key: string, row: SettingsPatch): unknown {
  const column = settingsColumn(key, row);
  if (!column) {
    return undefined;
  }
  const value = row[column];
  if (key === "currency_code") {
    return normalizeCurrencyCode(value);
  }
  return column === "activity_type" && value === "general" ? null : value;
}

/** Values to write straight into `row`, leaving out settings it has no column for. */
export function toSettingsColumns(patch: SettingsPatch, row: SettingsPatch): SettingsPatch {
  const columns: SettingsPatch = {};
  for (const [key, value] of Object.entries(patch)) {
    const column = settingsColumn(key, row);
    if (column && column !== "id") {
      columns[column] = value === null && column === "activity_type" ? "general" : value;
    }
  }
  return columns;
}

function asPatch(value: unknown): SettingsPatch {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as SettingsPatch) : {};
}

export function parseLocalSettings(value: unknown): LocalSettingsRecord | null {
  const record = asPatch(value);
  if (typeof record.updated_at !== "string") {
    return null;
  }
  const pending = asPatch(record.pending);
  return {
    settings: asPatch(record.settings),
    pending,
    pending_db_sync: record.pending_db_sync === true && Object.keys(pending).length > 0,
    db_error: typeof record.db_error === "string" ? record.db_error : null,
    setup_completed: record.setup_completed === true,
    session: (record.session as LocalSessionSnapshot | null) ?? null,
    updated_at: record.updated_at,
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
  return parseLocalSettingsRaw(readLocalSettingsRaw());
}

function writeWebStorage(record: LocalSettingsRecord): boolean {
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

export async function writeLocalSettings(record: LocalSettingsRecord): Promise<void> {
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
  const web = readLocalSettings();
  const idb = parseLocalSettings(await kvGet(IDB_KEY));
  if (!web && !idb) {
    return adoptLegacyOverrides();
  }
  if (idb && (!web || idb.updated_at > web.updated_at)) {
    writeWebStorage(idb);
    return idb;
  }
  if (web && (!idb || web.updated_at > idb.updated_at)) {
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

/** Sends each value under both known column names. */
export function toSettingsPayload(patch: SettingsPatch): SettingsPatch {
  const payload: SettingsPatch = { ...patch };
  for (const [key, alias] of Object.entries(SETTINGS_COLUMN_ALIASES)) {
    if (key in patch) {
      payload[alias] = key === "business_activity" ? (patch[key] ?? "") : patch[key];
    }
  }
  return payload;
}

/**
 * Local values that take precedence over a database row: unsynced changes,
 * and settings the row has no column for.
 */
export function localSettingsOverlay(
  row: SettingsPatch,
  record: LocalSettingsRecord | null,
): SettingsPatch {
  if (!record) {
    return {};
  }
  const overlay: SettingsPatch = {};
  for (const [key, value] of Object.entries(record.settings)) {
    if (!settingsColumn(key, row)) {
      overlay[key] = value;
    }
  }
  return record.pending_db_sync && !isAbandonedSetup(record) ? { ...overlay, ...record.pending } : overlay;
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
