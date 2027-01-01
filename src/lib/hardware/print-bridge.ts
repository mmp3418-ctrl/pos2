import { instanceScoped } from "@/lib/instance";

export const PRINT_BRIDGE_KEY = instanceScoped("manzuma.print-bridge.v1");

const BRIDGE_TIMEOUT_MS = 2500;

export function isPrintBridgeUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function loadPrintBridgeUrl(): string {
  if (typeof window === "undefined") {
    return "";
  }
  try {
    return window.localStorage.getItem(PRINT_BRIDGE_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function savePrintBridgeUrl(value: string): string {
  const next = value.trim();
  if (typeof window === "undefined") {
    return next;
  }
  if (!next) {
    window.localStorage.removeItem(PRINT_BRIDGE_KEY);
    return "";
  }
  window.localStorage.setItem(PRINT_BRIDGE_KEY, next);
  return next;
}

/** Sends the receipt to a local Windows/ESC-POS print agent. Never opens the browser print dialog. */
export async function sendToPrintBridge(lines: string[], url = loadPrintBridgeUrl()): Promise<boolean> {
  if (!url || !isPrintBridgeUrl(url) || typeof fetch !== "function") {
    return false;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "receipt",
        encoding: "utf-8",
        lines,
        text: lines.join("\n"),
      }),
      signal: controller.signal,
    });
    return response.ok;
  } catch (error) {
    console.warn("print bridge unavailable", error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
