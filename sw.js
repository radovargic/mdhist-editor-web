// Offline mode. Network first, so a new version shows up right away; without a connection,
// or when the network takes longer than TIMEOUT, the last stored copy is used.
// A new file of the app must be added to FILES; VERSION changes only when FILES changes.
"use strict";
const PREFIX = "mdhist-editor-web-pwa-";
const VERSION = PREFIX + "1";
const TIMEOUT = 2500;
let slowUntil = 0; // after a timeout, stored copies are used at once for a while, so waits do not add up
const FILES = [
  "./",
  "style.css",
  "js/diff.js",
  "js/highlight.js",
  "js/history.js",
  "js/track.js",
  "js/editor.js",
  "js/app.js",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/apple-touch-icon.png",
  "icons/favicon-32.png"
];
const HOME = new URL("./", self.registration.scope).href;
const KNOWN = new Set(FILES.map((file) => new URL(file, HOME).href));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(FILES.map((file) => new Request(file, { cache: "reload" })));
    await self.skipWaiting();
  })());
});

// The github.io origin is shared by several apps, so only this app's old caches are deleted.
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  // Stored without ?v= and ?lang=
  const url = new URL(event.request.url);
  url.search = url.hash = "";
  if (url.href === HOME + "index.html") url.href = HOME;
  if (!KNOWN.has(url.href)) return;

  const network = (async () => {
    const response = await fetch(event.request.url, { cache: "no-cache" });
    if (response.ok && !response.redirected) await (await caches.open(VERSION)).put(url.href, response.clone());
    return response;
  })();
  event.waitUntil(network.catch(() => {}));
  event.respondWith((async () => {
    const stored = await (await caches.open(VERSION)).match(url.href);
    if (!stored) return network;
    if (Date.now() < slowUntil) return stored;
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => { slowUntil = Date.now() + 15000; resolve(stored); }, TIMEOUT);
    });
    const fresh = network.then((response) => (response.ok ? response : stored), () => stored).finally(() => clearTimeout(timer));
    return Promise.race([fresh, late]);
  })());
});
