import { readPosSession } from "@/lib/auth/pos-session";
import { parsePosUser, type PosUser } from "@/lib/auth/pos-user";
import type { AppDb } from "@/lib/data/db";
import { loadLiveShift, type LiveShift } from "@/lib/data/shifts";
import {
  loadStoreSettings,
  type LiveStoreSettings,
} from "@/lib/data/settings";
import { syncPosUsers } from "@/lib/sync/pos-users-sync";

export type LiveProfile = PosUser;

/**
 * Refreshes the signed-in user. A failed lookup keeps the stored session;
 * a user missing from a successful lookup is treated as inactive.
 */
export async function loadLiveProfile(db: AppDb, userId: string): Promise<LiveProfile | null> {
  const stored = readPosSession()?.user;
  if (!stored || stored.id !== userId) {
    return null;
  }

  const result = await syncPosUsers(db);
  if (!result.ok) {
    return stored;
  }

  const fresh = parsePosUser(result.users.find((user) => user.id === userId));
  return fresh ?? { ...stored, is_active: false };
}

export async function loadLiveShellState(
  db: AppDb,
  userId: string,
): Promise<{
  profile: LiveProfile | null;
  storeSettings: LiveStoreSettings;
  activeShift: LiveShift | null;
}> {
  const [profile, storeSettings] = await Promise.all([
    loadLiveProfile(db, userId),
    loadStoreSettings(db),
  ]);

  const activeShift = profile?.is_active
    ? await loadLiveShift(
        db,
        profile.id,
        storeSettings.currency_code,
        storeSettings.locale,
      )
    : null;

  return { profile, storeSettings, activeShift };
}
