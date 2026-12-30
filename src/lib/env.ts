export type SupabasePublicConfig = {
  url: string;
  anonKey: string;
};

type EnvSource = Record<string, string | undefined>;

const URL_VARS = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL"] as const;
const KEY_VARS = [
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_ANON_KEY",
] as const;

/** Hosting dashboards keep quotes that .env files would strip. */
function clean(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);
  return quoted ? quoted[2].trim() : trimmed;
}

function cleanUrl(value: string | undefined): string {
  return clean(value).replace(/\/+$/, "");
}

function firstSet(env: EnvSource, names: readonly string[]): { name: string; value: string } | null {
  for (const name of names) {
    const value = clean(env[name]);
    if (value) {
      return { name, value };
    }
  }
  return null;
}

/** Any other format, including sb_publishable_ and legacy anon keys, is left to Supabase to judge. */
function isSecretKey(key: string): boolean {
  if (key.startsWith("sb_secret_")) {
    return true;
  }
  const payload = key.split(".")[1];
  if (!payload) {
    return false;
  }
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { role?: unknown } | null;
    return claims?.role === "service_role";
  } catch {
    return false;
  }
}

/**
 * Runs in next.config.ts. Fallbacks without the NEXT_PUBLIC_ prefix are
 * resolved here so the browser bundle receives them under the primary names.
 */
export function resolveSupabaseEnv(env: EnvSource): {
  vars: { NEXT_PUBLIC_SUPABASE_URL: string; NEXT_PUBLIC_SUPABASE_ANON_KEY: string };
  missing: string[];
} {
  const url = firstSet(env, URL_VARS);
  const key = firstSet(env, KEY_VARS);
  if (key && isSecretKey(key.value)) {
    throw new Error(
      `${key.name} holds a secret Supabase key, which must not reach the browser. Use the publishable or anon key.`,
    );
  }
  return {
    vars: {
      NEXT_PUBLIC_SUPABASE_URL: cleanUrl(url?.value),
      NEXT_PUBLIC_SUPABASE_ANON_KEY: key?.value ?? "",
    },
    missing: [...(url ? [] : [URL_VARS[0]]), ...(key ? [] : [KEY_VARS[0]])],
  };
}

export function getSupabasePublicConfig(): SupabasePublicConfig | null {
  const url = cleanUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const anonKey = clean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);

  if (!url || !anonKey) {
    return null;
  }

  return { url, anonKey };
}

export function requireSupabasePublicConfig(): SupabasePublicConfig {
  const config = getSupabasePublicConfig();

  if (!config) {
    throw new Error(
      "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY. Copy .env.example to .env.local and add your project values.",
    );
  }

  return config;
}
