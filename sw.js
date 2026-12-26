const CACHE = "cyberpunk-tcg-v77";
const CORE = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./meta.json", "./prices.json", "./sim-engine.js", "./sim.js", "./training.js", "./sim-images-1.js", "./sim-images-2.js", "./sim-images-3.js"];

self.addEventListener("install", (event) => {
  /* Un aggiornamento resta in attesa e si attiva solo
     quando l'app viene chiusa e riaperta, senza interrompere l'uso. */
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(CORE)));
});

self.addEventListener("activate", (event) => {
  /* Non prendere controllo di pagine già aperte. */
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Pagine/app: prima la rete (aggiornamenti subito), cache come riserva offline.
  if (req.mode === "navigate" || url.pathname.endsWith("/index.html") || url.pathname.endsWith("/cyberpunk-tcg-home/")) {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("./index.html", copy));
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // Simulatore e immagini incorporate: prima la rete, cache come riserva offline.
  if (/\/(sim(-engine|-images-[123])?|training)\.js$/.test(url.pathname)) {
    const name = "./" + url.pathname.split("/").pop();
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(name, copy));
          return res;
        })
        .catch(() => caches.match(name))
    );
    return;
  }

  // Snapshot meta: prima la rete (dati aggiornati), cache come riserva offline.
  if (url.pathname.endsWith("/meta.json") || url.pathname.endsWith("/prices.json")) {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("./" + url.pathname.split("/").pop(), copy));
          return res;
        })
        .catch(() => caches.match("./" + url.pathname.split("/").pop()))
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
