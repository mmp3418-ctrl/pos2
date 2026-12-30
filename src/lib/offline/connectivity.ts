import { getSupabasePublicConfig } from "@/lib/env";

export const CONNECTIVITY_EVENT = "manzuma.connectivity.changed";

export type ConnectivityState = {
  online: boolean;
  checkedAt: number;
};

let lastState: ConnectivityState = {
  online: typeof navigator === "undefined" ? true : navigator.onLine,
  checkedAt: 0,
};

function notify(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(new Event(CONNECTIVITY_EVENT));
}

export function getConnectivityState(): ConnectivityState {
  return lastState;
}

export function isBrowserOffline(): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  return lastState.online === false;
}

/** Records what an ordinary request learned about the connection. */
export function reportConnectivity(online: boolean): void {
  const changed = lastState.online !== online;
  lastState = { online, checkedAt: Date.now() };
  if (changed) {
    notify();
  }
}

export async function pingSupabaseReachability(): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    lastState = { online: false, checkedAt: Date.now() };
    notify();
    return false;
  }

  const config = getSupabasePublicConfig();
  if (!config) {
    lastState = { online: false, checkedAt: Date.now() };
    notify();
    return false;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 4000);

  try {
    const response = await fetch(
      `${config.url}/rest/v1/store_settings?select=id&limit=1`,
      {
        method: "GET",
        headers: {
          apikey: config.anonKey,
          Authorization: `Bearer ${config.anonKey}`,
        },
        signal: controller.signal,
        cache: "no-store",
      },
    );
    const online = response.status > 0 && response.status < 500;
    lastState = { online, checkedAt: Date.now() };
    notify();
    return online;
  } catch {
    lastState = { online: false, checkedAt: Date.now() };
    notify();
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}
