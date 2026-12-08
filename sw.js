// TAG//OPS service worker: makes the app installable and lets the app shell open offline.
// Strategy is NETWORK-FIRST: when online you always get the latest files from GitHub Pages;
// the cache is only used when the network fails. Live game data (Firebase), map tiles, and
// fonts are never touched here.
const CACHE = "tagops-shell-4"; // change the name when SHELL changes so the old cache is replaced
const SHELL = [
  "./", "index.html", "manifest.webmanifest", "icons/icon-192.png", "icons/badge-96.png", "icons/apple-touch-icon.png",
  "css/styles.css", "js/app.js", "js/config.js", "js/briefs.js", "js/backend-firebase.js",
];

// ── Daily brief (Web Push from tools/send-briefs.mjs) ──
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(showBrief(d, { tag: d.tag || "daily-brief", renotify: true, data: { url: d.url || "./" } }));
  // tag: a newer brief replaces an unread older one… renotify: …but still buzzes, instead of silently swapping the text
});

// The in-app "Preview" asks this worker to show the preview, so it gets the same picture as the real brief.
self.addEventListener("message", (e) => {
  if (e.data?.type !== "preview-brief") return;
  const reply = e.ports?.[0];
  e.waitUntil(showBrief(e.data.brief, { tag: "brief-preview" })
    .then(() => reply?.postMessage({ ok: true }), (err) => reply?.postMessage({ ok: false, error: String(err) })));
});

async function showBrief(d, extra) {
  return self.registration.showNotification(d.title || "TAG//OPS", {
    body: d.body || "Open TAG//OPS for today's briefing.",
    icon: (d.it && (await tagBadge(d.it).catch(() => null))) || "icons/icon-192.png",
    badge: "icons/badge-96.png", // Android status bar: drawn as a white silhouette, so it needs a transparent background
    ...extra,
  });
}

// The app's display font, for the badge. A service worker can't see fonts the page loaded, so it
// fetches Unbounded itself (capital letters only, a few KB) and keeps it in its own cache, so later
// notifications don't need the network for it.
const FONT_CACHE = "tagops-fonts-1";
const FONT_CSS = "https://fonts.googleapis.com/css2?family=Unbounded:wght@600&text=" + encodeURIComponent("ABCDEFGHIJKLMNOPQRSTUVWXYZ?");
let fontReady = null;
function loadBadgeFont() {
  fontReady ||= (async () => {
    const fontSet = self.fonts || self.document?.fonts;
    if (typeof FontFace === "undefined" || !fontSet) return false;
    const cache = await caches.open(FONT_CACHE);
    let res = await cache.match(FONT_CSS);
    if (!res) {
      const css = await (await fetch(FONT_CSS)).text();
      const url = css.match(/url\((https:[^)]+)\)/)?.[1];
      if (!url) throw new Error("font URL not found");
      res = await fetch(url);
      if (!res.ok) throw new Error(`font HTTP ${res.status}`);
      await cache.put(FONT_CSS, res.clone());
    }
    const face = new FontFace("Unbounded", await res.arrayBuffer(), { weight: "600" });
    fontSet.add(await face.load());
    return true;
  })().catch(() => { fontReady = null; return false; }); // try again next time
  return fontReady;
}

// The notification's large picture (right side on Android): the tagger's initials on a red-outlined
// tile, like the IT avatar in the app's check-in list. Drawn here on the phone, so no image with
// anyone's initials is ever published. iPhones always show the app icon instead.
async function tagBadge(initials) {
  if (typeof OffscreenCanvas === "undefined") return null;
  const S = 192, c = new OffscreenCanvas(S, S), g = c.getContext("2d");
  const tile = (inset, r) => {
    g.beginPath();
    if (g.roundRect) g.roundRect(inset, inset, S - 2 * inset, S - 2 * inset, r);
    else g.rect(inset, inset, S - 2 * inset, S - 2 * inset); // older browsers: square corners
  };
  // Dark tile with a faint diagonal sheen (the app's avatar background on its near-black page).
  tile(0, 48);
  g.fillStyle = "#0b0f14"; g.fill();
  const sheen = g.createLinearGradient(0, 0, S, S);
  sheen.addColorStop(0, "rgba(255,255,255,0.10)"); sheen.addColorStop(1, "rgba(255,255,255,0.02)");
  g.fillStyle = sheen; g.fill();
  // Outline and initials in the tagger's darker red from the Field map (.pin.it in css/styles.css).
  const RED = "#c8243c";
  tile(5, 43);
  g.lineWidth = 10; g.strokeStyle = RED; g.stroke();
  const text = String(initials).slice(0, 2).toUpperCase();
  // The app's wide display font (Unbounded, like the avatars). Falls back to the phone's own font
  // if it can't be fetched within a few seconds, so the notification is never held up.
  const hasFont = await Promise.race([loadBadgeFont(), new Promise((ok) => setTimeout(() => ok(false), 3000))]);
  const family = hasFont ? `"Unbounded", system-ui, sans-serif` : `system-ui, Roboto, "Segoe UI", sans-serif`;
  const weight = hasFont ? 600 : 700;
  // Unbounded is extra wide: start large and shrink until the initials fit inside the outline.
  let size = text.length > 1 ? 72 : 88;
  do { g.font = `${weight} ${size}px ${family}`; } while (g.measureText(text).width > S * 0.72 && (size -= 2) > 30);
  // Center the letters' actual ink, not the font's line box (which includes room for accents and
  // descenders and would leave capitals sitting off-center). Measured on the same baseline and
  // alignment the text is drawn with, so the numbers line up.
  g.fillStyle = RED; g.textAlign = "left"; g.textBaseline = "alphabetic";
  const m = g.measureText(text);
  const inkL = m.actualBoundingBoxLeft ?? 0, inkR = m.actualBoundingBoxRight ?? m.width;
  const inkUp = m.actualBoundingBoxAscent ?? size * 0.72, inkDown = m.actualBoundingBoxDescent ?? 0;
  const x = S / 2 - (inkR - inkL) / 2;     // ink spans x - inkL … x + inkR
  const y = S / 2 + (inkUp - inkDown) / 2; // ink spans y - inkUp … y + inkDown
  g.fillText(text, x, y);
  const blob = await c.convertToBlob({ type: "image/png" });
  return await new Promise((ok, fail) => {
    const fr = new FileReader();
    fr.onload = () => ok(fr.result); fr.onerror = () => fail(fr.error);
    fr.readAsDataURL(blob); // service workers can't make blob: URLs, but notifications accept data: URLs
  });
}

// Tapping the notification opens the app (or brings an open copy to the front).
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = wins.find((w) => new URL(w.url).pathname.startsWith(new URL(self.registration.scope).pathname));
    if (open) return open.focus();
    return self.clients.openWindow(new URL("./", self.registration.scope).href);
  })());
});

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE && k !== FONT_CACHE) await caches.delete(k);
    await self.clients.claim();
    loadBadgeFont(); // fetch the badge font now, while online, so it's ready for the first brief
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Only handle this site's own files. Skip the one-time setup page entirely.
  if (req.method !== "GET" || url.origin !== self.location.origin || url.pathname.endsWith("setup.html")) return;

  e.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: "no-cache" }); // revalidate with the server every time
      if (res.ok) { const c = await caches.open(CACHE); c.put(req, res.clone()); }
      return res;
    } catch {
      // ignoreSearch: offline, "app.js?v=7" can fall back to whatever copy of app.js we have.
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === "navigate") return caches.match("index.html");
      throw new Error("offline");
    }
  })());
});
