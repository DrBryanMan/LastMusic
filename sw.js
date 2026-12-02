const CACHE_VERSION = "lastmusic-v3";

const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./css/style.css",
  "./css/base.css",
  "./css/layout.css",
  "./css/components.css",
  "./css/player.css",
  "./css/now-playing.css",
  "./css/lists.css",
  "./css/stats.css",
  "./css/pages.css",
  "./css/playlists.css",
  "./css/dialog.css",
  "./css/features.css",
  "./js/main.js",
  "./js/utils.js",
  "./js/lastfm.js",
  "./js/spotify.js",
  "./js/player.js",
  "./js/scrobble-queue.js",
  "./js/ui-shared.js",
  "./js/playlist-store.js",
  "./js/playlists.js",
  "./js/loved.js",
  "./js/library.js",
  "./js/artist.js",
  "./js/album.js",
  "./js/search.js",
  "./js/stats.js",
  "./js/lyrics.js",
  "./js/queue-drawer.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/config.json") return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put("./index.html", copy));
          }
          return response;
        })
        .catch(() => caches.match("./index.html")),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkFetch;
    }),
  );
});
