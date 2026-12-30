import { clearPosSession, readPosSession, savePosSession } from "@/lib/auth/pos-session";
import type { PosUser } from "@/lib/auth/pos-user";
import { clearSessionCache } from "@/lib/cache/session-cache";
import { authenticatePosUser } from "@/lib/data/pos-users";
import { isInstanceWorker } from "@/lib/instance";
import { clearCachedShells } from "@/lib/offline-db";
import { createClient } from "@/lib/supabase/client";

export async function signIn(
  username: string,
  password: string,
): Promise<{ ok: true; user: PosUser } | { ok: false; error: string }> {
  const result = await authenticatePosUser(createClient(), username, password);
  if (!result.ok) {
    return result;
  }
  if (readPosSession()?.user.id !== result.session.user.id) {
    clearSessionCache();
    await clearCachedShells();
  }
  await savePosSession(result.session);
  return { ok: true, user: result.session.user };
}

export async function signOut(): Promise<void> {
  if (readPosSession()?.token && navigator.onLine) {
    const { error } = await createClient()
      .rpc("end_pos_session")
      .abortSignal(AbortSignal.timeout(3000));
    if (error) {
      console.warn("end_pos_session failed", error.code || "network");
    }
  }
  await clearPosSession();
  const worker = navigator.serviceWorker?.controller;
  if (isInstanceWorker(worker)) {
    worker.postMessage({ type: "CLEAR_SHELLS" });
  }
}

/** A full page load drops routes prefetched for the previous account. */
export async function signOutAndLeave(): Promise<void> {
  await signOut();
  window.location.replace("/login");
}
