const offlineCache = "ax-workspace-offline-v1";
const offlinePage = "/pwa/offline.html";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(offlineCache).then(async (cache) => {
      await cache.add(
        new Request(offlinePage, { cache: "reload", credentials: "omit" }),
      );
      await self.skipWaiting();
    }),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("ax-workspace-offline-") && key !== offlineCache)
          await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.mode !== "navigate" ||
    event.request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith("/api/")
  )
    return;
  event.respondWith(
    fetch(event.request).catch(
      async () =>
        (await caches.match(offlinePage, { cacheName: offlineCache })) ||
        Response.error(),
    ),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const room = event.notification.data?.roomId;
  if (
    typeof room !== "string" ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(room)
  )
    return;
  const target = new URL("/chat?room=" + room, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const existing =
        windows.find((client) => client.url === target) ??
        windows.find(
          (client) =>
            !["/login", "/desktop-link"].includes(new URL(client.url).pathname),
        );
      if (existing) {
        await existing.focus();
        if (existing.url !== target)
          existing.postMessage({ type: "ax-open-room", room });
      } else await self.clients.openWindow(target);
    })(),
  );
});
