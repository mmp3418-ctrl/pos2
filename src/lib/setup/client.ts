import { signOut } from "@/lib/auth/pos-auth";
import { readPosSession } from "@/lib/auth/pos-session";
import { clearSessionCache, wipeSessionCache } from "@/lib/cache/session-cache";
import { isMissingFunction } from "@/lib/data/pos-users";
import { saveStoreAndAdminDualWrite } from "@/lib/dual-write-settings";
import { clearHardwareLog } from "@/lib/hardware/storage";
import { clearOperationalInstanceStorage, isInstanceScoped } from "@/lib/instance";
import { clearCachedShells, clearOperationalOfflineData } from "@/lib/offline-db";
import { clearReplicas } from "@/lib/offline/durable/replicas";
import { hydrateLocalSettings, writeLocalSettings } from "@/lib/settings/local-store";
import { ensureOnline } from "@/lib/offline/connectivity";
import type { SetupAccess } from "@/lib/setup/access";
import type { ResetResponse, SetupResult } from "@/lib/setup/contract";
import { checkStoreConfigured } from "@/lib/setup/guard";
import { readRemoteConfigured } from "@/lib/setup/remote";
import { markLocalSetupFlag } from "@/lib/setup/state";
import {
  RESET_CONFIRMATION,
  isResetConfirmed,
  type AdminSetupValues,
  type StoreSetupValues,
} from "@/lib/setup/validation";
import { createClient } from "@/lib/supabase/client";
import { validateLogoFile } from "@/lib/uploads/logo";

export async function fetchSetupStatus(): Promise<SetupAccess> {
  await ensureOnline();
  const { configured, remote } = await checkStoreConfigured();
  if (configured === true) {
    return "done";
  }
  if (!remote) {
    throw new Error("تعذر الاتصال بالخادم. تحقق من الشبكة ثم أعد المحاولة.");
  }
  // The store has no users, so any session left on this device is void.
  if (readPosSession()) {
    await signOut();
  }
  return "create";
}

export async function submitSetup(
  values: StoreSetupValues,
  admin: AdminSetupValues,
  logo: File | null,
): Promise<SetupResult> {
  try {
    // Another device may have finished setup while this form was open.
    if ((await ensureOnline()) && (await readRemoteConfigured(createClient())) === true) {
      return { ok: false, error: "تم إعداد المنظومة من جهاز آخر.", step: "done" };
    }

    if (logo) {
      const check = await validateLogoFile(logo);
      if (!check.ok) {
        return { ok: false, error: check.error, step: "logo" };
      }
    }

    clearSessionCache();
    await clearCachedShells();
    const saved = await saveStoreAndAdminDualWrite({
      settings: { ...values, ...(logo ? {} : { logo_url: null }), setup_completed: true },
      adminUser: admin,
      logoFile: logo,
    });
    return saved.status === "failed" ? { ok: false, error: saved.error, step: null } : { ok: true, saved };
  } catch (cause) {
    console.warn("setup submit failed", cause);
    return {
      ok: false,
      error: cause instanceof Error && /[\u0600-\u06FF]/.test(cause.message) ? cause.message : "تعذر إكمال الإعداد. أعد المحاولة.",
      step: null,
    };
  }
}

async function callResetRpc(
  name: "reset_pos2_full_except_brand" | "reset_pos_operational_data" | "reset_system",
  args?: Record<string, unknown>,
): Promise<{ missing: boolean; error: { code?: string; message?: string } | null }> {
  const client = createClient();
  const request = args
    ? client.rpc(name, args as never)
    : client.rpc(name);
  const { error } = await request.abortSignal(AbortSignal.timeout(60_000));
  return { missing: isMissingFunction(error), error };
}

export async function requestSystemReset(
  confirmation: string,
  keepProfiles = true,
): Promise<ResetResponse> {
  if (!isResetConfirmed(confirmation)) {
    return { ok: false, error: `اكتب «${RESET_CONFIRMATION}» للتأكيد.` };
  }
  if (readPosSession()?.user.role !== "admin") {
    return { ok: false, error: "هذه العملية متاحة للمدير فقط." };
  }

  if (!(await ensureOnline())) {
    return { ok: false, error: "تصفير المنظومة يحتاج اتصالًا بالإنترنت." };
  }

  const branded = await callResetRpc("reset_pos2_full_except_brand");
  if (!branded.error) {
    return { ok: true };
  }
  if (branded.missing || /argument|parameter|p_confirmation/i.test(branded.error.message ?? "")) {
    const confirmed = await callResetRpc("reset_pos2_full_except_brand", { p_confirmation: RESET_CONFIRMATION });
    if (!confirmed.error) {
      return { ok: true };
    }
    if (!confirmed.missing) {
      if (!confirmed.error.code) {
        throw new Error("reset request interrupted");
      }
      console.warn("reset_pos2_full_except_brand failed", confirmed.error.code);
      return { ok: false, error: "تعذر تصفير قاعدة البيانات ولم يُحذف أي شيء." };
    }
  } else {
    if (!branded.error.code) {
      throw new Error("reset request interrupted");
    }
    console.warn("reset_pos2_full_except_brand failed", branded.error.code);
    return { ok: false, error: "تعذر تصفير قاعدة البيانات ولم يُحذف أي شيء." };
  }

  const compact = await callResetRpc("reset_pos_operational_data");
  if (!compact.error) {
    return { ok: true };
  }
  if (!compact.missing) {
    if (!compact.error.code) {
      throw new Error("reset request interrupted");
    }
    console.warn("reset_pos_operational_data failed", compact.error.code);
    return { ok: false, error: "تعذر تصفير قاعدة البيانات ولم يُحذف أي شيء." };
  }

  const legacy = await callResetRpc("reset_system", {
    p_confirmation: RESET_CONFIRMATION,
    p_keep_profiles: keepProfiles !== false,
  });
  if (!legacy.error) {
    return { ok: true };
  }
  if (legacy.missing) {
    return {
      ok: false,
      error: "دالة التصفير غير مثبتة في قاعدة البيانات. نفّذ الترحيل 018.",
      code: "migration_missing",
    };
  }
  if (!legacy.error.code) {
    throw new Error("reset request interrupted");
  }
  console.warn("reset_system failed", legacy.error.code);
  return { ok: false, error: "تعذر تصفير قاعدة البيانات ولم يُحذف أي شيء." };
}

/** Clears operational caches and restarts. Store identity and pos_users stay. */
export async function clearOperationalDataAndRestart(): Promise<void> {
  const preserved = await hydrateLocalSettings();
  await signOut();
  wipeSessionCache();
  await clearOperationalOfflineData();
  if (preserved) {
    await writeLocalSettings(preserved);
  }
  await clearReplicas();
  clearHardwareLog();
  clearOperationalInstanceStorage(window.localStorage);
  if ("caches" in window) {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(isInstanceScoped)
        .filter((key) => !key.includes("durable.settings"))
        .map((key) => caches.delete(key)),
    );
  }
  markLocalSetupFlag(true);
  window.location.replace("/login");
}
