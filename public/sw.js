// Registered as /sw.js?instance=<key>; see src/lib/instance.ts.
const INSTANCE_PARAM = new URL(self.location.href).searchParams.get("instance") || "";
const INSTANCE_KEY = /^[a-z0-9_-]{1,200}$/.test(INSTANCE_PARAM) ? INSTANCE_PARAM : "";
const CACHE_PREFIX = `${INSTANCE_KEY}:manzuma-`;
const SHELL_CACHE = `${CACHE_PREFIX}shell-v5`;
const STATIC_CACHE = `${CACHE_PREFIX}static-v5`;
const MEDIA_CACHE = `${CACHE_PREFIX}media-v5`;

/** Without an instance key the worker stays passive so it never shares caches. */
function on(type, handler) {
  if (INSTANCE_KEY) {
    self.addEventListener(type, handler);
  }
}
// Versions before instance isolation registered /sw.js without a key. Their
// replacement must take over at once, or the old worker keeps serving its pages.
if (!INSTANCE_KEY) {
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", (event) => {
    event.waitUntil(
      (async () => {
        await self.clients.claim();
        const pages = await self.clients.matchAll({ type: "window" });
        // Not awaited: a navigation waits for activation to finish.
        for (const page of pages) {
          page.navigate(page.url).catch((error) => console.warn("page not reloaded", error));
        }
      })(),
    );
  });
}
const CACHES = [SHELL_CACHE, STATIC_CACHE, MEDIA_CACHE];
const NAVIGATION_TIMEOUT_MS = 4000;
const RSC_TIMEOUT_MS = 8000;
// A stalled request must not hold back every later page.
const WARM_TIMEOUT_MS = 15000;
const INSTALL_BUDGET_MS = 20000;
const MAX_STATIC_ENTRIES = 600;
const MAX_MEDIA_ENTRIES = 40;
const ASSET_BATCH = 8;

const PUBLIC_ROUTES = ["/login", "/setup"];
const SHELL_ROUTES = ["/", "/pos", "/shifts", "/products", "/sales", "/customers", "/expenses", "/purchases", "/reports", "/settings"];
const ALIASES = { "/hardware": "/settings?tab=devices", "/devices": "/settings?tab=devices" };
const STATIC_FILES = ["/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];
const ASSET_PATTERN = /(?:\/_next\/)?(static\/(?:chunks|media|css)\/[^"'\\\s)?#]+\.(?:js|css|woff2?))/g;

const OFFLINE_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>غير متصل</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:1.5rem;color:#18181b;background:#fafafa;text-align:center;line-height:1.7}a{display:inline-block;margin:0 .5rem;padding:.6rem 1.2rem;border:1px solid currentColor;border-radius:.75rem;color:inherit;font-weight:600;text-decoration:none}@media(prefers-color-scheme:dark){body{color:#f4f4f5;background:#18181b}}</style></head>
<body><main><h1>لا يوجد اتصال بالإنترنت</h1><p>التطبيق غير محفوظ على هذا الجهاز بعد. افتحه مرة واحدة أثناء الاتصال ليعمل لاحقًا دون إنترنت.</p><p><a href="">إعادة المحاولة</a></p></main><script>addEventListener("online",function(){location.reload()})</script></body></html>`;

const htmlResponse = (body) => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
const isHtml = (response) => response.ok && (response.headers.get("content-type") || "").includes("text/html");
const redirectTo = (path) => Response.redirect(new URL(path, self.location.origin).href, 302);

function pathOf(url) {
  return url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") || "/" : url.pathname;
}

/** One cache entry per page. The app reads the query string itself. */
function shellKey(url) {
  return pathOf(url);
}

const isAppRoute = (path) => SHELL_ROUTES.includes(path) || Object.prototype.hasOwnProperty.call(ALIASES, path);

async function trim(cache, max) {
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((key) => cache.delete(key)));
}

function assetsIn(text) {
  return [...new Set([...text.matchAll(ASSET_PATTERN)].map((m) => `/_next/${m[1]}`))];
}

/** Files a cached script or stylesheet loads in turn. */
function dependencies(path, text) {
  if (path.endsWith(".js")) {
    return assetsIn(text);
  }
  return [...text.matchAll(/url\(["']?([^"')]+\.(?:woff2?|ttf))["']?\)/g)].map((m) => new URL(m[1], new URL(path, self.location.origin)).pathname);
}

/** Resolves with the files this one loads, or null when it could not be fetched. */
async function cacheAsset(cache, path, follow) {
  try {
    let response = await cache.match(path);
    const fresh = !response;
    if (!response) {
      response = await fetch(path, { signal: AbortSignal.timeout(WARM_TIMEOUT_MS) });
      if (response.status === 404) {
        return [];
      }
      if (!response.ok) {
        return null;
      }
    }
    const nested = follow && /\.(?:js|css)$/.test(path) ? dependencies(path, await response.clone().text()) : [];
    if (fresh) {
      await cache.put(path, response);
    }
    return nested;
  } catch (error) {
    console.warn("asset not cached", path, error);
    return null;
  }
}

// Shared between pages cached together, so each waits for the same download.
const explored = new Map();

/** Caches scripts, styles and fonts, following the chunks each script loads. Resolves false if any is missing. */
async function cacheAssets(paths) {
  const cache = await caches.open(STATIC_CACHE);
  const seen = new Set(paths);
  const queue = [...seen];
  let complete = true;
  while (queue.length > 0) {
    const batch = queue.splice(0, ASSET_BATCH);
    const found = await Promise.all(
      batch.map((path) => {
        if (!explored.has(path)) {
          explored.set(
            path,
            cacheAsset(cache, path, true).then((nested) => {
              if (!nested) {
                explored.delete(path);
              }
              return nested;
            }),
          );
        }
        return explored.get(path);
      }),
    );
    for (const nested of found) {
      if (!nested) {
        complete = false;
        continue;
      }
      for (const path of nested) {
        if (!seen.has(path)) {
          seen.add(path);
          queue.push(path);
        }
      }
    }
  }
  return complete;
}

async function storeShell(key, response) {
  const html = await response.clone().text();
  // A page cut off midway, or missing its scripts, would render blank.
  if (!html.includes("</html>") || !(await cacheAssets(assetsIn(html)))) {
    return;
  }
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(key, response);
}

/** Returns the path actually stored. */
async function warmRoute(route) {
  try {
    const response = await fetch(route, { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(WARM_TIMEOUT_MS) });
    if (!isHtml(response)) {
      return null;
    }
    if (response.redirected) {
      const target = shellKey(new URL(response.url));
      // A redirected response cannot answer a navigation, so store a clean copy.
      await storeShell(target, htmlResponse(await response.blob()));
      return target;
    }
    await storeShell(route, response);
    return route;
  } catch (error) {
    console.warn("page not cached", route, error);
    return null;
  }
}

async function warmAll() {
  const assets = await caches.open(STATIC_CACHE);
  await Promise.all(STATIC_FILES.map((path) => cacheAsset(assets, path, false)));
  await warmRoute("/login");
  // Signed out, every protected page leads to /login, so one probe is enough.
  const probe = await warmRoute("/pos");
  if (!probe || PUBLIC_ROUTES.includes(probe)) {
    return;
  }
  const rest = SHELL_ROUTES.filter((route) => route !== "/pos");
  for (let i = 0; i < rest.length; i += 4) {
    await Promise.all(rest.slice(i, i + 4).map(warmRoute));
  }
  if ((await assets.keys()).length > MAX_STATIC_ENTRIES) {
    await trim(assets, MAX_STATIC_ENTRIES);
    explored.clear();
  }
}

let warming = null;
function warm() {
  warming ??= warmAll()
    .catch((error) => console.warn("app not cached", error))
    .finally(() => {
      warming = null;
    });
  return warming;
}

const delay = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

/** Carries pages over from an older cache of this instance. */
async function migrate(oldKey) {
  const target = oldKey.includes("shell") ? SHELL_CACHE : oldKey.includes("static") ? STATIC_CACHE : oldKey.includes("media") ? MEDIA_CACHE : null;
  if (target) {
    try {
      const [from, to] = await Promise.all([caches.open(oldKey), caches.open(target)]);
      for (const request of await from.keys()) {
        const key = target === SHELL_CACHE ? shellKey(new URL(request.url)) : request;
        if (!(await to.match(key))) {
          const response = await from.match(request);
          if (response) {
            await to.put(key, response);
          }
        }
      }
    } catch (error) {
      console.warn("old cache not carried over", error);
    }
  }
  await caches.delete(oldKey);
}

async function anyShell(cache) {
  for (const path of ["/pos", "/", ...SHELL_ROUTES]) {
    const hit = await cache.match(path);
    if (hit) {
      return { path, hit };
    }
  }
  return null;
}

/** The best stored answer for a navigation, or null when nothing is stored. */
async function fallbackFor(url) {
  const cache = await caches.open(SHELL_CACHE);
  const path = shellKey(url);
  if (PUBLIC_ROUTES.includes(path)) {
    const exact = await cache.match(path);
    if (exact) {
      return exact;
    }
    // /setup redirects to /login once the store is configured.
    const other = PUBLIC_ROUTES.find((route) => route !== path);
    if (await cache.match(other)) {
      return redirectTo(other);
    }
    const shell = await anyShell(cache);
    return shell ? redirectTo(shell.path) : null;
  }
  if (Object.prototype.hasOwnProperty.call(ALIASES, path)) {
    return (await anyShell(cache)) ? redirectTo(ALIASES[path]) : (await cache.match("/login")) ? redirectTo("/login") : null;
  }
  const exact = await cache.match(path);
  if (exact) {
    return exact;
  }
  const shell = await anyShell(cache);
  if (shell) {
    // Every stored page carries the whole app, which draws the requested route.
    return isAppRoute(path) ? shell.hit : redirectTo(shell.path);
  }
  return (await cache.match("/login")) ? redirectTo("/login") : null;
}

/** Sent here from /login with no app page stored, going back would loop. */
function loopsToLogin(request, fallback) {
  return (
    Boolean(request.referrer) &&
    fallback.headers.get("location") === new URL("/login", self.location.origin).href &&
    PUBLIC_ROUTES.includes(pathOf(new URL(request.referrer)))
  );
}

async function navigate(event, url) {
  const path = shellKey(url);
  let fallback = null;
  try {
    fallback = await fallbackFor(url);
  } catch (error) {
    console.warn("cached pages unavailable", error);
  }
  if (fallback && self.navigator && self.navigator.onLine === false) {
    return loopsToLogin(event.request, fallback) ? htmlResponse(OFFLINE_PAGE) : fallback;
  }
  const network = fetch(event.request);
  event.waitUntil(
    network
      .then((response) =>
        isHtml(response) && !response.redirected && (isAppRoute(path) || PUBLIC_ROUTES.includes(path))
          ? storeShell(path, response.clone())
          : undefined,
      )
      .catch(() => undefined),
  );
  try {
    if (!fallback) {
      return await network;
    }
    const response = await Promise.race([network, delay(NAVIGATION_TIMEOUT_MS, fallback)]);
    return response.status >= 500 ? fallback : response;
  } catch {
    return fallback && !loopsToLogin(event.request, fallback) ? fallback : htmlResponse(OFFLINE_PAGE);
  }
}

async function staticAsset(event, url) {
  const { request } = event;
  const cache = await caches.open(STATIC_CACHE);
  const hashed = url.pathname.startsWith("/_next/static/");
  const key = hashed ? url.pathname : request;
  const cached = (await cache.match(key)) || (await cache.match(request, { ignoreSearch: true }));
  if (cached && hashed) {
    return cached;
  }
  const network = fetch(request).then(async (response) => {
    if (response.ok) {
      await cache.put(key, response.clone()).catch((error) => console.warn("asset not cached", error));
    }
    return response;
  });
  // Build output is content-hashed; other files refresh in the background.
  if (cached) {
    event.waitUntil(network.catch(() => undefined));
    return cached;
  }
  try {
    return await network;
  } catch {
    return new Response("", { status: 503, headers: { "content-type": "text/plain" } });
  }
}

/** Keeps the store logo available for offline printing. */
async function media(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(request.url);
  if (cached) {
    return cached;
  }
  try {
    const response = await fetch(request);
    if (response.ok || response.type === "opaque") {
      await cache.put(request.url, response.clone());
      await trim(cache, MAX_MEDIA_ENTRIES);
    }
    return response;
  } catch {
    return new Response("", { status: 503 });
  }
}

on("install", (event) => {
  event.waitUntil(Promise.race([warm(), delay(INSTALL_BUDGET_MS)]).then(() => self.skipWaiting()));
});

on("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && !CACHES.includes(key)).map(migrate)))
      .then(() => self.clients.claim())
      .then(() => {
        // Not awaited: requests wait for activation to finish.
        warm();
      }),
  );
});

on("message", (event) => {
  const { type, urls } = event.data || {};
  if (type === "CACHE_SHELLS") {
    event.waitUntil((warming || Promise.resolve()).then(() => warm()));
  } else if (type === "CACHE_ASSETS" && Array.isArray(urls)) {
    event.waitUntil(cacheAssets(assetsIn(urls.join(" "))));
  } else if (type === "CLEAR_SHELLS") {
    event.waitUntil(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const keys = await cache.keys();
        await Promise.all(keys.filter((key) => !PUBLIC_ROUTES.includes(new URL(key.url).pathname)).map((key) => cache.delete(key)));
      }),
    );
  }
});

on("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);

  if (url.origin !== self.location.origin) {
    if (request.destination === "image" && url.pathname.includes("/storage/v1/object/public/")) {
      event.respondWith(media(request));
    }
    return;
  }
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(navigate(event, url).catch(() => htmlResponse(OFFLINE_PAGE)));
    return;
  }

  // Without a flight payload the router falls back to a full navigation,
  // which is answered from the cache above.
  if (request.headers.get("RSC") === "1" || url.searchParams.has("_rsc")) {
    const unavailable = () => new Response("", { status: 503, headers: { "content-type": "text/plain" } });
    event.respondWith(
      Promise.race([fetch(request), delay(RSC_TIMEOUT_MS, null)])
        .then((response) => response || unavailable())
        .catch(unavailable),
    );
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || ["style", "script", "font", "image", "manifest"].includes(request.destination)) {
    event.respondWith(staticAsset(event, url).catch(() => fetch(request)));
  }
});
