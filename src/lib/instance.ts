const MAX_PART_LENGTH = 64;
const UNCONFIGURED_KEY = "unconfigured";
// Keeps this deployment's storage stable when a host omits NEXT_PUBLIC_INSTANCE_ID.
const KNOWN_INSTANCES: Record<string, string> = { jwhehoomjecqjkmoskbt: "pos2_jwhehoomjecqjkmoskbt" };

const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();

/** FNV-1a, enough to tell apart inputs that sanitize to the same text. */
function fingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Keys end up in cookie names and an inline script, so only [a-z0-9_-] survive. */
function sanitize(value: string): string {
  if (!value) {
    return "";
  }
  const clean = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_PART_LENGTH);
  return clean === value ? clean : `${clean || "id"}-${fingerprint(value)}`;
}

function projectRef(supabaseUrl: string): string {
  if (!supabaseUrl) {
    return "";
  }
  let url: URL;
  try {
    url = new URL(supabaseUrl);
  } catch {
    return sanitize(`url-${supabaseUrl}`);
  }
  const hosted = /^([a-z0-9]+)\.supabase\.co$/.exec(url.hostname);
  if (hosted && !url.port) {
    return hosted[1];
  }
  return sanitize(`${url.host}${url.pathname.replace(/\/+$/, "")}`);
}

/**
 * Both inputs shape the key, so reusing an instance id with another
 * Supabase project still yields separate storage.
 */
export function deriveInstanceKey(supabaseUrl?: string | null, instanceId?: string | null): string {
  const project = projectRef(unquote(supabaseUrl ?? ""));
  const id = sanitize(unquote(instanceId ?? "")) || (Object.hasOwn(KNOWN_INSTANCES, project) ? KNOWN_INSTANCES[project] : "");
  if (!id || !project) {
    return id || project || UNCONFIGURED_KEY;
  }
  return id === project || id.endsWith(`_${project}`) ? id : `${id}_${project}`;
}

export const instanceKey = deriveInstanceKey(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_INSTANCE_ID,
);

const INSTANCE_PREFIX = `${instanceKey}:`;

/** Namespaces an IndexedDB, web storage, cache, channel or lock name. */
export function instanceScoped(name: string): string {
  return name.startsWith(INSTANCE_PREFIX) ? name : `${INSTANCE_PREFIX}${name}`;
}

export function instanceCookie(name: string): string {
  return `${instanceKey}.${name}`;
}

export function isInstanceScoped(name: string): boolean {
  return name.startsWith(INSTANCE_PREFIX);
}

/** Removes this deployment's entries and leaves other deployments' entries alone. */
export function clearInstanceStorage(storage: Storage): void {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isInstanceScoped(key)) {
      keys.push(key);
    }
  }
  for (const key of keys) {
    storage.removeItem(key);
  }
}

const PRESERVED_INSTANCE_KEYS = [
  "manzuma.store-settings.v1",
  "manzuma.store-overrides.v1",
  "manzuma.setup-completed.v1",
  "manzuma.hardware.v1",
  "manzuma.print-bridge.v1",
  "manzuma.enabled-routes.v1",
  "manzuma.enabled-routes.override.v1",
  "manzuma.theme.v1",
  "manzuma.theme.override.v1",
  "manzuma.color-mode.v1",
  "manzuma.store-color-mode.v1",
  "manzuma.session-lock-minutes.v1",
  "manzuma.durable.settings.v1",
].map((name) => instanceScoped(name));

/** Clears operational device caches while keeping store identity and printer settings. */
export function clearOperationalInstanceStorage(storage: Storage): void {
  const keep = new Set(PRESERVED_INSTANCE_KEYS);
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isInstanceScoped(key) && !keep.has(key)) {
      keys.push(key);
    }
  }
  for (const key of keys) {
    storage.removeItem(key);
  }
}

/** public/sw.js is static, so it learns the key from its own URL. */
export const SERVICE_WORKER_URL = `/sw.js?instance=${encodeURIComponent(instanceKey)}`;

export function isInstanceWorker(worker: ServiceWorker | null | undefined): worker is ServiceWorker {
  return worker ? new URL(worker.scriptURL).searchParams.get("instance") === instanceKey : false;
}
