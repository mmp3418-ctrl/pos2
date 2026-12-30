"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";

import { SessionLockOverlay } from "@/components/auth/SessionLockOverlay";
import {
  HardwareTestPanel,
  HardwareTestTrigger,
} from "@/components/hardware/HardwareTestPanel";
import { DisabledModuleView, ForbiddenModuleView } from "@/components/layout/DisabledModuleView";
import { LowStockBanner } from "@/components/layout/LowStockBanner";
import { SettingsSyncBanner } from "@/components/layout/SettingsSyncBanner";
import { Sidebar } from "@/components/layout/Sidebar";
import { Topbar } from "@/components/layout/Topbar";
import { canAccessPath, homePathFor } from "@/lib/auth/pos-user";
import type { DashboardSession } from "@/lib/auth/session";
import { DASHBOARD_ROUTES } from "@/lib/navigation/routes";
import { enabledRoutesOf, isPathEnabled } from "@/lib/settings/enabled-routes";
import { useAppSync } from "@/providers/AppSyncProvider";

export function DashboardChrome({
  session: initialSession,
  children,
}: {
  session: DashboardSession;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { profile, storeSettings, activeShift } = useAppSync();
  const session: DashboardSession =
    profile.id && storeSettings.store_name
      ? {
          profile,
          store: {
            store_name: storeSettings.store_name,
            logo_url: storeSettings.logo_url,
            currency_code: storeSettings.currency_code,
          },
          activeShift,
        }
      : initialSession;
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isHardwareTestOpen, setIsHardwareTestOpen] = useState(false);
  const routes = enabledRoutesOf(storeSettings.enabled_routes);
  const routeEnabled = isPathEnabled(pathname, routes);
  const routeAllowed = !profile.id || canAccessPath(profile, pathname);

  useEffect(() => {
    for (const href of DASHBOARD_ROUTES) {
      router.prefetch(href, { kind: "full" });
    }
  }, [router]);

  return (
    <div className="flex min-h-dvh overflow-x-clip bg-background text-sm text-zinc-900">
      <Sidebar
        role={session.profile.role}
        store={session.store}
        isMobileOpen={isMobileNavOpen}
        onClose={() => setIsMobileNavOpen(false)}
        footer={
          <HardwareTestTrigger
            onOpen={() => {
              setIsMobileNavOpen(false);
              setIsHardwareTestOpen(true);
            }}
          />
        }
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar session={session} onOpenMenu={() => setIsMobileNavOpen(true)} />
        <main className="app-main min-w-0 flex-1 p-4 pb-[max(2rem,env(safe-area-inset-bottom))] sm:p-6 lg:px-8">
          <SettingsSyncBanner />
          <LowStockBanner />
          {!routeAllowed ? (
            <ForbiddenModuleView homePath={homePathFor(profile, routes)} />
          ) : routeEnabled ? (
            children
          ) : (
            <DisabledModuleView canOpenSettings={canAccessPath(profile, "/settings")} />
          )}
        </main>
      </div>
      <HardwareTestPanel
        open={isHardwareTestOpen}
        onClose={() => setIsHardwareTestOpen(false)}
      />
      <SessionLockOverlay username={profile.username} />
    </div>
  );
}
