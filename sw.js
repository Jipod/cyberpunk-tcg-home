const CACHE = "cyberpunk-tcg-v4";
const CORE = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./meta.json", "./sim.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Pagine/app: prima la rete (aggiornamenti subito), cache come riserva offline.
  if (req.mode === "navigate" || url.pathname.endsWith("/index.html") || url.pathname.endsWith("/cyberpunk-tcg-home/")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("./index.html", copy));
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // Simulatore: prima la rete, cache come riserva offline.
  if (url.pathname.endsWith("/sim.js")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("./sim.js", copy));
          return res;
        })
        .catch(() => caches.match("./sim.js"))
    );
    return;
  }

  // Snapshot meta: prima la rete (dati aggiornati), cache come riserva offline.
  if (url.pathname.endsWith("/meta.json")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("./meta.json", copy));
          return res;
        })
        .catch(() => caches.match("./meta.json"))
    );
    return;
  }

  // Immagini carte, font e librerie OCR: prima la cache, poi rete e salvataggio.
  if (url.hostname === "img.deckodex.com" || req.destination === "image" || req.destination === "font" || url.hostname.includes("jsdelivr") || url.hostname.includes("googleapis") || url.hostname.includes("gstatic")) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          const copy = res.clone();
          return caches.open(CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => {})
            .then(() => res);
        });
      })
    );
  }
});
