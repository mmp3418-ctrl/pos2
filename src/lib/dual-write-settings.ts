import { signIn } from "@/lib/auth/pos-auth";
import { readPosSession } from "@/lib/auth/pos-session";
import { asRecord, cleanFullName, normalizeUsername } from "@/lib/auth/pos-user";
import { readModuleCache, readShellCache, writeModuleCache, writeShellCache } from "@/lib/cache/session-cache";
import {
  mapSettingsRow,
  readSettingsRow,
  validateStoreSettings,
  type LiveStoreSettings,
  type StoreSettingsUpdate,
} from "@/lib/data/settings";
import {
  hydrateLocalSettings,
  isAbandonedSetup,
  mergeRemoteSettings,
  toSettingsPayload,
  writeLocalSettings,
  type LocalSessionSnapshot,
  type LocalSettingsRecord,
  type SettingsPatch,
} from "@/lib/settings/local-store";
import { markLocalSetupFlag } from "@/lib/setup/state";
import { createClient } from "@/lib/supabase/client";
import { emitSyncEvent } from "@/lib/sync/bus";
import { uploadStoreLogo } from "@/lib/uploads/upload-logo";
import type { Json } from "@/types/database";

export const DUAL_WRITE_SUCCESS = "تم الحفظ في الجهاز وقاعدة البيانات بنجاح";
export const DUAL_WRITE_RETRY_MS = 30_000;
const RPC_TIMEOUT_MS = 15_000;

export type DualWriteAdmin = { username: string; password: string; full_name: string };

export type DualWriteResult =
  | { status: "both" }
  | { status: "local_only"; dbError: string; adminPending: boolean }
  | { status: "db_only"; localError: string }
  | { status: "failed"; error: string; adminPending: boolean };

// The database client puts a stack trace in the details of these failures.
const NETWORK_FAILURE = /failed to fetch|networkerror|network request failed|fetch failed|load failed|timeouterror|aborterror/i;
const NETWORK_FAILURE_TEXT = "لا يوجد اتصال بالخادم، وستُعاد المحاولة تلقائيًا";

export function localOnlyMessage(dbError: string): string {
  const reason = NETWORK_FAILURE.test(dbError) ? NETWORK_FAILURE_TEXT : dbError;
  return `تم الحفظ في الجهاز؛ تعذر الحفظ في قاعدة البيانات: ${reason}`;
}

export function describeDualWrite(result: DualWriteResult): { error?: string; success?: string } {
  switch (result.status) {
    case "both":
      return { success: DUAL_WRITE_SUCCESS };
    case "local_only":
      return { error: localOnlyMessage(result.dbError) };
    case "db_only":
      return { error: `تم الحفظ في قاعدة البيانات؛ تعذر الحفظ في الجهاز: ${result.localError}` };
    default:
      return { error: result.error };
  }
}

function errorText(cause: unknown): string {
  const record = asRecord(cause);
  const message = cause instanceof Error ? cause.message : record?.message;
  if (typeof message === "string" && message.trim()) {
    if (!record?.code && NETWORK_FAILURE.test(message)) {
      return NETWORK_FAILURE_TEXT;
    }
    const details = typeof record?.details === "string" && record.details ? ` (${record.details})` : "";
    return `${message}${details}`;
  }
  return typeof cause === "string" && cause ? cause : JSON.stringify(cause) ?? "unknown error";
}

function envelopeError(data: unknown): string {
  const body = asRecord(data);
  const message = body?.error ?? body?.message;
  return typeof message === "string" && message ? message : `unexpected response: ${JSON.stringify(data)}`;
}

// Saves and retries run one at a time so an older write cannot land last.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

// The password of an admin that could not be created stays in memory only.
let pendingAdmin: { admin: DualWriteAdmin; attempted: boolean } | null = null;

async function createAdmin(entry: { admin: DualWriteAdmin; attempted: boolean }): Promise<void> {
  const supabase = createClient();
  const { admin } = entry;
  const username = normalizeUsername(admin.username);

  // An interrupted earlier attempt may have created the account.
  if (entry.attempted && (await signIn(username, admin.password)).ok) {
    return;
  }

  entry.attempted = true;
  const { data, error } = await supabase
    .rpc("create_pos_user", {
      p_username: username,
      p_password: admin.password,
      p_full_name: cleanFullName(admin.full_name),
      p_role: "admin",
      p_permissions: null,
    })
    .abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
  if (error) {
    throw new Error(errorText(error));
  }
  if (asRecord(data)?.ok !== true) {
    entry.attempted = false;
    throw new Error(envelopeError(data));
  }

  const signedIn = await signIn(username, admin.password);
  if (!signedIn.ok) {
    throw new Error(signedIn.error);
  }
}

async function upsertSettings(patch: SettingsPatch): Promise<void> {
  const supabase = createClient();
  const { data, error } = await supabase
    .rpc("upsert_store_settings_sync", { p_payload: toSettingsPayload(patch) as Json })
    .abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
  if (error) {
    throw new Error(errorText(error));
  }
  const body = asRecord(Array.isArray(data) ? data[0] : data);
  if (data === false || body?.ok === false || body?.success === false || (body?.error && body.ok !== true)) {
    throw new Error(envelopeError(body ?? data));
  }
}

// A logo chosen during onboarding is uploaded once the admin session exists.
let pendingLogo: File | null = null;
let uploadedLogo: string | null = null;

async function writeDatabase(patch: SettingsPatch): Promise<void> {
  if (pendingAdmin) {
    await createAdmin(pendingAdmin);
    pendingAdmin = null;
  }
  if (pendingLogo) {
    const uploaded = await uploadStoreLogo(createClient(), pendingLogo);
    if (!uploaded.ok) {
      throw new Error(uploaded.error);
    }
    pendingLogo = null;
    uploadedLogo = uploaded.url;
    patch.logo_url = uploaded.url;
  }
  await upsertSettings(patch);
}

function withUploadedLogo(record: LocalSettingsRecord): LocalSettingsRecord {
  if (!uploadedLogo) {
    return record;
  }
  const logo = { logo_url: uploadedLogo };
  uploadedLogo = null;
  return { ...record, settings: { ...record.settings, ...logo }, pending: { ...record.pending, ...logo } };
}

function sessionSnapshot(): LocalSessionSnapshot | null {
  const user = readPosSession()?.user;
  if (user) {
    return { id: user.id, username: user.username, full_name: user.full_name, role: user.role };
  }
  return pendingAdmin
    ? {
        id: null,
        username: normalizeUsername(pendingAdmin.admin.username),
        full_name: cleanFullName(pendingAdmin.admin.full_name),
        role: "admin",
      }
    : null;
}

function refreshCaches(patch: SettingsPatch): void {
  const cached = readModuleCache<SettingsPatch>("settings");
  if (cached) {
    writeModuleCache("settings", { ...cached, ...patch });
  }
  const shell = readShellCache<{ storeSettings?: SettingsPatch }>();
  if (shell?.storeSettings) {
    writeShellCache({ ...shell, storeSettings: { ...shell.storeSettings, ...patch } });
  }
}

async function settle(saved: LocalSettingsRecord, dbError: string | null): Promise<void> {
  const record = withUploadedLogo(saved);
  try {
    await writeLocalSettings({
      ...record,
      pending: dbError === null ? {} : record.pending,
      pending_db_sync: dbError !== null,
      db_error: dbError,
      session: sessionSnapshot() ?? record.session,
      updated_at: new Date().toISOString(),
    });
  } catch (cause) {
    // A stale pending flag only causes the same values to be sent again.
    console.warn("settings sync state not saved", errorText(cause));
  }
}

function compact(settings: StoreSettingsUpdate): SettingsPatch {
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
}

export function saveStoreAndAdminDualWrite({
  settings,
  adminUser,
  logoFile,
}: {
  settings: StoreSettingsUpdate;
  adminUser?: DualWriteAdmin | null;
  logoFile?: File | null;
}): Promise<DualWriteResult> {
  const invalid = validateStoreSettings(settings);
  if (invalid) {
    return Promise.resolve({ status: "failed", error: invalid, adminPending: Boolean(adminUser) });
  }

  return enqueue(async (): Promise<DualWriteResult> => {
    const patch = compact(settings);
    if (adminUser) {
      const same =
        pendingAdmin?.attempted &&
        normalizeUsername(pendingAdmin.admin.username) === normalizeUsername(adminUser.username);
      pendingAdmin = { admin: adminUser, attempted: Boolean(same) };
    } else {
      pendingAdmin = null;
    }
    if (logoFile !== undefined) {
      pendingLogo = logoFile;
    }

    const stored = await hydrateLocalSettings();
    const previous = stored && !adminUser && isAbandonedSetup(stored) ? null : stored;
    const pending = { ...(previous?.pending_db_sync ? previous.pending : {}), ...patch };
    const record: LocalSettingsRecord = {
      settings: { ...previous?.settings, ...patch },
      pending,
      pending_db_sync: true,
      db_error: null,
      setup_completed: patch.setup_completed === true || previous?.setup_completed === true || !adminUser,
      session: sessionSnapshot(),
      updated_at: new Date().toISOString(),
    };

    const writeLocal = async () => {
      const writing = writeLocalSettings(record);
      refreshCaches(patch);
      await writing;
    };

    const [local, db] = await Promise.allSettled([writeLocal(), writeDatabase({ ...pending })]);
    const adminPending = pendingAdmin !== null;
    if (patch.setup_completed === true && !adminPending && (local.status === "fulfilled" || db.status === "fulfilled")) {
      markLocalSetupFlag(true);
    }

    const dbError = db.status === "rejected" ? errorText(db.reason) : null;
    if (dbError !== null) {
      console.warn("settings database write failed", dbError);
    }
    await settle(record, dbError);
    if (!adminUser || !adminPending) {
      emitSyncEvent("settings");
    }

    if (dbError === null) {
      return local.status === "fulfilled"
        ? { status: "both" }
        : { status: "db_only", localError: errorText(local.reason) };
    }
    return local.status === "fulfilled"
      ? { status: "local_only", dbError, adminPending }
      : {
          status: "failed",
          error: `تعذر الحفظ في الجهاز (${errorText(local.reason)}) وفي قاعدة البيانات: ${dbError}`,
          adminPending,
        };
  });
}

/** Reads the settings from the database and brings this device's copy in line. */
export function pullStoreSettings(): Promise<LiveStoreSettings | null> {
  return enqueue(async () => {
    const [row, record] = await Promise.all([readSettingsRow(createClient()), hydrateLocalSettings()]);
    if (!row) {
      return null;
    }
    if (record && !pendingAdmin) {
      const next: LocalSettingsRecord = isAbandonedSetup(record)
        ? { ...record, settings: {}, pending: {}, pending_db_sync: false, db_error: null, session: sessionSnapshot() }
        : { ...record, settings: { ...mergeRemoteSettings(record.settings, row), ...record.pending } };
      if (JSON.stringify(next) !== JSON.stringify(record)) {
        try {
          await writeLocalSettings({ ...next, updated_at: new Date().toISOString() });
        } catch (cause) {
          console.warn("settings copy not refreshed", errorText(cause));
        }
      }
    }
    return mapSettingsRow(row);
  });
}

export function hasPendingLogo(): boolean {
  return pendingLogo !== null;
}

export function discardPendingLogo(): void {
  pendingLogo = null;
}

let flushing: Promise<DualWriteResult | null> | null = null;

/** Sends unsynced changes. Resolves to null when there was nothing to send. */
export function flushPendingSettings(): Promise<DualWriteResult | null> {
  flushing ??= enqueue(async (): Promise<DualWriteResult | null> => {
    const record = await hydrateLocalSettings();
    if (!record?.pending_db_sync) {
      return null;
    }
    // Without a session the changes wait for the admin to finish onboarding.
    if (!pendingAdmin && (!readPosSession() || isAbandonedSetup(record))) {
      return null;
    }

    try {
      await writeDatabase({ ...record.pending });
    } catch (cause) {
      const dbError = errorText(cause);
      if (dbError !== record.db_error || uploadedLogo || record.session?.id === null) {
        await settle(record, dbError);
      }
      return { status: "local_only", dbError, adminPending: pendingAdmin !== null };
    }

    await settle(record, null);
    if (record.pending.setup_completed === true) {
      markLocalSetupFlag(true);
    }
    emitSyncEvent("settings");
    return { status: "both" };
  }).finally(() => {
    flushing = null;
  });
  return flushing;
}
