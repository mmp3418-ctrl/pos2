"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

import { readPosSession } from "@/lib/auth/pos-session";
import { canAccessPath } from "@/lib/auth/pos-user";
import { DASHBOARD_ROUTES } from "@/lib/navigation/routes";

const REWARM_MS = 10 * 60_000;
let warmed: { user: string; at: number } | null = null;

async function activeWorker(): Promise<ServiceWorker | null> {
  const registration = await navigator.serviceWorker.ready;
  return registration.active ?? navigator.serviceWorker.controller;
}

async function warmAppShell(): Promise<void> {
  if (!navigator.onLine) {
    return;
  }
  const worker = await activeWorker();
  const user = readPosSession()?.user;
  if (user && (warmed?.user !== user.id || Date.now() - warmed.at > REWARM_MS)) {
    warmed = { user: user.id, at: Date.now() };
    worker?.postMessage({ type: "CACHE_SHELLS", urls: DASHBOARD_ROUTES.filter((route) => canAccessPath(user, route)) });
    // Charts load on demand, so fetch them while online.
    await Promise.all([import("@/components/dashboard/RevenueChart"), import("@/components/dashboard/CategoryDonut")]);
  }
  // Files loaded before the worker took control bypassed its cache.
  const assets = performance
    .getEntriesByType("resource")
    .map((entry) => entry.name)
    .filter((name) => name.includes("/_next/static/"));
  worker?.postMessage({ type: "CACHE_ASSETS", urls: assets });
}

function warm(): void {
  warmAppShell().catch((error: unknown) => console.warn("caching the app for offline use failed", error));
}

export function ServiceWorkerRegister() {
  const pathname = usePathname();

  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      return;
    }
    navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch((error: unknown) => console.warn("service worker registration failed", error));
    window.addEventListener("online", warm);
    return () => window.removeEventListener("online", warm);
  }, []);

  // Runs again after sign-in, when protected pages become reachable.
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      warm();
    }
  }, [pathname]);

  return null;
}
