import assert from "node:assert/strict";
import test from "node:test";

import { getSupabasePublicConfig, resolveSupabaseEnv } from "./env";

const URL_A = "https://aaaaaaaaaaaaaaaaaaaa.supabase.co";
const URL_B = "https://bbbbbbbbbbbbbbbbbbbb.supabase.co";
const KEY = "sb_publishable_example_Key-123";

const jwt = (role: string) => `header.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.signature`;
const pair = (url: string, key: string) => ({ NEXT_PUBLIC_SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_ANON_KEY: key });

test("primary variables accept publishable and legacy anon keys", () => {
  for (const key of [KEY, jwt("anon"), "opaque-key", "a.%%%.c"]) {
    assert.deepEqual(resolveSupabaseEnv(pair(URL_A, key)), { vars: pair(URL_A, key), missing: [] });
  }
});

test("primary variables win over fallbacks", () => {
  const env = { ...pair(URL_A, KEY), SUPABASE_URL: URL_B, SUPABASE_ANON_KEY: "other", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "other" };
  assert.deepEqual(resolveSupabaseEnv(env).vars, pair(URL_A, KEY));
});

test("fallbacks fill in missing or blank primary variables", () => {
  assert.deepEqual(resolveSupabaseEnv({ SUPABASE_URL: URL_B, SUPABASE_ANON_KEY: KEY }).vars, pair(URL_B, KEY));
  const mixed = { ...pair(URL_A, "  "), NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: KEY, SUPABASE_ANON_KEY: "other" };
  assert.deepEqual(resolveSupabaseEnv(mixed).vars, pair(URL_A, KEY));
});

test("whitespace, wrapping quotes and trailing slashes are removed", () => {
  assert.deepEqual(resolveSupabaseEnv(pair(` "${URL_A}/" `, `'${KEY}'\n`)).vars, pair(URL_A, KEY));
});

test("missing variables are reported by name", () => {
  assert.deepEqual(resolveSupabaseEnv({}), {
    vars: pair("", ""),
    missing: ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"],
  });
  assert.deepEqual(resolveSupabaseEnv(pair(URL_A, "")).missing, ["NEXT_PUBLIC_SUPABASE_ANON_KEY"]);
});

test("secret keys are refused without echoing them", () => {
  for (const key of ["sb_secret_example", jwt("service_role")]) {
    assert.throws(
      () => resolveSupabaseEnv({ SUPABASE_URL: URL_A, SUPABASE_ANON_KEY: key }),
      (error: Error) => error.message.includes("SUPABASE_ANON_KEY") && !error.message.includes(key),
    );
  }
});

test("runtime lookup returns the config only when both values exist", (t) => {
  const saved = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(pair("", ""))) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  Object.assign(process.env, pair(URL_A, KEY));
  assert.deepEqual(getSupabasePublicConfig(), { url: URL_A, anonKey: KEY });
  Object.assign(process.env, pair(URL_A, ""));
  assert.equal(getSupabasePublicConfig(), null);
});
