/* Treino service worker: cache-first app shell, network only for everything else (GitHub API).
   Bump VERSION whenever an app file changes, so phones pick up the new version. */
var VERSION = "treino-v5";
var SHELL = [
  "./", "index.html", "style.css", "logic.js", "sync.js", "md.js", "app.js", "manifest.webmanifest",
  "icon-192.png", "icon-512.png", "apple-touch-icon.png"
];

self.addEventListener("install", function (e) {
  // cache: "reload" skips the browser's HTTP cache (GitHub Pages lets it keep files 10 min): no stale old files
  e.waitUntil(caches.open(VERSION).then(function (c) {
    return c.addAll(SHELL.map(function (u) { return new Request(u, { cache: "reload" }); }));
  }).then(function () {
    return self.skipWaiting();
  }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf("treino-") === 0 && k !== VERSION; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;  // API: straight to network
  e.respondWith(caches.open(VERSION).then(function (c) {
    var key = req.mode === "navigate" ? "index.html" : req;
    return c.match(key, { ignoreSearch: true }).then(function (hit) {
      return hit || fetch(req).then(function (resp) {
        if (resp.ok && req.mode !== "navigate") c.put(req, resp.clone());
        return resp;
      });
    });
  }));
});
