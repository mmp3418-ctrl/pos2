import { asRecord } from "@/lib/auth/pos-user";
import type { AppDb } from "@/lib/data/db";
import { fetchSettingsRow } from "@/lib/settings/canonical-row";
import { parseHasUsers, resolveStoreConfigured, type RemoteSetupState } from "@/lib/setup/access";
import { parseSetupFlag } from "@/lib/setup/state";

type RpcError = { code?: string; message?: string };

/** Network failures and timeouts carry no database error code. */
function isUnreachable(error: RpcError | null): boolean {
  return Boolean(error && !error.code);
}

async function readHasUsers(db: AppDb, timeoutMs: number): Promise<boolean | null> {
  const { data, error } = await db.rpc("has_pos_users").abortSignal(AbortSignal.timeout(timeoutMs));
  const answer = error ? null : parseHasUsers(data);
  if (answer !== null || isUnreachable(error)) {
    return answer;
  }

  // Databases without has_pos_users still answer through the user list.
  const listed = await db.rpc("list_pos_users").abortSignal(AbortSignal.timeout(timeoutMs));
  if (listed.error) {
    console.warn("pos users check failed", listed.error.code || "network");
    return null;
  }
  const rows = listed.data === null ? [] : Array.isArray(listed.data) ? listed.data : asRecord(listed.data)?.users;
  return Array.isArray(rows) ? rows.length > 0 : null;
}

async function readSetupCompleted(db: AppDb, timeoutMs: number): Promise<boolean | null> {
  const { data, error } = await fetchSettingsRow(db, "setup_completed", {
    signal: AbortSignal.timeout(timeoutMs),
    retry: false,
  });
  const stored = error ? null : parseSetupFlag(data?.setup_completed);
  if (stored !== null || isUnreachable(error)) {
    return stored;
  }

  // Row security can hide store_settings before sign-in.
  const status = await db.rpc("get_setup_status").abortSignal(AbortSignal.timeout(timeoutMs));
  return status.error ? null : parseSetupFlag(asRecord(status.data)?.setup_completed);
}

export async function readRemoteSetupState(db: AppDb, timeoutMs = 5000): Promise<RemoteSetupState> {
  const settle = (reading: Promise<boolean | null>) =>
    reading.catch((cause: unknown) => {
      console.warn("setup status unavailable", cause instanceof Error ? cause.name : "unknown");
      return null;
    });
  const [hasUsers, setupCompleted] = await Promise.all([
    settle(readHasUsers(db, timeoutMs)),
    settle(readSetupCompleted(db, timeoutMs)),
  ]);
  return { hasUsers, setupCompleted };
}

/** Returns null when the database cannot tell whether the store is in use. */
export async function readRemoteConfigured(db: AppDb, timeoutMs?: number): Promise<boolean | null> {
  return resolveStoreConfigured(await readRemoteSetupState(db, timeoutMs));
}
