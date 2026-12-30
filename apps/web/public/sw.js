/* Nous Web PWA Service Worker — Safe Static Asset Caching
 * - Network-first for index.html & navigations (never blocks zero-restart web hot-updates)
 * - Cache-first ONLY for hashed immutable /assets/* bundles & static PWA icons
 * - STRICTLY BYPASSES all /api/*, /ws/*, /health, cross-origin, SSE, and non-GET requests
 */

const CACHE_NAME = "nous-web-static-v1";
const IMMUTABLE_STATIC_PATHS = new Set([
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/icon.svg",
  "/manifest.webmanifest",
]);

function shouldBypassRequest(request, url) {
  if (request.method !== "GET") return true;
  if (url.origin !== self.location.origin) return true;
  const pathname = url.pathname;
  if (pathname === "/api" || pathname.startsWith("/api/")) return true;
  if (pathname === "/ws" || pathname.startsWith("/ws/")) return true;
  if (pathname === "/health" || pathname.startsWith("/health/")) return true;
  const accept = request.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) return true;
  return false;
}

function isNavigationOrShellHtml(request, url) {
  if (request.mode === "navigate") return true;
  return url.pathname === "/" || url.pathname === "/index.html";
}

function isImmutableStaticAsset(url) {
  return url.pathname.startsWith("/assets/") || IMMUTABLE_STATIC_PATHS.has(url.pathname);
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("nous-web-static-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Strictly bypass /api/*, /ws/*, /health, cross-origin, SSE, and non-GET requests
  if (shouldBypassRequest(request, url)) {
    return;
  }

  // Network-first for HTML shell & navigations so web bundle hot-updates take effect immediately
  if (isNavigationOrShellHtml(request, url)) {
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then((response) => {
          if (response && response.ok && response.type === "basic") {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match("/index.html");
          if (cached) return cached;
          return new Response("Offline", { status: 503, statusText: "Service Unavailable" });
        }),
    );
    return;
  }

  // Cache-first only for hashed immutable /assets/* bundles and PWA icons
  if (isImmutableStaticAsset(url)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response && response.ok && response.type === "basic") {
          void cache.put(request, response.clone());
        }
        return response;
      }),
    );
  }
});
