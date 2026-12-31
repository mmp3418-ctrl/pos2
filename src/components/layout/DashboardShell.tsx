"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { DashboardChrome } from "@/components/layout/dashboard-chrome";
import { signOutAndLeave } from "@/lib/auth/pos-auth";
import { restorePosSession } from "@/lib/auth/pos-session";
import { DEFAULT_CASHIER_PERMISSIONS } from "@/lib/auth/pos-user";
import type { DashboardSession } from "@/lib/auth/session";
import {
  readShellCache,
  readShellCookieFromDocument,
  subscribeSessionCache,
  writeShellCache,
} from "@/lib/cache/session-cache";
import { idbGet, IDB_KEYS } from "@/lib/cache/idb";
import { loadLiveShellState } from "@/lib/data/session";
import type { LiveProfile } from "@/lib/data/session";
import {
  DEFAULT_STORE_SETTINGS,
  loadSavedSettings,
  preferSavedSettings,
  type LiveStoreSettings,
} from "@/lib/data/settings";
import type { LiveShift } from "@/lib/data/shifts";
import { createClient } from "@/lib/supabase/client";
import { AppSyncProvider } from "@/providers/AppSyncProvider";
import { HardwareProvider } from "@/providers/HardwareProvider";
import { OfflineSyncProvider } from "@/providers/OfflineSyncProvider";

type ShellState = {
  storeSettings: LiveStoreSettings;
  profile: LiveProfile;
  activeShift: LiveShift | null;
};

const FALLBACK_SHELL: ShellState = {
  storeSettings: {
    ...DEFAULT_STORE_SETTINGS,
    store_name: "",
  },
  profile: {
    id: "",
    full_name: null,
    username: "",
    role: "cashier",
    is_active: true,
    permissions: DEFAULT_CASHIER_PERMISSIONS,
  },
  activeShift: null,
};

function toSession(state: ShellState): DashboardSession {
  return {
    profile: {
      id: state.profile.id,
      full_name: state.profile.full_name,
      role: state.profile.role,
      is_active: state.profile.is_active,
    },
    store: {
      store_name: state.storeSettings.store_name,
      logo_url: state.storeSettings.logo_url,
      currency_code: state.storeSettings.currency_code,
    },
    activeShift: state.activeShift
      ? {
          id: state.activeShift.id,
          opened_at: state.activeShift.opened_at,
          status: state.activeShift.status,
        }
      : null,
  };
}

function asShellState(value: unknown): ShellState | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const shell = value as Partial<ShellState>;
  if (!shell.profile?.id || !shell.storeSettings) {
    return null;
  }

  return shell as ShellState;
}

function getCachedShell(): ShellState | null {
  return (
    asShellState(readShellCache<ShellState>()) ??
    asShellState(readShellCookieFromDocument())
  );
}

export function DashboardShell({
  children,
  initialShell = null,
}: {
  children: React.ReactNode;
  initialShell?: ShellState | null;
}) {
  const cached = useSyncExternalStore(
    subscribeSessionCache,
    getCachedShell,
    () => initialShell,
  );
  const [live, setLive] = useState<ShellState | null>(null);
  const shell = live ?? cached ?? initialShell ?? FALLBACK_SHELL;

  useEffect(() => {
    let cancelled = false;

    async function hydrate() {
      const stored = await restorePosSession();
      if (cancelled) {
        return;
      }
      if (!stored) {
        await signOutAndLeave();
        return;
      }

      const cachedShell = getCachedShell() ?? asShellState(await idbGet(IDB_KEYS.shell));
      const saved = await loadSavedSettings();
      if (cancelled) {
        return;
      }
      const cachedSettings = cachedShell?.storeSettings;
      const storeSettings = saved ?? (cachedSettings?.store_name ? cachedSettings : FALLBACK_SHELL.storeSettings);
      const restored: ShellState =
        cachedShell?.profile.id === stored.user.id
          ? { ...cachedShell, storeSettings, profile: stored.user }
          : { ...FALLBACK_SHELL, storeSettings, profile: stored.user };
      writeShellCache(restored);
      setLive((current) => current ?? restored);

      try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          return;
        }

        const nextLive = await loadLiveShellState(createClient(), stored.user.id);
        if (cancelled) {
          return;
        }

        if (!nextLive.profile) {
          return;
        }

        if (!nextLive.profile.is_active) {
          await signOutAndLeave();
          return;
        }

        const next: ShellState = {
          storeSettings: preferSavedSettings(restored.storeSettings, nextLive.storeSettings),
          profile: nextLive.profile,
          activeShift: nextLive.activeShift,
        };
        setLive(next);
        writeShellCache(next);
      } catch {
        // Keep the last cached shell when the network is unavailable.
      }
    }

    void hydrate();

    return () => {
      cancelled = true;
    };
  }, []);

  const session = useMemo(() => toSession(shell), [shell]);

  return (
    <AppSyncProvider
      key={shell.profile.id || "pending"}
      initialStoreSettings={shell.storeSettings}
      initialProfile={shell.profile}
      initialShift={shell.activeShift}
    >
      <HardwareProvider>
        <OfflineSyncProvider>
          <DashboardChrome session={session}>{children}</DashboardChrome>
        </OfflineSyncProvider>
      </HardwareProvider>
    </AppSyncProvider>
  );
}
