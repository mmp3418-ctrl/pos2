// Registered as /sw.js?instance=<key>; see src/lib/instance.ts.
const INSTANCE_PARAM = new URL(self.location.href).searchParams.get("instance") || "";
const INSTANCE_KEY = /^[a-z0-9_-]{1,200}$/.test(INSTANCE_PARAM) ? INSTANCE_PARAM : "";
const CACHE_PREFIX = `${INSTANCE_KEY}:manzuma-`;
const SHELL_CACHE = `${CACHE_PREFIX}shell-v4`;
const STATIC_CACHE = `${CACHE_PREFIX}static-v4`;
const MEDIA_CACHE = `${CACHE_PREFIX}media-v4`;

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
const NAVIGATION_TIMEOUT_MS = 6000;
// A stalled request must not hold back every later page.
const WARM_TIMEOUT_MS = 15000;
const MAX_STATIC_ENTRIES = 400;
const MAX_MEDIA_ENTRIES = 40;

const PUBLIC_ROUTES = ["/login", "/setup"];
const SHELL_ROUTES = ["/", "/pos", "/products", "/sales", "/customers", "/expenses", "/purchases", "/reports", "/settings", "/settings?tab=devices"];
const ALIASES = { "/hardware": "/settings?tab=devices", "/devices": "/settings?tab=devices" };
const STATIC_FILES = ["/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];

const OFFLINE_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>غير متصل</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:1.5rem;color:#18181b;background:#fafafa;text-align:center;line-height:1.7}a{color:inherit;font-weight:600}@media(prefers-color-scheme:dark){body{color:#f4f4f5;background:#18181b}}</style></head>
<body><main><h1>لا يوجد اتصال بالإنترنت</h1><p>هذه الصفحة غير محفوظة على الجهاز بعد. افتحها مرة واحدة أثناء الاتصال لتعمل لاحقًا دون إنترنت.</p><p><a href="/pos">نقطة البيع</a> · <a href="">إعادة المحاولة</a></p></main></body></html>`;

const isHtml = (response) => response.ok && (response.headers.get("content-type") || "").includes("text/html");

/** One cache entry per page; only the settings tab changes the server output. */
function shellKey(url) {
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  if (ALIASES[path]) {
    return ALIASES[path];
  }
  const tab = path === "/settings" ? url.searchParams.get("tab") : null;
  return tab ? `/settings?tab=${encodeURIComponent(tab)}` : path;
}

async function trim(cache, max) {
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((key) => cache.delete(key)));
}

async function cacheAsset(cache, path) {
  const cached = await cache.match(path);
  if (cached) {
    return;
  }
  try {
    const response = await fetch(path, { signal: AbortSignal.timeout(WARM_TIMEOUT_MS) });
    if (!response.ok) {
      return;
    }
    if (path.endsWith(".css")) {
      const css = await response.clone().text();
      const fonts = [...css.matchAll(/url\(["']?([^"')]+\.(?:woff2?|ttf))["']?\)/g)].map((m) => new URL(m[1], new URL(path, self.location.origin)).pathname);
      await Promise.all([...new Set(fonts)].map((font) => cacheAsset(cache, font)));
    }
    await cache.put(path, response);
  } catch (error) {
    console.warn("asset not cached", path, error);
  }
}

/** Caches the scripts, styles and fonts a page needs, including pages never opened. */
async function cachePageAssets(html) {
  const found = [...html.matchAll(/(?:\/_next\/)?(static\/(?:chunks|media|css)\/[^"'\\\s)?]+\.(?:js|css|woff2?))/g)].map((m) => `/_next/${m[1]}`);
  const cache = await caches.open(STATIC_CACHE);
  await Promise.all([...new Set(found)].map((path) => cacheAsset(cache, path)));
}

async function storeShell(key, response) {
  const html = await response.clone().text();
  await cachePageAssets(html);
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(key, response);
}

async function warmRoute(route) {
  try {
    const response = await fetch(route, { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(WARM_TIMEOUT_MS) });
    if (!isHtml(response)) {
      return;
    }
    if (response.redirected) {
      const target = shellKey(new URL(response.url));
      // A redirected response cannot answer a navigation, so store a clean copy.
      const copy = new Response(await response.blob(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      await storeShell(target, copy);
      return;
    }
    await storeShell(route, response);
  } catch (error) {
    console.warn("page not cached", route, error);
  }
}

let warming = null;
function warm(routes) {
  warming ??= (async () => {
    const assets = await caches.open(STATIC_CACHE);
    await Promise.all(STATIC_FILES.map((path) => cacheAsset(assets, path)));
    for (let i = 0; i < routes.length; i += 4) {
      await Promise.all(routes.slice(i, i + 4).map(warmRoute));
    }
    await trim(assets, MAX_STATIC_ENTRIES);
  })().finally(() => {
    warming = null;
  });
  return warming;
}

async function cachedShell(url) {
  const cache = await caches.open(SHELL_CACHE);
  const key = shellKey(url);
  const exact = (await cache.match(key)) || (await cache.match(url.pathname));
  if (exact) {
    return exact;
  }
  // /setup redirects to /login once the store is configured.
  const fallbacks = PUBLIC_ROUTES.includes(url.pathname) ? ["/login", "/setup"] : ["/pos", "/", "/login"];
  for (const path of fallbacks) {
    const hit = await cache.match(path);
    if (hit) {
      return Response.redirect(new URL(path, self.location.origin).href, 302);
    }
  }
  return new Response(OFFLINE_PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function navigate(event, url) {
  const network = fetch(event.request);
  event.waitUntil(
    network
      .then((response) => (isHtml(response) && !response.redirected ? storeShell(shellKey(url), response.clone()) : undefined))
      .catch(() => undefined),
  );
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(shellKey(url));
  try {
    if (!cached) {
      return await network;
    }
    const timeout = new Promise((resolve) => setTimeout(() => resolve(cached), NAVIGATION_TIMEOUT_MS));
    const response = await Promise.race([network, timeout]);
    return response.status >= 500 ? cached : response;
  } catch {
    return cachedShell(url);
  }
}

async function staticAsset(request, url) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  // Build output is content-hashed; other files refresh in the background.
  if (cached && url.pathname.startsWith("/_next/static/")) {
    return cached;
  }
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    if (cached) {
      return cached;
    }
    throw error;
  }
}

/** Keeps the store logo available for offline printing. */
async function media(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(request.url);
  if (cached) {
    return cached;
  }
  const response = await fetch(request);
  if (response.ok || response.type === "opaque") {
    await cache.put(request.url, response.clone());
    await trim(cache, MAX_MEDIA_ENTRIES);
  }
  return response;
}

on("install", (event) => {
  event.waitUntil(warm(PUBLIC_ROUTES).then(() => self.skipWaiting()));
});

on("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && !CACHES.includes(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

on("message", (event) => {
  const { type, urls } = event.data || {};
  if (type === "CACHE_SHELLS") {
    const allowed = Array.isArray(urls) ? SHELL_ROUTES.filter((route) => urls.includes(route)) : SHELL_ROUTES;
    event.waitUntil((warming || Promise.resolve()).then(() => warm([...PUBLIC_ROUTES, ...allowed])));
  } else if (type === "CACHE_ASSETS" && Array.isArray(urls)) {
    event.waitUntil(cachePageAssets(urls.join(" ")));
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
    event.respondWith(navigate(event, url));
    return;
  }

  // Without a flight payload the router falls back to a full navigation,
  // which is answered from the cache above.
  if (request.headers.get("RSC") === "1" || url.searchParams.has("_rsc")) {
    event.respondWith(
      fetch(request).catch(() => new Response("", { status: 503, headers: { "content-type": "text/plain" } })),
    );
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || ["style", "script", "font", "image", "manifest"].includes(request.destination)) {
    event.respondWith(staticAsset(request, url));
  }
});
