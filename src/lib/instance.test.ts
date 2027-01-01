import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { POS_SESSION_COOKIE } from "@/lib/auth/pos-user";
import { COLOR_MODE_STORAGE_KEY, THEME_BOOT_SCRIPT } from "@/lib/settings/theme";

import {
  SERVICE_WORKER_URL,
  clearInstanceStorage,
  clearOperationalInstanceStorage,
  deriveInstanceKey,
  instanceKey,
  instanceScoped,
  isInstanceScoped,
  isInstanceWorker,
} from "./instance";

const URL_A = "https://aaaaaaaaaaaaaaaaaaaa.supabase.co";
const URL_B = "https://bbbbbbbbbbbbbbbbbbbb.supabase.co";

test("instance key is deterministic and ignores URL formatting", () => {
  const key = deriveInstanceKey(URL_A, "shop");
  assert.equal(key, "shop_aaaaaaaaaaaaaaaaaaaa");
  assert.equal(deriveInstanceKey(` ${URL_A}/ `, " shop "), key);
  assert.equal(deriveInstanceKey(URL_A.toUpperCase(), "shop"), key);
});

test("an id that already ends with the project ref is kept as is", () => {
  assert.equal(deriveInstanceKey(URL_A, "shop_aaaaaaaaaaaaaaaaaaaa"), "shop_aaaaaaaaaaaaaaaaaaaa");
});

test("the pos2 project keeps its instance id even when the variable is unset", () => {
  const url = "https://jwhehoomjecqjkmoskbt.supabase.co";
  assert.equal(deriveInstanceKey(url, "pos2_jwhehoomjecqjkmoskbt"), "pos2_jwhehoomjecqjkmoskbt");
  assert.equal(deriveInstanceKey(url, '"pos2_jwhehoomjecqjkmoskbt"'), "pos2_jwhehoomjecqjkmoskbt");
  assert.equal(deriveInstanceKey(url, undefined), "pos2_jwhehoomjecqjkmoskbt");
});

test("changing either input yields a different key", () => {
  const keys = [
    deriveInstanceKey(URL_A, "shop"),
    deriveInstanceKey(URL_B, "shop"),
    deriveInstanceKey(URL_A, "other"),
    deriveInstanceKey(URL_A),
    deriveInstanceKey(URL_B, "shop_aaaaaaaaaaaaaaaaaaaa"),
    deriveInstanceKey(URL_A, "pos_aaaaaaaaaaaaaaaaaaaa"),
  ];
  assert.equal(new Set(keys).size, keys.length);
});

test("missing inputs fall back without throwing", () => {
  assert.equal(deriveInstanceKey(URL_A, "  "), "aaaaaaaaaaaaaaaaaaaa");
  assert.equal(deriveInstanceKey(undefined, "shop"), "shop");
  assert.equal(deriveInstanceKey(null, ""), "unconfigured");
});

test("unsafe or long inputs stay distinct and safe for cookies and scripts", () => {
  const inputs = ['a";</script>', "a b", "a:b", "Shop", "shop", "متجر", "x".repeat(300), "x".repeat(301)];
  const keys = inputs.map((id) => deriveInstanceKey(URL_A, id));
  keys.push(deriveInstanceKey("http://127.0.0.1:54321"), deriveInstanceKey("http://127.0.0.1:54322"));
  keys.push(deriveInstanceKey("not a url"));
  for (const key of keys) {
    assert.match(key, /^[a-z0-9_-]{1,200}$/);
  }
  assert.equal(new Set(keys).size, keys.length);
});

test("storage keys, cookies and the theme boot script carry the key", () => {
  const scoped = instanceScoped("manzuma.theme.v1");
  assert.equal(scoped, `${instanceKey}:manzuma.theme.v1`);
  assert.equal(instanceScoped(scoped), scoped);
  assert.equal(isInstanceScoped(`${instanceKey}x:manzuma.theme.v1`), false);
  assert.ok(isInstanceScoped(COLOR_MODE_STORAGE_KEY));
  assert.ok(THEME_BOOT_SCRIPT.includes(COLOR_MODE_STORAGE_KEY));
  assert.equal(POS_SESSION_COOKIE, `${instanceKey}.manzuma_pos`);
});

test("clearing storage keeps other deployments' entries", () => {
  const data = new Map([
    ["manzuma.theme.v1", "legacy"],
    [instanceScoped("one"), "1"],
    ["elsewhere:manzuma.theme.v1", "other"],
    [instanceScoped("two"), "2"],
  ]);
  const storage = {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => void data.delete(key),
  } as unknown as Storage;
  clearInstanceStorage(storage);
  assert.deepEqual([...data.keys()], ["manzuma.theme.v1", "elsewhere:manzuma.theme.v1"]);
});

test("operational reset keeps store identity and printer settings", () => {
  const data = new Map([
    [instanceScoped("manzuma.store-settings.v1"), "brand"],
    [instanceScoped("manzuma.print-bridge.v1"), "http://127.0.0.1:18181"],
    [instanceScoped("manzuma.hardware.v1"), "printer"],
    [instanceScoped("manzuma.pos.last-receipt.v1"), "sale"],
    [instanceScoped("manzuma.hardware.log.v1"), "log"],
    ["elsewhere:manzuma.theme.v1", "other"],
  ]);
  const storage = {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => void data.delete(key),
  } as unknown as Storage;
  clearOperationalInstanceStorage(storage);
  assert.deepEqual(
    [...data.keys()].sort(),
    [
      "elsewhere:manzuma.theme.v1",
      instanceScoped("manzuma.hardware.v1"),
      instanceScoped("manzuma.print-bridge.v1"),
      instanceScoped("manzuma.store-settings.v1"),
    ].sort(),
  );
});

function loadWorker(path: string, existing: string[]) {
  const names = new Set(existing);
  const handlers = new Map<string, (event: unknown) => void>();
  const calls: string[] = [];
  const href = new URL(path, "https://pos.example").href;
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
    URL,
    self: {
      location: { href, origin: "https://pos.example" },
      skipWaiting: async () => void calls.push("skipWaiting"),
      clients: {
        claim: async () => void calls.push("claim"),
        matchAll: async () => [{ url: "/pos", navigate: async (url: string) => void calls.push(url) }],
      },
      addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    },
    caches: {
      keys: async () => [...names],
      delete: async (name: string) => names.delete(name),
      open: async (name: string) => {
        names.add(name);
        return { keys: async () => [] };
      },
    },
  });
  const dispatch = async (type: string, data?: unknown) => {
    let pending: Promise<unknown> = Promise.resolve();
    handlers.get(type)?.({ data, waitUntil: (work: Promise<unknown>) => (pending = work) });
    await pending;
  };
  return { names, handlers, dispatch, calls };
}

test("service worker only uses and prunes this instance's caches", async () => {
  assert.ok(isInstanceWorker({ scriptURL: `https://pos.example${SERVICE_WORKER_URL}` } as ServiceWorker));
  assert.equal(isInstanceWorker({ scriptURL: "https://pos.example/sw.js" } as ServiceWorker), false);
  assert.equal(isInstanceWorker(null), false);

  const foreign = ["manzuma-shell-v3", "elsewhere:manzuma-shell-v3"];
  const worker = loadWorker(SERVICE_WORKER_URL, [...foreign, instanceScoped("manzuma-shell-v3")]);
  await worker.dispatch("activate");
  await worker.dispatch("message", { type: "CLEAR_SHELLS" });
  assert.deepEqual([...worker.names].slice(0, 2), foreign);
  assert.ok(worker.names.has(instanceScoped("manzuma-shell-v5")));
  assert.ok([...worker.names].slice(2).every((name) => isInstanceScoped(name) && name.endsWith("-v5")));
});

test("service worker without a valid key replaces the old one and serves nothing", async () => {
  for (const path of ["/sw.js", "/sw.js?instance=a:b"]) {
    const worker = loadWorker(path, ["manzuma-shell-v3"]);
    assert.deepEqual([...worker.handlers.keys()], ["install", "activate"]);
    await worker.dispatch("install");
    await worker.dispatch("activate");
    assert.deepEqual(worker.calls, ["skipWaiting", "claim", "/pos"]);
    assert.deepEqual([...worker.names], ["manzuma-shell-v3"]);
  }
});
