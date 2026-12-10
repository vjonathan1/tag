// ─────────────────────────────────────────────────────────────
//  TAG//OPS — player app
//
//  Data model (Realtime Database):
//    meta/players/{id}  { name, order }          roster (written once by setup.html)
//    meta/uids/{uid}    "<player id>"            Firebase Auth uid → player
//    game/start         { it, at }               who was IT when the game began
//    game/log[]         { from, to, at, confirmedAt, via }   confirmed tags, in order
//    game/voided[]      { from, to, at, resolvedAt, votes }  tags rejected by audit or voided by an admin
//    game/undone[]      confirmed tags an admin rolled back
//    meta/admins/{uid}  true                     command-console access
//    logins/{id}        "<id>.r<stamp>"          (public) current login id after an admin reset
//    game/pending       { from, to, at, status: "awaiting"|"audit", reason?, auditAt?, votes? }
//
//  Who is IT, how long, and the leaderboard are DERIVED from start + log every time,
//  so totals can never drift out of sync with the history.
// ─────────────────────────────────────────────────────────────
import { PLAYERS, RESPONSE_TIMEOUT_MIN, VAPID_PUBLIC_KEY, isConfigured } from "./config.js";
import { briefState, buildBrief, buildNotice, noticeIsFor, localParts, NOTICE_ROLES, NOTICE_TAGS } from "./briefs.js";

// Shown in the footer so you can check which version a device is running.
// Format: yy.mm.nn, the year and month of the release plus a counter that starts at 01 each month
// (26.12.01, 26.12.02, … then 27.01.01). Keep in sync with the ?v= numbers in index.html.
const APP_VERSION = "26.12.10";
const DEMO = new URLSearchParams(location.search).has("demo");
const LS = DEMO ? "tagops-demo-" : "tagops-";
const TIMEOUT = RESPONSE_TIMEOUT_MIN * 60_000;
// Human-readable response window, e.g. "1 hour", "90 minutes".
const WINDOW = RESPONSE_TIMEOUT_MIN % 60 === 0
  ? `${RESPONSE_TIMEOUT_MIN / 60} hour${RESPONSE_TIMEOUT_MIN === 60 ? "" : "s"}`
  : `${RESPONSE_TIMEOUT_MIN} minutes`;

const $app = document.getElementById("app");
const $modal = document.getElementById("modal-root");

const S = {
  backend: null, creds: {}, user: null, me: null, meta: null, game: null,
  subs: [], screen: "loading", message: "", busy: false, confirm: null,
  dismissed: new Set(), alerted: new Set(), escalating: new Set(), primed: false, modalKey: null,
  // Location sharing
  locs: {}, locSub: false, locModal: false, locKey: undefined, locMsg: "", locBusy: false, checkin: false,
  // Daily brief (Alerts panel)
  menu: false,
  alertModal: false, push: undefined, pushMsg: "", pushBusy: false, pushSynced: false,
  map: null, mapEl: null, markers: {}, fitSig: null, leaflet: null,
};

// ── Small utilities ──────────────────────────────────────────
const store = {
  get(k) { try { return localStorage.getItem(LS + k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(LS + k) : localStorage.setItem(LS + k, v); } catch {} },
};
// Which view the Tags card shows ("recent" list or "timeline"); remembered on this device.
S.histTab = store.get("histTab") === "timeline" ? "timeline" : "recent";
// Tag web focus: sel = the player tapped (null = everyone); mode = null (both directions),
// "of" (who tagged them) or "by" (who they tagged).
S.web = { sel: null, mode: null };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => (S.backend ? S.backend.now() : Date.now());
const pad = (n) => String(n).padStart(2, "0");
const toArr = (v) => (Array.isArray(v) ? v.filter(Boolean) : v ? Object.keys(v).sort((a, b) => a - b).map((k) => v[k]) : []);
const pkey = (p) => `${p.from}>${p.to}@${p.at}`;
const rosterName = (id) => PLAYERS.find((p) => p.id === id)?.name || id;
const name = (id) => S.meta?.players?.[id]?.name || rosterName(id);
// "Rece Stewart" → "RS"; a one-word name uses its first two letters ("Rece" → "RE") so names that
// share a first letter (Rece / Ryan) stay distinguishable.
const initials = (id) => {
  const words = name(id).trim().split(/\s+/);
  return (words.length > 1 ? words.map((w) => w[0]).join("") : words[0]).slice(0, 2).toUpperCase();
};
const playerIds = () => Object.entries(S.meta?.players || {})
  .sort((a, b) => (a[1].order ?? 0) - (b[1].order ?? 0)).map(([id]) => id);

function clockHTML(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  const u = (x) => `<span class="u">${x}</span>`;
  return `${d ? `${d}${u("d")}` : ""}${pad(h)}${u("h")}${pad(m)}${u("m")}${pad(s % 60)}${u("s")}`;
}
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${pad(h)}h ${pad(m)}m`;
  if (h) return `${h}h ${pad(m)}m ${pad(s % 60)}s`;
  return `${m}m ${pad(s % 60)}s`;
}
function ago(ts) {
  const s = Math.max(0, Math.floor((now() - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
function countdown(ts) {
  const s = Math.max(0, Math.floor((ts - now()) / 1000));
  return s <= 0 ? "now" : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
const fmtWhen = (ts) => new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function toast(msg) {
  document.querySelector(".toast")?.remove();
  const el = document.createElement("div");
  el.className = "toast"; el.setAttribute("role", "status"); el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ── Game derivation ──────────────────────────────────────────
function derive(g) {
  const ids = playerIds();
  const totals = Object.fromEntries(ids.map((i) => [i, 0]));
  const stints = Object.fromEntries(ids.map((i) => [i, 0]));
  const log = toArr(g.log);
  let it = g.start.it, since = g.start.at;
  stints[it] = (stints[it] || 0) + 1;
  for (const t of log) {
    totals[t.from] = (totals[t.from] || 0) + Math.max(0, t.at - since);
    it = t.to; since = Math.max(since, t.at);
    stints[it] = (stints[it] || 0) + 1;
  }
  return { it, since, log, totals, stints, last: log[log.length - 1] || null };
}
function liveTotals(d) {
  const t = { ...d.totals };
  t[d.it] = (t[d.it] || 0) + Math.max(0, now() - d.since);
  return t;
}
function tally(p) {
  const voters = playerIds().filter((i) => i !== p.from && i !== p.to);
  const votes = p.votes || {};
  let yes = 0, no = 0;
  for (const v of voters) { if (votes[v] === true) yes++; else if (votes[v] === false) no++; }
  return { voters, votes, yes, no, need: Math.floor(voters.length / 2) + 1 };
}

// ── Actions (each is an atomic transaction on /game) ─────────
// Every op re-checks the rules against the *latest* server state; returning undefined aborts.
function finalize(g, via) {
  const p = g.pending, log = toArr(g.log);
  log.push({ from: p.from, to: p.to, at: p.at, confirmedAt: now(), via, ...(p.votes ? { votes: p.votes } : {}) });
  g.log = log; delete g.pending;
  return g;
}
function voidTag(g) {
  const p = g.pending, voided = toArr(g.voided);
  voided.push({ from: p.from, to: p.to, at: p.at, resolvedAt: now(), votes: p.votes || {} });
  g.voided = voided; delete g.pending;
  return g;
}
const ops = {
  tag: (target) => (g) => {
    if (!g?.start || g.pending) return;
    const d = derive(g);
    if (d.it !== S.me || target === S.me || !S.meta.players[target]) return;
    g.pending = { from: S.me, to: target, at: Math.max(now(), d.since), status: "awaiting" };
    return g;
  },
  retract: () => (g) => { if (g?.pending?.from !== S.me) return; delete g.pending; return g; },
  accept: () => (g) => { if (g?.pending?.to !== S.me) return; return finalize(g, g.pending.status === "audit" ? "conceded" : "accepted"); },
  dispute: () => (g) => {
    const p = g?.pending;
    if (!p || p.to !== S.me || p.status !== "awaiting") return;
    Object.assign(p, { status: "audit", reason: "disputed", auditAt: now() });
    return g;
  },
  escalate: (key) => (g) => {
    const p = g?.pending;
    if (!p || p.status !== "awaiting" || pkey(p) !== key || now() - p.at < TIMEOUT) return;
    Object.assign(p, { status: "audit", reason: "timeout", auditAt: now() });
    return g;
  },
  vote: (v) => (g) => {
    const p = g?.pending;
    if (!p || p.status !== "audit" || p.from === S.me || p.to === S.me) return;
    p.votes = { ...(p.votes || {}), [S.me]: v };
    const t = tally(p);
    if (t.yes >= t.need) return finalize(g, "audit");
    if (t.no >= t.need) return voidTag(g);
    return g;
  },
  // ── Admin overrides ──
  adminConfirm: (key) => (g) => { if (!g?.pending || pkey(g.pending) !== key) return; return finalize(g, "admin"); },
  adminVoid: (key) => (g) => { if (!g?.pending || pkey(g.pending) !== key) return; return voidTag(g); },
  adminLog: (entry) => (g) => {
    if (!g?.start || g.pending) return;
    const { log } = withInserted(toArr(g.log), entry);
    if (checkChain(g.start, log)) return;
    g.log = log;
    return g;
  },
  adminStart: (start) => (g) => {
    if (!g?.start || g.pending || checkChain(start, toArr(g.log))) return;
    g.start = start;
    return g;
  },
  adminUndo: (key) => (g) => {
    const log = toArr(g?.log);
    if (g?.pending || !log.length || pkey(log[log.length - 1]) !== key) return;
    const undone = toArr(g.undone);
    undone.push({ ...log.pop(), undoneAt: now(), by: S.me });
    g.log = log; g.undone = undone;
    return g;
  },
};
const isAdmin = () => S.meta?.admins?.[S.user?.uid] === true;
// Admin switch (meta/settings/mapEnabled). On unless an admin turned it off.
const mapEnabled = () => S.meta?.settings?.mapEnabled !== false;
// Admin switch (meta/settings/webEnabled). On unless an admin turned it off.
const webEnabled = () => S.meta?.settings?.webEnabled !== false;
async function run(op) {
  if (S.busy) return;
  S.busy = true;
  try {
    const ok = await S.backend.transact(op);
    if (!ok) toast("Status changed before your action went through — refreshed.");
    return ok;
  } catch (e) {
    console.error(e);
    toast(`Transmission failed (${e.code || e.message}).`);
    return false;
  } finally { S.busy = false; }
}

// ── Credentials & auth ───────────────────────────────────────
// Everyone shares one link. The device remembers which agent last signed in here,
// purely to pre-select the name on the login screen (it is not a credential).
function readCreds() {
  const h = new URLSearchParams(location.hash.slice(1));
  const agent = h.get("agent");
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (agent && PLAYERS.some((p) => p.id === agent)) store.set("agent", agent);
  store.set("key", null); // clean up from the old per-player-link version
  return { agent: store.get("agent") };
}

function unsubscribeAll() { S.subs.forEach((u) => { try { u(); } catch {} }); S.subs = []; }

function onAuth(user) {
  unsubscribeAll();
  S.user = user; S.meta = null; S.game = null; S.me = null; S.primed = false;
  S.locs = {}; S.locSub = false; S.locModal = false; S.fitSig = null; S.notices = null; S.noticeSub = false; S.pushInfo = null; S.noticeConfirm = false;
  if (!user) return show("login");
  if (user.agent) { S.creds.agent = user.agent; store.set("agent", user.agent); }
  show("loading");
  const denied = (err) => {
    console.error(err);
    show("error", "This login no longer has access. If an admin reset your password, sign out and sign in with the new one.");
  };
  S.subs.push(S.backend.watchMeta((meta) => {
    S.meta = meta;
    S.me = meta?.uids?.[user.uid] || null;
    if (!meta) return show("error", "The operation hasn't been initialized yet. Ask your admin to run setup.html.");
    if (!S.me) return show("error", "This login no longer has access. If an admin reset your password, sign out and sign in with the new one.");
    if (!S.locSub) {
      S.locSub = true;
      S.subs.push(S.backend.watchLocations(playerIds(), (id, pos) => { S.locs[id] = pos; updateMap(); }));
    }
    // Admins also see the scheduled custom notifications (the database only lets admins read them).
    if (isAdmin() && !S.noticeSub && S.backend.watchNotices) {
      S.noticeSub = true;
      S.subs.push(S.backend.watchNotices((v) => { S.notices = v || {}; pruneNotices(); if (S.screen === "main") show("main"); }, () => { S.notices = {}; }));
      // Who has the daily brief on (a summary without push addresses; admins only).
      S.subs.push(S.backend.watchPushInfo((v) => { S.pushInfo = v || {}; if (S.screen === "main") show("main"); },
        () => { S.pushInfo = false; if (S.screen === "main") show("main"); }));
    }
    if (S.game) show("main");
  }, denied));
  S.subs.push(S.backend.watchGame((game) => {
    S.game = game;
    if (!game?.start) { if (S.meta) show("error", "No game data found. Ask your admin to run setup.html."); return; }
    if (S.meta && S.me) show("main");
    checkAlerts();
  }, denied));
}

const authError = (e) => {
  const code = e.code || "";
  return code.includes("too-many-requests") ? "Too many attempts. Wait a few minutes and try again."
    : code.includes("network") ? "Network error. Check your connection."
    : code.includes("weak-password") ? "Password must be at least 6 characters."
    : code.includes("requires-recent-login") ? "Please sign out and back in, then try again."
    : "Access denied. Check your name and password.";
};

async function login(agent, password, $err, $btn) {
  if (!agent) { $err.textContent = "Select your name."; return; }
  $btn.disabled = true; $err.textContent = "";
  S.creds.agent = agent; store.set("agent", agent);
  try {
    await S.backend.signIn(agent, password);
  } catch (e) {
    $err.textContent = authError(e);
    $btn.disabled = false;
  }
}

async function changePassword(form) {
  const $err = form.querySelector(".err"), $btn = form.querySelector("button[type=submit]");
  const cur = form.cur.value, next = form.next.value;
  if (next.length < 6) { $err.textContent = "New password must be at least 6 characters."; return; }
  if (next !== form.next2.value) { $err.textContent = "New passwords don't match."; return; }
  $btn.disabled = true; $err.textContent = "";
  try {
    await S.backend.changePassword(cur, next);
    S.pwModal = false; renderModal();
    toast("Password updated. Other devices stay signed in.");
  } catch (e) {
    $err.textContent = authError(e);
    $btn.disabled = false;
  }
}

const WORDS = "amber,anchor,atlas,blade,cipher,cobalt,comet,delta,echo,ember,falcon,ghost,glacier,harbor,jade,kite,lynx,maple,nova,onyx,orbit,pixel,quartz,raven,shadow,signal,sonar,talon,tundra,vector,viper,zephyr".split(",");
const pick = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
const genPassword = () => `${WORDS[pick(WORDS.length)]}-${WORDS[pick(WORDS.length)]}-${10 + pick(90)}`;

async function adminReset(form) {
  const $err = form.querySelector(".err"), $btn = form.querySelector("button[type=submit]");
  const pid = form.pid.value, pw = form.pw.value.trim();
  if (pw.length < 6) { $err.textContent = "Password must be at least 6 characters."; return; }
  if (!confirm(`Reset ${name(pid)}'s password? They'll be signed out on every device.`)) return;
  $btn.disabled = true; $err.textContent = "";
  try {
    await S.backend.resetPassword(pid, pw, S.meta);
    S.lastReset = { pid, pw };
    form.reset();
    renderMain();
  } catch (e) {
    console.error(e);
    $err.textContent = `Reset failed (${e.code || e.message}).`;
    $btn.disabled = false;
  }
}

async function disconnect() {
  if (!confirm("Sign out on this device? You'll need your password to sign back in.")) return;
  await S.backend.signOut();
}

// ── Rendering ────────────────────────────────────────────────
const ICON_LOCK = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.4" fill="currentColor"/></svg>';
const ICON_ALERT = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3 2 21h20L12 3Z"/><path d="M12 10v5M12 18v.5"/></svg>';
const ARROW = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
const svg = (paths, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON = {
  chevron: '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  bell: svg('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>'),
  pin: svg('<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>'),
  key: svg('<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>'),
  exit: svg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'),
  expand: svg('<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/>', 18),
  shrink: svg('<path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="M14 10l7-7"/><path d="M3 21l7-7"/>', 18),
};

// ── Player menu (opens from your name, top right) ──
// Lives in its own root on <body>, outside #app, so live game updates (which re-render #app)
// don't close it or replay its animation.
const $menu = document.body.appendChild(Object.assign(document.createElement("div"), { id: "menu-root" }));
const MENU_ITEMS = [
  { act: "alerts", icon: "bell", label: "Alerts", sub: "Daily brief notifications" },
  { act: "loc-open", icon: "pin", label: "Location", sub: "Check in and sharing" },
  { act: "change-pw", icon: "key", label: "Password", sub: "Change your password" },
];
function menuItem({ act, icon, label, sub }, cls = "") {
  return `<button type="button" class="me-item ${cls}" role="menuitem" data-act="${act}">
    <span class="me-ico">${ICON[icon]}</span><span class="me-txt"><b>${label}</b><small>${sub}</small></span></button>`;
}
function renderMenu() {
  const btn = document.getElementById("me-btn");
  if (!S.menu || S.screen !== "main" || !S.me || !btn) { $menu.innerHTML = ""; btn?.setAttribute("aria-expanded", "false"); return; }
  const isIt = S.game ? derive(S.game).it === S.me : false;
  const r = btn.getBoundingClientRect();
  const top = r.bottom + 10; // the menu is fixed, like the header it opens from
  const right = Math.max(12, document.documentElement.clientWidth - r.right);
  $menu.innerHTML = `
    <div class="menu-scrim" data-act="menu-close"></div>
    <div class="me-menu ${isIt ? "is-it" : ""}" id="me-menu" role="menu" aria-label="Your menu" style="top:${top}px;right:${right}px">
      <div class="me-head">
        <div class="avatar xl ${isIt ? "hot" : ""}">${esc(initials(S.me))}</div>
        <div class="me-name">${esc(name(S.me))}</div>
        <div class="me-status"><span class="dot"></span>${isIt ? "You're IT" : "Agent · In the field"}</div>
      </div>
      <div class="me-items">${MENU_ITEMS.map((i) => menuItem(i)).join("")}</div>
      <div class="me-sep"></div>
      <div class="me-items">${menuItem({ act: "disconnect", icon: "exit", label: "Sign out", sub: "On this device" }, "danger")}</div>
      <div class="me-foot"><a class="foot-link" href="privacy.html">Privacy &amp; data</a><span>v${APP_VERSION}</span></div>
    </div>`;
  btn.setAttribute("aria-expanded", "true");
  $menu.querySelector(".me-item")?.focus({ preventScroll: true });
}
function setMenu(open, refocus = false) {
  S.menu = open;
  renderMenu();
  if (!open && refocus) document.getElementById("me-btn")?.focus();
}
window.addEventListener("resize", () => { if (S.menu) setMenu(false); });

function show(screen, message = "") {
  S.screen = screen; S.message = message;
  render();
}

function gate(icon, eyebrow, title, body) {
  return `<div class="gate-wrap"><div class="card gate">
    <div class="gate-icon">${icon}</div>
    <div class="eyebrow">${eyebrow}</div>
    <h1>${title}</h1>${body}</div></div>`;
}

function render() {
  document.body.classList.toggle("demo", DEMO);
  if (S.screen !== "main") document.body.classList.remove("mode-it");
  if (S.screen !== "main" && S.menu) setMenu(false);

  switch (S.screen) {
    case "loading":
      $app.innerHTML = `<div class="gate-wrap"><div class="gate"><div class="loader"></div><div class="eyebrow">Establishing secure channel…</div></div></div>`;
      break;
    case "unconfigured":
      $app.innerHTML = gate(ICON_ALERT, "System offline", "Firebase isn't configured yet",
        `<p>Paste your Firebase config into <code>js/config.js</code> (see README.md), then run <code>setup.html</code>.</p>
         <a class="btn btn-primary" href="?demo">Preview demo mode</a>`);
      break;
    case "login": {
      const known = PLAYERS.some((p) => p.id === S.creds.agent);
      $app.innerHTML = gate(ICON_LOCK, "Secure channel · Identity check",
        known ? `Welcome back, Agent ${esc(rosterName(S.creds.agent).split(" ")[0])}` : "Identify yourself, agent",
        `<p>Sign in with your personal password. This device will remember you after this.</p>
         <form id="login-form" autocomplete="on">
           <select class="field" id="agent" name="username" autocomplete="username" required aria-label="Your name">
             <option value="" ${known ? "" : "selected"} disabled>Who are you?</option>
             ${PLAYERS.map((p) => `<option value="${esc(p.id)}" ${p.id === S.creds.agent ? "selected" : ""}>${esc(p.name.split(" ")[0])}</option>`).join("")}
           </select>
           <input class="field" id="pass" type="password" name="password" autocomplete="current-password"
                  placeholder="${DEMO ? "Demo: any password" : "Password"}" required aria-label="Password">
           <button class="btn btn-primary" type="submit">Authenticate</button>
           <p class="err" id="login-err" role="alert"></p>
         </form>
         <p class="gate-note"><a class="foot-link" href="privacy.html">Privacy &amp; data</a></p>`);
      const $f = document.getElementById("login-form");
      document.getElementById(known ? "pass" : "agent").focus();
      $f.addEventListener("submit", (e) => {
        e.preventDefault();
        login($f.agent.value, $f.pass.value, document.getElementById("login-err"), $f.querySelector("button"));
      });
      break;
    }
    case "error":
      $app.innerHTML = gate(ICON_ALERT, "Channel error", "Access unavailable",
        `<p>${esc(S.message)}</p><button class="btn" data-act="disconnect">Sign out</button>`);
      break;
    case "main":
      renderMain();
      break;
  }
  renderDemoBar();
  renderModal();
}

function renderMain() {
  const g = S.game, d = derive(g), me = S.me, isIt = d.it === me, p = g.pending;
  document.body.classList.toggle("mode-it", isIt);
  document.title = isIt ? "● YOU ARE IT — TAG//OPS" : "TAG//OPS";

  const hero = `
    <section class="card hero" data-act="hero">
      <span class="reticle tl"></span><span class="reticle tr"></span><span class="reticle bl"></span><span class="reticle br"></span>
      <span class="hero-bar-label" aria-hidden="true">Currently IT</span>
      <div class="hero-top">
        <span class="eyebrow"><span class="pulse"></span>${isIt ? "Priority alert · You are the tagger" : "Live feed · Current tagger"}</span>
        <span class="case-no mono">CASE TAG-${String(d.log.length + 1).padStart(3, "0")}</span>
      </div>
      ${isIt
        ? `<h1 class="hero-name">You are <em>IT</em></h1><p class="hero-sub">You have been IT for</p>`
        : `<h1 class="hero-name">${esc(name(d.it))}</h1><p class="hero-sub">has been IT for</p>`}
      <div class="timer" id="main-timer" role="timer">${clockHTML(now() - d.since)}</div>
      <div class="hero-meta">
        ${d.last
          ? `<span>Tagged by <b>${esc(name(d.last.from))}</b></span><span class="mono">${fmtWhen(d.last.at)}</span>`
          : `<span>Started the operation as IT</span><span class="mono">${fmtWhen(g.start.at)}</span>`}
      </div>
      ${isIt ? '<div class="stamp" aria-hidden="true">Tagger</div>' : ""}
    </section>`;

  const targets = isIt && !p ? targetsHTML(d) : "";

  // Keep anything typed into the admin console (and which sections are open) across live re-renders.
  const keepFields = {}, keepOpen = {};
  document.querySelectorAll("#admin-console form").forEach((f) =>
    [...f.elements].forEach((el) => { if (el.name) keepFields[fieldKey(f, el)] = el.type === "checkbox" ? el.checked : el.value; }));
  document.querySelectorAll("#admin-console, #admin-console details[id]").forEach((el) => { keepOpen[el.id] = el.open; });

  $app.innerHTML = `
    <header class="topbar">
      <div class="brand"><span class="brand-mark"></span>TAG<span>//</span>OPS</div>
      <button type="button" class="agent-chip" id="me-btn" data-act="menu" aria-haspopup="menu" aria-expanded="${S.menu}" aria-controls="me-menu" title="Your menu">
        <span class="dot"></span><span class="lbl">Agent</span><b>${esc(name(me))}</b>${ICON.chevron}
      </button>
    </header>
    <div class="top-scrim" aria-hidden="true"></div>
    <main class="wrap">
      <div id="hero-anchor"></div>${hero}
      <div class="stack">${pendingHTML(p)}${targets}</div>
      <div class="cols">
        <section class="card">
          <div class="card-head">
            <h2>${S.histTab === "timeline" ? "Timeline" : "Recent tags"}</h2>
            <div class="seg" role="tablist" aria-label="Tag history view">
              <button type="button" role="tab" aria-selected="${S.histTab === "recent"}" data-act="hist-tab" data-tab="recent">Recent</button>
              <button type="button" role="tab" aria-selected="${S.histTab === "timeline"}" data-act="hist-tab" data-tab="timeline">Timeline</button>
            </div>
          </div>
          ${S.histTab === "timeline" ? '<div id="tl-slot"></div>' : `<ul class="list">${historyHTML(d)}</ul>`}
        </section>
        <section class="card">
          <div class="card-head"><h2>Leaderboard</h2><span class="mono dim">Total time IT</span></div>
          <ul class="list" id="lb-body">${leaderboardHTML(d)}</ul>
          <p class="lb-note">Includes every stint as IT. The live stint keeps counting.</p>
        </section>
      </div>
      ${mapEnabled() || isAdmin() ? `
      <section class="card map-card">
        <div class="card-head">
          <h2>Field map${mapEnabled() ? "" : ' <span class="badge badge-audit" title="Turned off in the Command console. Players can\'t see the map; check-ins are still recorded.">Hidden from players</span>'}</h2>
          <span class="head-actions">
            <button class="btn btn-sm" data-act="fit-map">Recenter</button>
            ${checkinBtn()}
          </span>
        </div>
        <div id="map-slot" class="map-slot">
          <button type="button" class="map-full-btn" data-act="map-full" aria-label="Full screen map" title="Full screen">${ICON.expand}</button>
        </div>
        <ul class="list loc-list" id="loc-list">${locListHTML(d)}</ul>
        <p class="lb-note map-legend">
          <span><i class="dot-fresh"></i>Under ${CHECKIN_HOURS}h</span>
          <span><i class="dot-late"></i>${CHECKIN_HOURS}–${CHECKIN_HOURS * 2}h (overdue)</span>
          <span><i class="dot-stale"></i>Over ${CHECKIN_HOURS * 2}h</span>
        </p>
        <p class="lb-note">Check-ins arrive about every ${CHECKIN_HOURS} hours from players who turned on <b>Location</b> sharing. Only the latest one is kept.</p>
      </section>` : ""}
      ${webEnabled() || isAdmin() ? webHTML(d) : ""}
      ${isAdmin() ? adminHTML(d, p) : ""}
      <footer class="foot">
        <span><span class="foot-ver">TAG//OPS v${APP_VERSION}</span><span class="foot-sep"> · </span>${playerIds().length} agents · ${d.log.length} total tags · <a class="foot-link" href="privacy.html">Privacy</a></span>
      </footer>
    </main>`;

  document.querySelectorAll("#admin-console form").forEach((f) =>
    [...f.elements].forEach((el) => { const k = fieldKey(f, el); if (el.name && k in keepFields) el.type === "checkbox" ? (el.checked = keepFields[k]) : (el.value = keepFields[k]); }));
  noticeSync();
  document.querySelectorAll("#admin-console, #admin-console details[id]").forEach((el) => {
    el.open = !!keepOpen[el.id] || (!!S.lastReset && (el.id === "admin-console" || el.id === "sec-pw"));
  });
  mountMap();
  mountTimeline(d);
  webApply();
  heroMeasure();
  scrollChrome();
  if (!S.pushSynced) { S.pushSynced = true; syncPush(); setTimeout(maybePromptBrief, 1500); }
}

// ── Scroll chrome: header that follows the scroll + shrinking IT card ─────────
// The header is fixed at the top and moves with the scroll, pixel for pixel: scrolling down pushes
// it up and out of view, scrolling up pulls it back in, and stopping halfway leaves it halfway.
// The IT card is sticky, always a small gap (STICK_GAP) below the header's bottom edge, or below the
// top of the screen once the header is gone. While the header leaves, the card simply scrolls
// with the page; after that it shrinks, in step with the scroll, into a slim bar (name on the
// left, timer on the right) while everything else in it fades. Its bottom edge always tracks the
// page below it, and the lost height comes back as bottom margin, so nothing jumps.
// Everything runs in the scroll event itself (not a frame later), so it never lags the finger.
// Tapping the slim bar scrolls back to the top.
const SC = { y: 0, off: 0, m: null };
const STICK_GAP = 10;

function heroMeasure() {
  const bar = document.querySelector(".topbar");
  SC.hdr = bar?.offsetHeight || 0;
  SC.safe = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--safe-top")) || 0;
  if (bar) document.documentElement.style.setProperty("--hdr-h", `${SC.hdr}px`);
  const hero = document.querySelector(".hero"), anchor = document.getElementById("hero-anchor");
  if (!hero || !anchor) { SC.m = null; return; }
  const nm = hero.querySelector(".hero-name"), tm = hero.querySelector(".timer");
  const lb = hero.querySelector(".hero-bar-label");
  hero.style.height = hero.style.marginBottom = hero.style.paddingTop = hero.style.paddingBottom = hero.style.top = "";
  hero.style.marginLeft = hero.style.marginRight = "";
  nm.style.transform = tm.style.transform = nm.style.fontSize = nm.style.maxWidth = "";
  nm.classList.remove("clip");
  // The name stays on one line: a long one gets a smaller font to fit the card (never below 18px,
  // past which it ends in "…"). One line is what lets the same name glide into the slim bar.
  const room = hero.clientWidth - parseFloat(getComputedStyle(hero).paddingLeft) - parseFloat(getComputedStyle(hero).paddingRight);
  if (nm.scrollWidth > room) {
    const f = parseFloat(getComputedStyle(nm).fontSize);
    nm.style.fontSize = `${Math.max(18, Math.floor(f * room / nm.scrollWidth))}px`;
  }
  const fullClip = nm.scrollWidth > room + 1;
  nm.classList.toggle("clip", fullClip);
  const cs = getComputedStyle(hero);
  SC.m = {
    hero, nm, tm, lb, fullClip, room0: room, W0: hero.clientWidth,
    // How much wider the slim bar gets on each side, so its side gaps match the gap above it.
    // Only where the card runs nearly edge to edge (phones); on wide screens it keeps its width.
    ext: (() => { const l = hero.getBoundingClientRect().left; return l < 40 ? Math.max(0, l - STICK_GAP) : 0; })(),
    H: hero.offsetHeight, pt: parseFloat(cs.paddingTop), pb: parseFloat(cs.paddingBottom),
    top: anchor.getBoundingClientRect().top + window.scrollY,
    nF: parseFloat(getComputedStyle(nm).fontSize), tF: parseFloat(getComputedStyle(tm).fontSize),
    // Positions in the full card. As the top padding folds away, these move up by the same amount,
    // so they're computed rather than re-measured mid-scroll (which would lag a frame).
    nx: nm.offsetLeft, ny: nm.offsetTop, nh: nm.offsetHeight, nsw: nm.scrollWidth,
    tx: tm.offsetLeft, ty: tm.offsetTop, th: tm.offsetHeight,
    lh: lb.offsetHeight,
  };
}

function heroApply() {
  const m = SC.m;
  if (!m || !m.hero.isConnected) return;
  const { hero, nm, tm, H } = m;
  // Reads first (the timer's width changes every second), then writes, so a frame lays out once.
  const tw = tm.offsetWidth;
  const wide = window.innerWidth >= 860, hc = wide ? 64 : 56, pad = wide ? 24 : 16;
  const y = Math.max(0, window.scrollY);
  // Sticky top: a small gap below the header's (moving) bottom edge, or below the top of the
  // screen (under the notch) once the header has left.
  const top = Math.max(SC.safe + STICK_GAP, SC.hdr - SC.off + STICK_GAP);
  // 0 = full card, 1 = slim bar: how far the card has been pushed past where it would scroll to,
  // which keeps its bottom edge exactly on the page below it.
  const p = Math.min(1, Math.max(0, (y + top - m.top) / (H - hc)));
  const h = H - (H - hc) * p;
  hero.style.top = `${top}px`;
  hero.style.height = `${h}px`;
  const grow = m.ext * p, W = m.W0 + 2 * grow;
  hero.style.marginLeft = hero.style.marginRight = p ? `${-grow}px` : "";
  // Give back the lost height as margin. The +16 is the next card's top margin: touching vertical
  // margins merge (the larger wins), so without it that 16px gap would vanish mid-shrink.
  hero.style.marginBottom = p ? `${H - h + 16}px` : "";
  // Fold the padding away too, or it would stop the card from getting as slim as the bar.
  hero.style.paddingTop = p ? `${m.pt * (1 - p)}px` : "";
  hero.style.paddingBottom = p ? `${m.pb * (1 - p)}px` : "";
  hero.style.setProperty("--p", p.toFixed(3));
  document.documentElement.style.setProperty("--bar-p", p.toFixed(3)); // the strip above the bar (.top-scrim)
  hero.style.setProperty("--fade", Math.max(0, 1 - p * 2.2).toFixed(3));
  hero.classList.toggle("compact", p > 0.98);

  // The timer glides to the right, scaling down to bar size. (Its layout position rises with the
  // folding top padding: m.pt * p.)
  const lift = m.pt * p;
  const sT = (wide ? 24 : 20) / m.tF, th = m.th, nh = m.nh;
  const lerp = (a, b) => a + (b - a) * p;
  const tS = lerp(1, sT);
  const tX = (W - pad - (m.tx + tw)) * p, tY = ((hc - th * sT) / 2 - (m.ty - lift)) * p;
  tm.style.transform = p ? `translate(${tX.toFixed(1)}px, ${tY.toFixed(1)}px) scale(${tS.toFixed(4)})` : "";

  // The name glides to the left and shrinks to bar size. If it's too long for the room the timer
  // leaves, it shrinks a bit more (to 14px) and then ends in "…".
  const nW = Math.min(m.nsw, m.room0), nF = m.nF;
  const room = Math.max(60, W - 2 * pad - tw * sT - 22);
  const sN = Math.max(14 / nF, Math.min((wide ? 20 : 17) / nF, room / nW));
  const cut = m.fullClip || m.nsw * sN > room;
  nm.classList.toggle("clip", m.fullClip || (cut && p > 0));
  nm.style.maxWidth = cut && p ? `${(lerp(nW, Math.min(nW, room / sN))).toFixed(1)}px` : "";
  // A small "Currently IT" label fades (and slides) in above the name over the last part of the
  // shrink, while the card's own top label fades away with the rest. The pair is centered in the bar.
  const gapLN = 4;
  const nameTop = (hc - (m.lh + gapLN + nh * sN)) / 2 + m.lh + gapLN;
  const nX = (pad - m.nx) * p, nY = (nameTop - (m.ny - lift)) * p;
  const q = Math.min(1, Math.max(0, (p - 0.55) / 0.4));
  m.lb.style.left = `${pad}px`;
  m.lb.style.top = `${(nameTop - gapLN - m.lh).toFixed(1)}px`;
  m.lb.style.transform = q < 1 ? `translateY(${((1 - q) * 6).toFixed(1)}px)` : "";
  hero.style.setProperty("--bar", q.toFixed(3));
  nm.style.transform = p ? `translate(${nX.toFixed(1)}px, ${nY.toFixed(1)}px) scale(${lerp(1, sN).toFixed(4)})` : "";
}

function scrollChrome() {
  // The page can't scroll past its end, but iPhones bounce beyond both ends; clamp to the real range.
  const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const y = Math.min(maxY, Math.max(0, window.scrollY)), dy = y - SC.y;
  SC.y = y;
  // Header offset follows the scroll (0 = fully shown, SC.hdr = fully hidden). It can't be hidden
  // further than the page has scrolled, so near the top it's always attached. Frozen while the
  // player menu (which hangs from it) is open.
  if (!S.menu) SC.off = Math.min(SC.hdr, y, Math.max(0, SC.off + dy));
  const bar = document.querySelector(".topbar");
  if (bar) bar.style.transform = SC.off ? `translate3d(0, ${-SC.off}px, 0)` : "";
  document.body.classList.toggle("scrolled", y > 4);
  heroApply();
}
window.addEventListener("scroll", scrollChrome, { passive: true });
window.addEventListener("resize", () => { if (S.screen === "main") { heroMeasure(); scrollChrome(); } });
document.fonts?.ready?.then(() => { if (S.screen === "main") { heroMeasure(); scrollChrome(); } });

// ── Field map (Leaflet, loaded on demand) ───────────────────
// Check-ins are expected about every 12 hours.
//   under 12h → fresh (teal) · 12–24h → overdue (amber) · over 24h → stale (grey)
const CHECKIN_HOURS = 12;
const LATE_MS = CHECKIN_HOURS * 3600e3, STALE_MS = 2 * LATE_MS;
const freshness = (at) => { const age = now() - at; return age > STALE_MS ? "stale" : age > LATE_MS ? "late" : "fresh"; };
// Compact age for the map: "now", "23m", "4h", "2d".
function agoShort(ts) {
  const s = Math.max(0, Math.floor((now() - ts) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
const LEAFLET = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/";

function loadLeaflet() {
  if (S.leaflet) return S.leaflet;
  S.leaflet = new Promise((resolve, reject) => {
    const css = Object.assign(document.createElement("link"), { rel: "stylesheet", href: LEAFLET + "leaflet.min.css" });
    const js = Object.assign(document.createElement("script"), { src: LEAFLET + "leaflet.min.js" });
    js.onload = () => resolve(window.L);
    js.onerror = () => { S.leaflet = null; reject(new Error("Leaflet failed to load")); };
    document.head.append(css, js);
  });
  return S.leaflet;
}

// Scroll-friendly map. Until you interact with it, the map ignores one-finger swipes and the mouse
// wheel, so scrolling the page past it never pans or zooms it by accident (the pins are already
// fitted). Any deliberate interaction unlocks it: tapping or clicking anywhere on it (zoom buttons,
// a pin, the map itself), pinching, tapping a name in the check-in list, Recenter, or full screen.
// Once the map has scrolled fully out of view it locks again.
function mapSetActive(on) {
  S.mapActive = on;
  if (!S.map) return;
  S.map.dragging[on ? "enable" : "disable"]();
  S.map.scrollWheelZoom[on ? "enable" : "disable"]();
  S.mapEl.classList.toggle("map-locked", !on);
}
function mapLockSetup() {
  const el = S.mapEl;
  el.classList.add("map-locked");
  // A tap fires "click" only when the finger didn't move, so a scroll that starts on the map doesn't unlock it.
  el.addEventListener("click", () => { if (!S.mapActive) mapSetActive(true); }, true);
  el.addEventListener("touchstart", (e) => { if (e.touches.length > 1 && !S.mapActive) mapSetActive(true); }, { passive: true, capture: true });
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(([e]) => { if (!e.isIntersecting && !S.mapFull && S.mapActive) mapSetActive(false); }).observe(el);
  }
}

// Full screen map: a layer on <body> (outside #app, so live re-renders leave it alone) that the
// same map element moves into. A CSS overlay rather than the Fullscreen API, which iPhones lack.
function mapFullLayer() {
  let el = document.getElementById("map-full");
  if (S.mapFull && !el) {
    el = document.body.appendChild(Object.assign(document.createElement("div"), { id: "map-full", className: "map-full" }));
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Field map, full screen");
    el.innerHTML = `
      <div class="map-full-bar">
        <b>Field map</b>
        <span class="head-actions">
          <button type="button" class="btn btn-sm" data-act="fit-map">Recenter</button>
          <button type="button" class="btn btn-sm" data-act="map-full" aria-label="Exit full screen">${ICON.shrink}<span>Exit</span></button>
        </span>
      </div>
      <div class="map-full-slot"></div>`;
  } else if (!S.mapFull && el) el.remove();
  document.documentElement.classList.toggle("map-open", !!S.mapFull);
  return el?.querySelector(".map-full-slot");
}
function setMapFull(on) {
  S.mapFull = on;
  if (on) mapSetActive(true);
  mountMap();
  if (S.map) requestAnimationFrame(() => S.map.invalidateSize({ pan: false }));
  (on ? document.querySelector('#map-full [data-act="map-full"]') : document.querySelector('#map-slot [data-act="map-full"]'))?.focus({ preventScroll: true });
}

function mountMap() {
  let slot = document.getElementById("map-slot");
  if (!slot) { S.fitSig = null; if (S.mapFull) { S.mapFull = false; mapFullLayer(); } return; } // map hidden: refit when it comes back
  const full = mapFullLayer();
  if (S.mapFull) slot = full;
  // The map element is created once and moved into each re-render, so Leaflet keeps its state.
  if (!S.mapEl) { S.mapEl = document.createElement("div"); S.mapEl.className = "map"; }
  if (S.mapEl.parentNode !== slot) slot.prepend(S.mapEl);
  if (S.map) { S.map.invalidateSize(); updateMap(); return; }
  loadLeaflet().then((L) => {
    if (S.map) return;
    // Starts locked (see mapSetActive): one-finger swipes and the mouse wheel scroll the page.
    S.map = L.map(S.mapEl, { zoomControl: true, attributionControl: true, worldCopyJump: true, dragging: false, scrollWheelZoom: false })
      .setView([39.5, -98.35], 4);
    mapLockSetup();
    // Standard OpenStreetMap tiles (free, no key; darkened with CSS to match the theme).
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      // The page sets no-referrer for privacy; OSM's tile policy requires the site origin.
      referrerPolicy: "strict-origin-when-cross-origin",
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(S.map);
    updateMap();
  }).catch(() => {
    S.mapEl.innerHTML = '<p class="map-msg">Map couldn\'t load (offline?). The check-in list below still works.</p>';
  });
}

// ── "City, ST" labels via OpenStreetMap's Nominatim reverse geocoder ──
// Coordinates are rounded to 2 decimals (~1 km) before lookup, since only the town is needed.
// Results are cached on this device; requests are spaced ≥1 s apart per Nominatim's usage policy.
const GEO_STORE = "tagops-geo";
const geo = { cache: {}, failed: {}, queue: [], busy: false };
try { geo.cache = JSON.parse(localStorage.getItem(GEO_STORE)) || {}; } catch {}
const geoKey = (p) => `${p.lat.toFixed(2)},${p.lng.toFixed(2)}`;

function placeFor(p) {
  const k = geoKey(p);
  if (k in geo.cache) return geo.cache[k];
  const retryOk = !geo.failed[k] || Date.now() - geo.failed[k] > 10 * 60e3;
  if (retryOk && !geo.queue.includes(k)) { geo.queue.push(k); pumpGeo(); }
  return null;
}
async function pumpGeo() {
  if (geo.busy) return;
  geo.busy = true;
  while (geo.queue.length) {
    const k = geo.queue.shift();
    const [lat, lng] = k.split(",");
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&addressdetails=1&accept-language=en&lat=${lat}&lon=${lng}`,
        { referrerPolicy: "strict-origin-when-cross-origin" }, // Nominatim asks for the site origin
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const a = (await res.json()).address || {};
      const city = a.city || a.town || a.village || a.hamlet || a.municipality || a.suburb || a.county || "";
      const iso = a["ISO3166-2-lvl4"] || "";
      const region = iso.startsWith("US-") ? iso.slice(3) : a.state || (a.country_code || "").toUpperCase();
      geo.cache[k] = [city, region].filter(Boolean).join(", ");
      try { localStorage.setItem(GEO_STORE, JSON.stringify(geo.cache)); } catch {}
      updateMap();
    } catch (e) {
      geo.failed[k] = Date.now(); // offline or blocked: try again in 10 min, list still shows times
    }
    await new Promise((r) => setTimeout(r, 1100));
  }
  geo.busy = false;
}

function locListHTML(d) {
  const it = d?.it;
  return playerIds().map((id) => {
    const p = S.locs[id];
    const place = p ? placeFor(p) : null;
    return `
      <li class="loc-row ${p ? `${freshness(p.at)} can-focus` : "off"}" ${p ? `data-act="loc-focus" data-id="${esc(id)}" role="button" tabindex="0" aria-label="Show ${esc(name(id))} on the map"` : ""}>
        <span class="avatar sm ${id === it ? "hot" : ""}">${esc(initials(id))}</span>
        <span class="loc-main">
          <span class="loc-name">${esc(name(id))}${id === S.me ? " <i>You</i>" : ""}</span>
          ${place ? `<small class="loc-place">${esc(place)}</small>` : ""}
        </span>
        <span class="loc-time mono" ${p ? `title="Last check-in ${esc(fmtWhen(p.at))}"` : ""}>${p ? agoShort(p.at) : "Off"}</span>
      </li>`;
  }).join("");
}

function updateMap() {
  if (S.screen !== "main" || !S.game?.start) return;
  const d = derive(S.game);
  const list = document.getElementById("loc-list");
  if (list) list.innerHTML = locListHTML(d);
  const adminBlock = document.getElementById("admin-map-block");
  if (adminBlock) { // keep the stored check-in count current, without closing the Check-ins section
    const open = document.getElementById("admin-checkins")?.open;
    adminBlock.outerHTML = adminMapHTML();
    if (open) document.getElementById("admin-checkins").open = true;
  }
  const L = window.L;
  if (!S.map || !L) return;
  const pts = [];
  for (const id of playerIds()) {
    const p = S.locs[id];
    if (!p) { if (S.markers[id]) { S.markers[id].remove(); delete S.markers[id]; } continue; }
    const cls = `pin ${freshness(p.at)} ${id === d.it ? "it" : ""}`;
    const icon = L.divIcon({ className: "", html: `<div class="${cls}">${esc(initials(id))}</div>`, iconSize: [34, 34], iconAnchor: [17, 17] });
    const where = geo.cache[geoKey(p)];
    const tip = `${esc(name(id))}${id === d.it ? " · IT" : ""}${where ? ` · ${esc(where)}` : ""} · ${agoShort(p.at)}`;
    if (S.markers[id]) S.markers[id].setLatLng([p.lat, p.lng]).setIcon(icon).setTooltipContent(tip);
    else S.markers[id] = L.marker([p.lat, p.lng], { icon }).bindTooltip(tip, { direction: "top", offset: [0, -16] }).addTo(S.map);
    pts.push([p.lat, p.lng]);
  }
  // Re-zoom to show everyone whenever the set of check-ins changes (someone new appears,
  // moves, or stops sharing). "Recenter" does the same on demand after manual panning.
  // Each player's check-in arrives from the database separately, a moment apart. Leaflet ignores
  // a new zoom while an earlier zoom animation is still running, so refitting on every arrival
  // could stop partway with only some players in view. Wait until arrivals settle, then fit once.
  const sig = pts.map((p) => p.join(",")).join("|");
  if (sig !== S.fitSig) {
    S.fitSig = sig;
    clearTimeout(S.fitTimer);
    S.fitTimer = setTimeout(() => fitMap(null, false), 350);
  }
}

function fitMap(pts, animate = true) {
  if (!S.map) return;
  pts = pts || playerIds().map((id) => S.locs[id]).filter(Boolean).map((p) => [p.lat, p.lng]);
  if (!pts.length) return;
  // Leaflet drops a zoom requested while another zoom animation is running (even with
  // animate: false), so wait for that one to finish, then fit.
  if (S.map._animatingZoom) { S.map.once("zoomend", () => fitMap(pts, animate)); return; }
  S.map.invalidateSize();
  S.map.stop(); // end any pan or fly in progress
  // One person → close-up of their area; several → the smallest view containing all of them.
  if (pts.length === 1) S.map.setView(pts[0], 14, { animate });
  else S.map.fitBounds(pts, { padding: [36, 36], maxZoom: 15, animate });
}

// Tapping a name in the check-in list: glide to that player's marker and show its label.
function focusPlayer(id) {
  const p = S.locs[id], m = S.markers[id];
  if (!S.map || !p || !m) return;
  mapSetActive(true);
  clearTimeout(S.fitTimer); // don't let a pending auto-fit pull the view away again
  // Bring the map on screen first if the list was scrolled below it (phones).
  const r = S.mapEl.getBoundingClientRect();
  if (r.top < 0 || r.bottom > window.innerHeight) S.mapEl.scrollIntoView({ behavior: "smooth", block: "center" });
  Object.values(S.markers).forEach((x) => x !== m && x.closeTooltip());
  if (S.map._animatingZoom) { S.map.once("zoomend", () => focusPlayer(id)); return; }
  S.map.invalidateSize();
  S.map.stop();
  const zoom = Math.max(S.map.getZoom(), 13);
  S.map.once("moveend", () => m.openTooltip());
  S.map.flyTo([p.lat, p.lng], zoom, { duration: 0.8 });
  m.openTooltip(); // also show it right away, in case the map doesn't need to move
}

// ── Location sharing setup ───────────────────────────────────
function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const pingBody = (key, src = "ios-shortcut") =>
  `{"k":"${key}","pos":{"lat":LAT,"lng":LNG,"at":{".sv":"timestamp"},"src":"${src}"}}`;

async function openLocModal() {
  S.locModal = true; S.locKey = undefined; S.locMsg = "";
  renderModal();
  try { S.locKey = (await S.backend.getLocationKey(S.me)) || null; }
  catch (e) { console.error(e); S.locKey = null; S.locMsg = "Couldn't check your sharing status. Did you publish the latest database rules?"; }
  renderModal();
}

async function locAction(fn) {
  if (S.locBusy) return;
  S.locBusy = true;
  try { await fn(); } catch (e) { console.error(e); S.locMsg = `✗ ${e.message || e.code}`; }
  finally { S.locBusy = false; renderModal(); }
}

// ── Manual check-in ("Check in" on the Field map, "Check in now" in the Location panel) ──
// Reads this device's location and posts it exactly like the phone automation does.
const checkinBtn = () =>
  `<button class="btn btn-sm btn-primary" data-act="checkin" ${S.checkin ? "disabled" : ""}>${S.checkin ? "Locating…" : "Check in"}</button>`;
function setCheckin(on) {
  S.checkin = on;
  document.querySelectorAll('.map-card [data-act="checkin"]').forEach((b) => { b.outerHTML = checkinBtn(); });
}

async function checkInNow(fromModal = false) {
  if (S.checkin) return;
  const report = (msg) => { if (fromModal && S.locModal) { S.locMsg = msg; renderModal(); } else toast(msg); };
  if (!navigator.geolocation) return report("✗ This browser can't read your location.");
  setCheckin(true);
  if (fromModal) report("Getting this device's location…");
  try {
    if (S.locKey === undefined || S.locKey === null) S.locKey = (await S.backend.getLocationKey(S.me)) || null;
  } catch (e) { console.error(e); S.locKey = null; }
  if (!S.locKey) {
    // Not sharing yet: open the Location panel so they can turn it on first.
    setCheckin(false);
    S.locModal = true; S.locMsg = "Turn on sharing first. Then you can check in anytime with one tap.";
    return renderModal();
  }
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      try {
        await S.backend.sendPing(S.me, S.locKey, +pos.coords.latitude.toFixed(5), +pos.coords.longitude.toFixed(5), "app");
        report(mapEnabled() || isAdmin()
          ? "✓ Checked in. Your spot on the Field map is updated."
          : "✓ Checked in and recorded. (The map is hidden right now, so you won't see it yet.)");
      } catch (e) {
        console.error(e);
        report(`✗ Check-in failed (${e.message || e.code}).`);
      } finally { setCheckin(false); }
    },
    (err) => {
      setCheckin(false);
      report(err.code === 1
        ? "✗ Location permission is off. Allow location for this site (or the installed app) in your settings, then try again."
        : `✗ Couldn't get your location (${err.message}). Try again.`);
    },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
  );
}

function locModalHTML() {
  const msg = (mapEnabled() ? "" : '<p class="loc-msg">An admin has hidden the Field map for now. Your check-ins are still recorded and will show again when it\'s back on.</p>')
    + (S.locMsg ? `<p class="loc-msg">${esc(S.locMsg)}</p>` : "");
  if (S.locKey === undefined) return `<span class="eyebrow">Location sharing</span><h2>Checking…</h2><div class="loader" style="margin-top:16px"></div>`;
  if (!S.locKey) {
    return `<span class="eyebrow">Location sharing · Off</span>
      <h2>Share your location with the squad?</h2>
      <p>Check in from the app whenever you like, and optionally have your phone check in about every ${CHECKIN_HOURS} hours from an automation you set up yourself. Only the 7 signed-in players can see it, and only your <b>latest</b> check-in is kept, with no history.</p>
      <p style="margin-top:10px">You can stop anytime here, or by deleting the automation on your phone. Details and limits: <a href="privacy.html" target="_blank" rel="noopener">Privacy &amp; data</a>.</p>
      ${msg}
      <div class="actions"><button class="btn btn-ghost" data-act="loc-close">Not now</button>
      <button class="btn btn-primary" data-act="loc-start">Turn on sharing</button></div>`;
  }
  const url = S.backend.pingEndpoint(S.me);
  return `<span class="eyebrow">Location sharing · On</span>
    <h2>Your check-ins</h2>
    <p><b>Check in now</b> sends this device's current location. You can also use <b>Check in</b> on the Field map anytime.</p>
    ${msg}
    <div class="actions">
      <button class="btn btn-primary" data-act="loc-test" ${S.checkin ? "disabled" : ""}>Check in now</button>
    </div>
    <h3 class="sub-h">Automatic check-ins (optional)</h3>
    <p>To check in every ${CHECKIN_HOURS} hours without opening the app, put these into a Shortcut (iPhone/iPad) or automation app (Android). Keep the key private: anyone with it could post a fake location for you.</p>
    <div class="codefield"><div class="codehead"><b>1 · URL</b> <span class="mono dim">Method: PUT</span><button class="btn btn-sm" data-act="copy" data-copy="url">Copy</button></div><code>${esc(url)}</code></div>
    <div class="codefield"><div class="codehead"><b>2 · Request body</b><button class="btn btn-sm" data-act="copy" data-copy="body">Copy</button></div><code>${esc(pingBody(S.locKey))}</code>
      <small>Replace <b>LAT</b> and <b>LNG</b> with the Latitude and Longitude variables from <i>Get Current Location</i>.</small></div>
    <div class="actions">
      <a class="btn" href="LOCATION-SHARING.md" target="_blank" rel="noopener">Shortcut setup guide</a>
    </div>
    <div class="actions" style="margin-top:8px">
      <button class="btn btn-sm btn-ghost" data-act="loc-regen">New key</button>
      <button class="btn btn-sm btn-ghost" data-act="loc-stop">Stop sharing</button>
      <button class="btn btn-sm" data-act="loc-close">Close</button>
    </div>`;
}

function adminHTML(d, p) {
  const others = playerIds().filter((i) => i !== S.me);
  const r = S.lastReset;
  // Each tool group is its own collapsible section; which ones are open survives live re-renders (by id).
  const sec = (id, title, meta, body) => `
        <details class="admin-sec" id="${id}">
          <summary><span class="sec-title">${title}</span><span class="sec-meta">${meta}</span>${ICON.chevron}</summary>
          <div class="sec-body">${body}</div>
        </details>`;
  return `
    <details class="card admin-card" id="admin-console">
      <summary class="card-head"><h2>Command console</h2><span class="mono dim">Admin only ▾</span></summary>
      <div class="admin-sections">
        ${sec("sec-pw", "Password reset", r ? `<span class="badge">New password ready</span>` : "", adminResetHTML(others, r))}
        ${sec("sec-log", "Tag log management", p ? `<span class="badge badge-audit">1 pending</span>` : "", adminTagLogHTML(d, p))}
        ${sec("sec-features", "Player features", "", adminMapHTML())}
        ${sec("sec-notify", "Notifications", notifyMeta(), adminNotifyHTML())}
      </div>
    </details>`;
}

function adminResetHTML(others, r) {
  return `
          ${r ? `<div class="warnbox" style="margin-bottom:12px">
              <b>${esc(name(r.pid))}</b>'s new password: <code class="mono">${esc(r.pw)}</code>
              <div class="actions" style="margin-top:10px"><button class="btn btn-sm" data-act="copy-reset">Copy message</button>
              <button class="btn btn-sm btn-ghost" data-act="clear-reset">Done</button></div></div>` : ""}
          <form id="reset-form" autocomplete="off" style="display:grid;gap:10px">
            <select class="field" name="pid" aria-label="Player">${others.map((id) => `<option value="${esc(id)}">${esc(name(id))}</option>`).join("")}</select>
            <div style="display:flex;gap:8px">
              <input class="field" name="pw" type="text" minlength="6" required spellcheck="false" placeholder="New password" aria-label="New password">
              <button class="btn btn-sm" type="button" data-act="gen-pw">Generate</button>
            </div>
            <button class="btn btn-primary" type="submit">Reset password</button>
            <p class="err" role="alert"></p>
          </form>
          <p class="hint">Signs them out everywhere. To change your own password, use <b>Password</b> in your menu (tap your name, top right).</p>`;
}

function adminTagLogHTML(d, p) {
  const last = d.last;
  return `
        <div class="sec-grid">
          <div class="admin-block">
            <h3>Pending tag</h3>
            ${p ? `<p>${esc(name(p.from))} → ${esc(name(p.to))} · ${p.status === "audit" ? "in audit" : "awaiting reply"} · ${fmtWhen(p.at)}</p>
                <div class="actions"><button class="btn btn-sm" data-act="admin-void">Void it</button>
                <button class="btn btn-sm btn-primary" data-act="admin-confirm">Force confirm</button></div>`
              : `<p class="dim">Nothing pending.</p>`}
          </div>
          <div class="admin-block">
            <h3>Undo last tag</h3>
            ${last && !p ? `<p>${esc(name(last.from))} → ${esc(name(last.to))} · ${fmtWhen(last.at)}</p>
                <div class="actions"><button class="btn btn-sm" data-act="admin-undo">Undo this tag</button></div>
                <p class="hint">IT goes back to ${esc(name(last.from))} and their timer resumes from the original time.</p>`
              : `<p class="dim">${p ? "Resolve the pending tag first." : "No tags to undo."}</p>`}
          </div>
          ${adminLogHTML(d, p)}
        </div>`;
}

// An iOS-style on/off switch row for a player-facing feature (meta/settings/<key>).
function switchRow(key, label, on, onText, offText) {
  return `
      <div class="switch-row">
        <div class="switch-text"><b>${label}</b><small>${on ? onText : offText}</small></div>
        <button type="button" class="switch" role="switch" aria-checked="${on}" aria-label="Show ${label} to players"
          data-act="admin-switch" data-key="${key}" data-label="${label}"><span class="switch-knob"></span></button>
      </div>`;
}
function adminMapHTML() {
  const count = Object.values(S.locs).filter(Boolean).length;
  return `
    <div class="admin-block" id="admin-map-block">
      ${switchRow("mapEnabled", "Field map", mapEnabled(), "Visible to all players.", "Hidden from players. Admins still see it, and check-ins are still recorded.")}
      ${switchRow("webEnabled", "Tag web", webEnabled(), "Visible to all players.", "Hidden from players. Admins still see it.")}
      <details class="admin-sub" id="admin-checkins">
        <summary><span>Check-ins</span><span class="mono dim">${count} stored ▾</span></summary>
        <p>Each sharing player's latest location. Clearing removes them all; players who are still sharing reappear at their next check-in.</p>
        <div class="actions">
          <button class="btn btn-sm btn-ghost" data-act="admin-clear-locs" ${count ? "" : "disabled"}>Clear all check-ins</button>
        </div>
      </details>
    </div>`;
}

// <input type="datetime-local"> works in local time without seconds.
const toLocalInput = (ts) => new Date(ts - new Date(ts).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const fromLocalInput = (v) => new Date(v).getTime();

function adminLogHTML(d, p) {
  const ids = playerIds();
  const opts = (sel) => ids.map((id) => `<option value="${esc(id)}" ${id === sel ? "selected" : ""}>${esc(name(id))}</option>`).join("");
  const nowMax = toLocalInput(now());
  return `
    <div class="admin-block sec-wide">
      <h3>Log a past tag</h3>
      ${p ? '<p class="dim">Resolve the pending tag first.</p>' : `
      <form id="log-form" autocomplete="off" style="display:grid;gap:10px">
        <div class="log-row">
          <select class="field" id="lg-from" name="from" data-keep aria-label="Tagger">${opts(d.it)}</select>
          <span class="dim mono">tagged</span>
          <select class="field" id="lg-to" name="to" data-keep aria-label="Tagged player">${opts(ids.find((i) => i !== d.it))}</select>
        </div>
        <input class="field" type="datetime-local" id="lg-at" name="at" data-keep required max="${nowMax}" aria-label="When it happened">
        <button class="btn btn-primary" type="submit">Add to history</button>
        <p class="err" role="alert"></p>
      </form>
      <p class="hint">The tagger must have been IT at that moment. To backfill several tags, enter them oldest first.
        Entries are marked "Logged by admin" in the history.</p>
      <details class="subdetails" id="admin-start">
        <summary>Game start (who was IT first, and when)</summary>
        <form id="start-form" autocomplete="off" style="display:grid;gap:10px;margin-top:10px">
          <select class="field" id="st-it" name="it" data-keep aria-label="Starting IT">${opts(S.game.start.it)}</select>
          <input class="field" type="datetime-local" id="st-at" name="at" data-keep required max="${nowMax}" value="${toLocalInput(S.game.start.at)}" aria-label="Start time">
          <button class="btn" type="submit">Save game start</button>
          <p class="err" role="alert"></p>
        </form>
        <p class="hint">Move the start earlier if you're logging tags from before the app was set up.</p>
      </details>`}
    </div>`;
}

// ── Custom notifications (admin) ──
// The admin writes a message for one day and picks who gets it: the whole squad, a role (worked out
// when it's sent), or chosen players. It either replaces that day's daily brief for those players or
// goes out at its own hour, in each player's time zone. tools/send-briefs.mjs does the sending (see
// js/briefs.js for the stored shape). The list shows what's still to come; past days drop off.
const fieldKey = (f, el) => `${f.id}.${el.name}${el.type === "checkbox" ? "=" + el.value : ""}`;
const todayLocal = () => localParts(now(), myTz()).date;
const noticePast = (n) => !n?.date || Date.parse(n.date + "T00:00:00Z") + 2 * 864e5 < now();
// Ones that are two days past are deleted (the sender does this too), so the list stays short.
function pruneNotices() {
  for (const [id, n] of Object.entries(S.notices || {})) if (noticePast(n)) S.backend.removeNotice(id).catch(() => {});
}
const dayLabel = (date) => {
  const t = todayLocal(), tm = localParts(now() + 864e5, myTz()).date;
  if (date === t) return "Today";
  if (date === tm) return "Tomorrow";
  const [y, m, dd] = date.split("-").map(Number);
  return new Date(y, m - 1, dd).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
};
const audLabel = (a) => a?.type === "role" ? NOTICE_ROLES[a.role] || "A role"
  : a?.type === "players" ? Object.keys(a.players || {}).filter((id) => a.players[id]).map((id) => name(id).split(" ")[0]).join(", ") || "Nobody"
  : "Whole squad";
const markTags = (s) => esc(s).replace(/\{(\w+)\}/g, (m, k) => (k in NOTICE_TAGS ? `<span class="ph">${m}</span>` : m));

// ── Notifications section: who has Alerts on, instant delivery, and the scheduler ──
// pushInfo/<player>/<device> is a summary of each daily-brief signup (hour, time zone, last brief date),
// readable by admins. It never includes the push address or keys, which stay readable only by their owner.
const tzCity = (tz) => String(tz || "").split("/").pop().replace(/_/g, " ");
const pushDevices = (id) => Object.values((S.pushInfo || {})[id] || {}).filter((x) => x && typeof x.hour === "number");
function notifyMeta() {
  const t = todayLocal();
  const up = Object.values(S.notices || {}).filter((n) => n?.date >= t).length;
  const on = S.pushInfo ? playerIds().filter((id) => pushDevices(id).length).length : null;
  return [on == null ? "" : `${on}/${playerIds().length} on`, up ? `${up} upcoming` : ""].filter(Boolean).join(" · ");
}
function adminNotifyHTML() {
  return `
        <div class="admin-block">
          <h3>Who gets notifications</h3>
          ${adminPushStatusHTML()}
        </div>
        ${adminNoticesHTML()}
        ${adminInstantHTML()}`;
}
function adminPushStatusHTML() {
  if (S.pushInfo === false) return `<p class="dim">Not available yet. Publish the latest <code>database.rules.json</code> in Firebase (it adds <code>pushInfo</code>).</p>`;
  if (!S.pushInfo) return `<p class="dim">Loading…</p>`;
  const t = todayLocal(), y = localParts(now() - 864e5, myTz()).date;
  const lastLabel = (d) => (d === t ? "today" : d === y ? "yesterday" : dayLabel(d));
  return `<ul class="push-status">${playerIds().map((id) => {
    const devs = pushDevices(id);
    const times = [...new Set(devs.map((x) => `${hourLabel(x.hour)} ${tzCity(x.tz)}`))];
    const last = devs.map((x) => x.last).filter(Boolean).sort().pop();
    return `<li class="${devs.length ? "on" : "off"}">
        <span class="ps-name">${esc(name(id))}</span>
        <span class="ps-state">${devs.length ? `On${devs.length > 1 ? ` · ${devs.length} devices` : ""}` : "Off"}</span>
        <span class="ps-detail">${devs.length ? `${esc(times.join(", "))}${last ? ` · last brief ${esc(lastLabel(last))}` : ""}` : "No Alerts on any device"}</span>
      </li>`;
  }).join("")}</ul>
  <p class="hint">Each player's chosen hour in their own time zone. Turned on and off by each player under <b>Alerts</b>.</p>`;
}

// "Send immediately" starts the sending job right away through GitHub's API, using a token saved only in
// this browser (never in Firebase or the repo). It's the same kind of token as the cron-job.org one: it can
// only start, cancel or delete runs of this repo's workflows. Without it, the job picks it up within the hour.
const GH_KEY = "gh";
function ghConfig() {
  let c = {};
  try { c = JSON.parse(store.get(GH_KEY) || "{}"); } catch {}
  const pages = location.hostname.endsWith(".github.io") ? `${location.hostname.split(".")[0]}/${location.pathname.split("/")[1] || location.hostname}` : "";
  return { token: c.token || "", repo: c.repo || pages, wf: c.wf || "daily-brief-notif.yml" };
}
function adminInstantHTML() {
  const gh = ghConfig();
  return `
        <details class="admin-sub" id="admin-instant">
          <summary><span>Instant delivery</span><span class="mono dim">${gh.token ? "On for this device" : "Not set up"} ▾</span></summary>
          <p>"Send immediately" saves the notification and starts the sending job right away, so it arrives in about a minute.
            That needs a GitHub token saved on this device. Without one it still works, but it goes out at the next hourly run.</p>
          ${gh.token ? `<p class="ps-ok">Token saved in this browser for <b>${esc(gh.repo)}</b> (${esc(gh.wf)}).</p>
            <div class="actions"><button type="button" class="btn btn-sm btn-ghost" data-act="gh-remove">Remove token from this device</button></div>`
          : `<form id="gh-form" autocomplete="off" class="notice-form" style="margin-top:10px">
            <label class="mini">GitHub token<input class="field" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…"></label>
            <div class="notice-row">
              <label class="mini">Repository<input class="field" name="repo" spellcheck="false" placeholder="owner/repo" value="${esc(gh.repo)}"></label>
              <label class="mini">Workflow file<input class="field" name="wf" spellcheck="false" value="${esc(gh.wf)}"></label>
            </div>
            <button class="btn" type="submit">Save on this device</button>
            <p class="err" role="alert"></p>
          </form>`}
          <p class="hint">Use a fine-grained token limited to this repository with only <b>Actions: Read and write</b> (the cron-job.org one works).
            It's kept in this browser's storage and sent only to GitHub. Anyone using this browser could start the job with it,
            which is all it allows. Remove it if you sign in on a shared device.</p>
        </details>`;
}
async function ghDispatch() {
  const gh = ghConfig();
  if (!gh.token || !/^[\w.-]+\/[\w.-]+$/.test(gh.repo)) return { skipped: true };
  try {
    const res = await fetch(`https://api.github.com/repos/${gh.repo}/actions/workflows/${encodeURIComponent(gh.wf)}/dispatches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${gh.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      body: JSON.stringify({ ref: "main" }),
    });
    return res.status === 204 ? { ok: true } : { error: `GitHub answered HTTP ${res.status}` };
  } catch { return { error: "couldn't reach GitHub" }; }
}

function adminNoticesHTML() {
  const ids = playerIds();
  const t = todayLocal();
  const list = Object.entries(S.notices || {}).map(([id, n]) => ({ id, ...n }))
    .filter((n) => n.date >= t)
    .sort((a, b) => !!b.asap - !!a.asap || a.date.localeCompare(b.date) || (a.hour ?? -1) - (b.hour ?? -1) || (a.at || 0) - (b.at || 0));
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${hourLabel(h)}</option>`).join("");
  const tags = Object.entries(NOTICE_TAGS).map(([k, v]) =>
    `<button type="button" class="tag-chip" data-act="notice-tag" data-tag="{${k}}" title="${esc(v)}">{${k}}</button>`).join("");
  return `
        <div class="admin-block" id="admin-notices">
          <h3>Custom notifications</h3>
          <form id="notice-form" autocomplete="off" class="notice-form">
            <div class="notice-row">
              <label class="mini">Day<input class="field" type="date" name="date" required min="${t}" value="${t}"></label>
              <label class="mini">Time<select class="field" name="hour"><option value="">With daily brief</option>${hours}</select></label>
            </div>
            <label class="mini">Send to
              <select class="field" name="aud">
                <option value="all">Whole squad</option><option value="role">By role</option><option value="players">Specific players</option>
              </select></label>
            <label class="mini notice-role" hidden>Role
              <select class="field" name="role">${Object.entries(NOTICE_ROLES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select></label>
            <fieldset class="notice-players" hidden><legend class="mini">Players</legend>
              ${ids.map((id) => `<label class="pick"><input type="checkbox" name="players" value="${esc(id)}"><span>${esc(name(id).split(" ")[0])}</span></label>`).join("")}
            </fieldset>
            <label class="mini">Title <span class="dim">(optional)</span><input class="field" name="title" maxlength="80" placeholder="Default: who's IT"></label>
            <label class="mini">Message<textarea class="field" name="body" rows="3" maxlength="240" required placeholder="e.g. Happy birthday {you}! {it} has been IT for {dur}, so stay sharp at the party."></textarea></label>
            <div class="tag-chips" aria-label="Insert a placeholder">${tags}<span class="mini dim notice-count"></span></div>
            <div class="notice-preview" aria-live="polite"></div>
            <div class="notice-actions">
              <button class="btn btn-primary" type="submit">Schedule notification</button>
              <button class="btn" type="button" data-act="notice-now">Send immediately</button>
            </div>
            <div class="notice-confirm" role="alertdialog" aria-label="Confirm sending now" hidden></div>
            <p class="err" role="alert"></p>
          </form>
          <p class="hint">Times are each player's own time zone and arrive within about 10 minutes of the hour. "With daily brief"
            replaces that day's brief for those players (if their brief already went out, it's sent at the next hourly run).
            <b>Send immediately</b> ignores Day and Time. Roles are worked out when it's sent. Only players with <b>Alerts</b> on receive it.</p>
          <div class="notice-list">
            <div class="mini dim notice-list-head">Upcoming · ${list.length}</div>
            ${list.length ? list.map((n) => {
              const sent = Object.keys(n.sent || {}).length;
              return `<div class="notice-item">
                <div class="notice-meta"><b>${n.asap ? "Now" : dayLabel(n.date)}</b><span>${n.asap ? "Sent immediately" : n.hour == null ? "With daily brief" : hourLabel(n.hour)}</span><span>${esc(audLabel(n.aud))}</span>${sent ? `<span class="badge">Sent · ${sent}</span>` : n.asap ? `<span class="badge badge-audit">Waiting for the job</span>` : ""}</div>
                ${n.title ? `<div class="notice-title">${markTags(n.title)}</div>` : ""}
                <div class="notice-body">${markTags(n.body)}</div>
                <button type="button" class="btn btn-sm btn-ghost notice-del" data-act="notice-del" data-id="${esc(n.id)}" aria-label="Delete this notification">Delete</button>
              </div>`;
            }).join("") : `<p class="dim">Nothing scheduled.</p>`}
          </div>
        </div>`;
}

// Reads the scheduler form into the stored shape (or an error message). `asap`: Send immediately
// (today, no hour; the job sends it on its next run).
function noticeFromForm(f, asap = false) {
  const aud = f.aud.value;
  const players = Object.fromEntries([...f.querySelectorAll('input[name="players"]:checked')].map((c) => [c.value, true]));
  const n = {
    date: asap ? todayLocal() : f.date.value, body: f.body.value.trim(), title: f.title.value.trim(),
    aud: aud === "role" ? { type: "role", role: f.role.value } : aud === "players" ? { type: "players", players } : { type: "all" },
  };
  if (asap) n.asap = true;
  else if (f.hour.value !== "") n.hour = +f.hour.value;
  if (!n.title) delete n.title;
  const err = !/^\d{4}-\d{2}-\d{2}$/.test(n.date) ? "Pick a day."
    : n.date < todayLocal() ? "That day has already passed."
    : !n.body ? "Write a message."
    : aud === "players" && !Object.keys(players).length ? "Pick at least one player." : "";
  return { n, err };
}

// Shows the role / player pickers that apply, the character count, a live preview, and the
// "Send immediately" confirmation while it's open.
function noticeSync() {
  const f = document.getElementById("notice-form");
  if (!f) return;
  f.querySelector(".notice-role").hidden = f.aud.value !== "role";
  f.querySelector(".notice-players").hidden = f.aud.value !== "players";
  f.querySelector(".notice-count").textContent = `${f.body.value.length}/240`;
  const box = f.querySelector(".notice-preview");
  const state = briefState(S.game);
  const { n } = noticeFromForm(f);
  const ids = playerIds();
  // Confirmation step for Send immediately.
  const conf = f.querySelector(".notice-confirm");
  conf.hidden = !S.noticeConfirm;
  f.querySelector(".notice-actions").hidden = !!S.noticeConfirm;
  if (S.noticeConfirm && state) {
    const reach = ids.filter((id) => noticeIsFor(n, id, state));
    const withAlerts = S.pushInfo ? reach.filter((id) => pushDevices(id).length) : null;
    const instant = !!ghConfig().token;
    conf.innerHTML = `
      <b>Send this now?</b>
      <span>To ${esc(audLabel(n.aud))}${withAlerts ? `: ${withAlerts.length ? esc(withAlerts.map((id) => name(id).split(" ")[0]).join(", ")) : "nobody"} ${withAlerts.length === 1 ? "has" : "have"} Alerts on` : ""}.
        ${instant ? "It should arrive in about a minute." : "Instant delivery isn't set up on this device, so it goes out at the next hourly run."}
        This can't be unsent.</span>
      <div class="notice-actions">
        <button type="button" class="btn btn-ghost" data-act="notice-now-cancel">Cancel</button>
        <button type="button" class="btn btn-primary" data-act="notice-now-go" ${withAlerts && !withAlerts.length ? "disabled" : ""}>Yes, send now</button>
      </div>`;
  }
  if (!state || !n.body) { box.innerHTML = ""; return; }
  // Preview as the first player it would reach right now.
  const reader = [S.me, ...ids].find((id) => noticeIsFor(n, id, state));
  if (!reader) {
    box.innerHTML = `<span class="dim">${n.aud.type === "players" ? "Pick players to see a preview." : `Right now this wouldn't reach anyone${n.aud.role === "by" ? " (nobody has tagged yet)" : ""}.`}</span>`;
    return;
  }
  const names = Object.fromEntries(ids.map((id) => [id, name(id)]));
  const msg = buildNotice({ notice: { ...n, id: "preview" }, pid: reader, state, names, date: n.date || todayLocal(), now: now() });
  box.innerHTML = `<span class="mini dim">Preview for ${esc(name(reader).split(" ")[0])}</span><b>${esc(msg.title)}</b><span>${esc(msg.body)}</span>`;
}

async function submitNotice(f, asap = false) {
  const $err = f.querySelector(".err");
  const { n, err } = noticeFromForm(f, asap);
  if (err) { $err.textContent = err; S.noticeConfirm = false; noticeSync(); return; }
  $err.textContent = "";
  // Clear the text first: saving re-renders the console, which would otherwise put the old text back.
  const typed = { body: f.body.value, title: f.title.value };
  f.body.value = ""; f.title.value = "";
  S.noticeConfirm = false;
  noticeSync();
  try {
    await S.backend.addNotice({ ...n, at: now(), by: S.me });
  } catch (e) {
    console.error(e);
    const g = document.getElementById("notice-form");
    if (g) { g.body.value = typed.body; g.title.value = typed.title; noticeSync(); g.querySelector(".err").textContent = "Couldn't save it. Check your connection (and that the database rules include notices)."; }
    return;
  }
  if (!asap) { toast(`Scheduled for ${dayLabel(n.date) === "Today" ? "today" : dayLabel(n.date)}.`); return; }
  const r = DEMO ? { demo: true } : await ghDispatch();
  toast(r.ok ? "Sending now. It should arrive in about a minute."
    : r.demo ? "Saved (demo: nothing is actually sent)."
    : r.skipped ? "Saved. It goes out at the next hourly run."
    : `Saved, but ${r.error}. It goes out at the next hourly run.`);
}

function saveGh(f) {
  const token = f.token.value.trim(), repo = f.repo.value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, ""), wf = f.wf.value.trim();
  const $err = f.querySelector(".err");
  $err.textContent = !token ? "Paste the token." : !/^[\w.-]+\/[\w.-]+$/.test(repo) ? "Repository should look like owner/repo." : !/\.ya?ml$/.test(wf) ? "Workflow file should end in .yml." : "";
  if ($err.textContent) return;
  f.token.value = ""; // don't keep it in the form (re-renders copy form fields)
  store.set(GH_KEY, JSON.stringify({ token, repo, wf }));
  renderMain();
  toast("Saved on this device.");
}

// Checks that a tag history makes sense: times strictly increase, nobody tags themselves,
// each tagger was IT at that moment, and nothing is in the future. Returns null or { index, msg }.
function checkChain(start, log) {
  if (start.at > now() + 60000) return { index: -1, msg: "The game start can't be in the future." };
  let it = start.it, prev = start.at;
  for (let i = 0; i < log.length; i++) {
    const t = log[i];
    if (t.from === t.to) return { index: i, msg: "A player can't tag themselves." };
    if (t.at <= prev) return { index: i, msg: `${fmtWhen(t.at)} isn't after ${i ? "the previous tag" : "the game start"} (${fmtWhen(prev)}).${i ? "" : " To log older tags, move the Game start earlier first (below)."}` };
    if (t.from !== it) return { index: i, msg: `At ${fmtWhen(t.at)}, ${name(it)} was IT, not ${name(t.from)}.` };
    if (t.at > now() + 60000) return { index: i, msg: "That time is in the future." };
    it = t.to; prev = t.at;
  }
  return null;
}
function withInserted(log, entry) {
  const out = [...log];
  let i = out.findIndex((t) => t.at > entry.at);
  if (i < 0) i = out.length;
  out.splice(i, 0, entry);
  return { log: out, index: i };
}
function explainLogError(err, insertedAt, log) {
  if (!err) return null;
  if (err.index > insertedAt) {
    const nx = log[err.index];
    return `That conflicts with the existing history: the next recorded tag (${name(nx.from)} → ${name(nx.to)}, ${fmtWhen(nx.at)}) needs ${name(nx.from)} to be IT at that point. Log tags in order, or undo later ones first.`;
  }
  return err.msg;
}

function submitLog(form) {
  const $err = form.querySelector(".err");
  if (!form.at.value) { $err.textContent = "Pick when it happened."; return; }
  const entry = { from: form.from.value, to: form.to.value, at: fromLocalInput(form.at.value), confirmedAt: now(), via: "manual", by: S.me };
  const { log, index } = withInserted(toArr(S.game.log), entry);
  const msg = explainLogError(checkChain(S.game.start, log), index, log);
  if (msg) { $err.textContent = msg; return; }
  if (!confirm(`Add to history: ${name(entry.from)} tagged ${name(entry.to)} at ${fmtWhen(entry.at)}?`)) return;
  $err.textContent = "";
  form.at.value = "";
  run(ops.adminLog(entry)).then((ok) => ok && toast("Tag added to history."));
}

function submitStart(form) {
  const $err = form.querySelector(".err");
  const start = { it: form.it.value, at: fromLocalInput(form.at.value) };
  const err = checkChain(start, toArr(S.game.log));
  if (err) { $err.textContent = err.index < 0 ? err.msg : `That doesn't fit the recorded tags: ${err.msg}`; return; }
  if (!confirm(`Set the game start to ${name(start.it)} at ${fmtWhen(start.at)}? Everyone's totals will be recalculated.`)) return;
  $err.textContent = "";
  run(ops.adminStart(start)).then((ok) => ok && toast("Game start updated."));
}

function targetsHTML(d) {
  const lt = liveTotals(d);
  const others = playerIds().filter((i) => i !== S.me);
  return `
    <section class="card targets-card">
      <div class="card-head"><h2>Select target</h2><span class="mono dim">${others.length} agents in field</span></div>
      <div class="targets">
        ${others.map((id) => `
          <div class="target">
            <div class="avatar">${esc(initials(id))}</div>
            <div class="t-info"><b>${esc(name(id))}</b><small class="mono">Total IT ${fmtDur(lt[id] || 0)}</small></div>
            <button class="btn btn-tag" data-act="tag" data-id="${esc(id)}">Tag</button>
          </div>`).join("")}
      </div>
      <p class="hint">Only tag after real contact. Your target has to confirm it, or the squad votes on it.</p>
    </section>`;
}

function pendingHTML(p) {
  if (!p) return "";
  const from = `<b>${esc(name(p.from))}</b>`, to = `<b>${esc(name(p.to))}</b>`;
  if (p.status === "awaiting") {
    let title, actions = "";
    if (p.from === S.me) {
      title = `Waiting for ${to} to confirm your tag`;
      actions = `<button class="btn" data-act="retract">Retract tag</button>`;
    } else if (p.to === S.me) {
      title = `${from} says they tagged you`;
      actions = `<button class="btn btn-ghost" data-act="dispute">Dispute</button>
                 <button class="btn btn-primary" data-act="accept">Accept tag</button>`;
    } else {
      title = `${from} reports a tag on ${to}`;
    }
    return `
      <section class="card alert-card">
        <span class="eyebrow"><span class="pulse"></span>Tag pending confirmation</span>
        <div class="alert-title">${title}</div>
        <div class="alert-meta">Reported <span data-ago="${p.at}">${ago(p.at)}</span> · goes to audit in <span data-countdown="${p.at + TIMEOUT}">${countdown(p.at + TIMEOUT)}</span> if not accepted</div>
        ${actions ? `<div class="actions">${actions}</div>` : ""}
      </section>`;
  }
  // Audit
  const t = tally(p), mine = t.votes[S.me];
  const reason = p.reason === "timeout"
    ? `${to} didn't respond within ${WINDOW}.`
    : `${to} disputed the tag.`;
  let actions = "";
  if (t.voters.includes(S.me)) {
    actions = `<button class="btn ${mine === false ? "on" : ""}" data-act="vote" data-v="no">No, it didn't happen</button>
               <button class="btn ${mine === true ? "on" : ""}" data-act="vote" data-v="yes">Yes, it happened</button>`;
  } else if (p.to === S.me) {
    actions = `<button class="btn" data-act="accept">Concede — accept the tag</button>`;
  } else if (p.from === S.me) {
    actions = `<button class="btn" data-act="retract">Withdraw claim</button>`;
  }
  return `
    <section class="card alert-card">
      <span class="eyebrow"><span class="pulse"></span>Audit in progress</span>
      <div class="alert-title">Did ${from} tag ${to}?</div>
      <div class="alert-meta">${reason} Reported ${fmtWhen(p.at)}. ${t.need} matching votes decide it.</div>
      <div class="pips">
        ${t.voters.map((v) => `<span class="pip ${t.votes[v] === true ? "yes" : t.votes[v] === false ? "no" : ""}"><i></i>${esc(name(v).split(" ")[0])}</span>`).join("")}
      </div>
      <div class="tally"><span>Yes <b>${t.yes}</b></span><span>No <b>${t.no}</b></span><span>Needed <b>${t.need}</b></span></div>
      ${actions ? `<div class="actions">${actions}</div>` : ""}
    </section>`;
}

function historyHTML(d) {
  const recent = d.log.slice(-3).reverse();
  if (!recent.length) return `<li class="empty">No tags on record yet. ${esc(name(S.game.start.it))} started as IT.</li>`;
  const label = { audit: ["Audit verified", "badge-audit"], conceded: ["Conceded", "badge-audit"], admin: ["Admin confirmed", "badge-audit"], manual: ["Logged by admin", "badge-audit"] };
  return recent.map((t) => {
    const [txt, cls] = label[t.via] || ["Confirmed", ""];
    return `
      <li class="h-item">
        <div class="h-avatars"><span class="avatar sm">${esc(initials(t.from))}</span>${ARROW}<span class="avatar sm hot">${esc(initials(t.to))}</span></div>
        <div class="h-text">
          <div><b>${esc(name(t.from))}</b> tagged <b>${esc(name(t.to))}</b></div>
          <small class="mono">${fmtWhen(t.at)} · <span data-ago="${t.at}">${ago(t.at)}</span></small>
        </div>
        <span class="badge ${cls}">${txt}</span>
      </li>`;
  }).join("");
}

// ── Timeline (the Tags card's second tab) ────────────────────
// A horizontal line through time. The latest tag sits in the middle with a pulsing dot; older tags
// run off to the left, back to the "Tracking began" marker, and a dashed line keeps going past it
// because the game was already underway when the app started tracking.
// Spacing is time-based but compressed (square root), so a 5-day stint reads as longer than a
// 2-hour one without leaving a screen of empty line.
// The element is built once and moved into each re-render (like the map), so the scroll position
// and selection survive live updates. Scrolling is hand-rolled: drag, momentum, and a rubber-band
// stretch past either end that springs back.
const TL = {
  el: null, view: null, track: null, detail: null, sig: "", count: -1,
  ev: [], xs: [], cur: 0, sel: 0, endX: 0,
  w: 0, min: 0, max: 0, p: 0, v: 0, raf: 0, last: 0, tween: null,
  drag: null, wheelRaw: null, wheelT: 0, justDragged: false,
};
const TL_LINE_Y = 76;     // px from the top of the view
const TL_PRE = 230;       // where "Tracking began" sits: room for the dashed line before it
const TL_PRE_RUN = 700;   // the dashed line also runs this far past the left end, so pulling past it still shows the line
const tlGap = (ms) => Math.round(Math.min(340, 110 + 64 * Math.sqrt(Math.max(0, ms) / 864e5)));
// "2d 4h" · "5h 12m" · "12m"
function shortDur(ms) {
  const m = Math.max(0, Math.floor(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${Math.max(1, m)}m`;
}
const VIA = { accepted: "Accepted", audit: "Audit verified", conceded: "Conceded", admin: "Admin confirmed", manual: "Logged by admin" };

function mountTimeline(d) {
  const slot = document.getElementById("tl-slot");
  if (!slot) return;
  if (!TL.el) tlCreate();
  slot.appendChild(TL.el);
  const g = S.game;
  const sig = [g.start.at, g.start.it, d.log.length, d.last?.at, d.last?.via, playerIds().map(name).join(",")].join("|");
  const first = !TL.sig;
  if (sig !== TL.sig) {
    const newTag = !first && d.log.length !== TL.count;
    const keepSel = TL.sel;
    TL.sig = sig; TL.count = d.log.length;
    tlBuild(d);
    TL.sel = first || newTag ? TL.cur : Math.min(keepSel, TL.cur);
    tlMarkSel();
    tlMeasure();
    if (first) tlSetP(TL.xs[TL.cur]);
    else if (newTag) tlAnimateTo(TL.xs[TL.cur]); // a new tag just happened: glide to it
    else tlSetP(Math.min(TL.max, Math.max(TL.min, TL.p)));
  } else tlMeasure();
  tlDetail();
}

function tlCreate() {
  const el = document.createElement("div");
  el.className = "timeline";
  el.tabIndex = 0;
  el.setAttribute("role", "group");
  el.setAttribute("aria-label", "Game timeline. Left and right arrow keys move between tags.");
  el.innerHTML = `
    <div class="tl-view">
      <div class="tl-track"></div>
      <span class="tl-hint ${store.get("tlHinted") ? "gone" : ""}" aria-hidden="true">◂ Drag to look back</span>
      <button type="button" class="tl-latest btn btn-sm" data-act="tl-latest" tabindex="-1">Latest →</button>
    </div>
    <div class="tl-detail" aria-live="polite"></div>`;
  TL.el = el;
  TL.view = el.querySelector(".tl-view");
  TL.track = el.querySelector(".tl-track");
  TL.detail = el.querySelector(".tl-detail");
  const v = TL.view;

  // ── Drag (mouse, pen, finger). Vertical swipes are left to the page (touch-action: pan-y). ──
  v.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    tlStop();
    TL.drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, p0: TL.p, decided: false, samples: [[e.timeStamp, e.clientX]] };
  });
  v.addEventListener("pointermove", (e) => {
    const dr = TL.drag;
    if (!dr || e.pointerId !== dr.id) return;
    const dx = e.clientX - dr.x0, dy = e.clientY - dr.y0;
    if (!dr.decided) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dy) > Math.abs(dx)) { TL.drag = null; return; } // a vertical swipe: let the page scroll
      dr.decided = true;
      try { v.setPointerCapture(dr.id); } catch {}
      TL.el.classList.add("dragging");
      tlHideHint();
    }
    tlSetP(tlRubber(dr.p0 - dx));
    dr.samples.push([e.timeStamp, e.clientX]);
    while (dr.samples.length > 2 && e.timeStamp - dr.samples[0][0] > 100) dr.samples.shift();
  });
  const end = (e) => {
    const dr = TL.drag;
    if (!dr || e.pointerId !== dr.id) return;
    TL.drag = null;
    if (!dr.decided) return; // a plain tap: the click handler takes it
    TL.el.classList.remove("dragging");
    const [a, b] = [dr.samples[0], dr.samples[dr.samples.length - 1]];
    const dt = b[0] - a[0];
    TL.v = e.type === "pointerup" && dt > 0 && e.timeStamp - b[0] < 80 ? -(b[1] - a[1]) / dt : 0; // px per ms
    TL.v = Math.max(-4, Math.min(4, TL.v));
    TL.justDragged = true; setTimeout(() => { TL.justDragged = false; }, 0); // swallow the click a drag ends with
    tlKick();
  };
  v.addEventListener("pointerup", end);
  v.addEventListener("pointercancel", end);

  // ── Trackpad / shift+wheel. The browser's own trackpad momentum feeds this, so the rubber band
  //    stretches naturally and springs back once the events stop. ──
  v.addEventListener("wheel", (e) => {
    let dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
    if (!dx) return; // plain vertical wheel: scroll the page as usual
    e.preventDefault();
    if (e.deltaMode === 1) dx *= 16;
    tlStop();
    tlHideHint();
    if (TL.wheelRaw == null) TL.wheelRaw = TL.p;
    TL.wheelRaw += dx;
    // Keep the raw position from running far past an end, so reversing feels immediate.
    TL.wheelRaw = Math.max(TL.min - TL.w, Math.min(TL.max + TL.w, TL.wheelRaw));
    tlSetP(tlRubber(TL.wheelRaw));
    clearTimeout(TL.wheelT);
    TL.wheelT = setTimeout(() => { TL.wheelRaw = null; tlKick(); }, 140);
  }, { passive: false });

  // ── Keyboard: ←/→ step through tags, Home = tracking began, End = latest ──
  el.addEventListener("keydown", (e) => {
    const k = e.key, n = TL.ev.length;
    const to = k === "ArrowLeft" ? TL.sel - 1 : k === "ArrowRight" ? TL.sel + 1 : k === "Home" ? 0 : k === "End" ? n - 1 : null;
    if (to == null) return;
    e.preventDefault();
    tlSelect(Math.max(0, Math.min(n - 1, to)));
  });

  // Width changes (rotation, window resize): recompute the ends, keep the same spot centered.
  if ("ResizeObserver" in window) new ResizeObserver(() => { if (TL.el.isConnected) tlMeasure(); }).observe(v);
}

function tlBuild(d) {
  const g = S.game;
  const ev = [{ kind: "start", at: g.start.at, it: g.start.it }, ...d.log.map((t) => ({ kind: "tag", ...t }))];
  const xs = [TL_PRE];
  for (let i = 1; i < ev.length; i++) xs.push(xs[i - 1] + tlGap(ev[i].at - ev[i - 1].at));
  const cur = ev.length - 1, lastAt = ev[cur].at;
  // The live stint's length depends on the view's width (set in tlMeasure), so "Now" stays on screen.
  const endX = xs[cur] + 120;
  Object.assign(TL, { ev, xs, cur, endX, liveGap: tlGap(now() - lastAt) });
  const two = (ts) => {
    const dt = new Date(ts);
    return `${dt.toLocaleDateString([], { month: "short", day: "numeric" })}<br>${dt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  };

  let h = `
    <div class="tl-pre" style="left:${-TL_PRE_RUN}px;width:${xs[0] + TL_PRE_RUN}px"></div>
    <div class="tl-pre-note" style="left:${xs[0] - 140}px">Game already<br>underway</div>
    <div class="tl-line" style="left:${xs[0]}px;width:${xs[cur] - xs[0]}px"></div>
    <div class="tl-live" style="left:${xs[cur]}px"></div>
    <div class="tl-now"></div>`;
  // Stint labels: how long IT was held between two events (who held it shows below the line).
  for (let i = 0; i < cur; i++) {
    h += `<div class="tl-seg" style="left:${(xs[i] + xs[i + 1]) / 2}px">${shortDur(ev[i + 1].at - ev[i].at)}</div>`;
  }
  h += `<div class="tl-seg live"><span data-tl-since="${lastAt}">${shortDur(now() - lastAt)}</span></div>`;
  // Markers.
  ev.forEach((e, i) => {
    const cls = `tl-ev ${e.kind === "start" ? "tl-start" : ""} ${i === cur ? "current" : ""}`;
    const label = e.kind === "start"
      ? `Tracking began, ${fmtWhen(e.at)}. ${name(e.it)} was IT.`
      : `${name(e.from)} tagged ${name(e.to)}, ${fmtWhen(e.at)}`;
    const body = e.kind === "start"
      ? `<span class="tl-flag">Tracking<br>began</span><span class="tl-dot"></span>
         <span class="tl-who"><span class="avatar xs">${esc(initials(e.it))}</span></span>`
      : `<span class="tl-dot"></span>
         <span class="tl-who"><span class="avatar xs">${esc(initials(e.from))}</span>${ARROW}<span class="avatar xs ${i === cur ? "hot" : ""}">${esc(initials(e.to))}</span></span>`;
    h += `<button type="button" class="${cls}" data-act="tl-sel" data-i="${i}" tabindex="-1" style="left:${xs[i]}px" aria-label="${esc(label)}">
      ${body}<span class="tl-date">${two(e.at)}</span></button>`;
  });
  TL.track.innerHTML = h;
}

// Scroll limits. p is the timeline position shown at the middle of the view. The far left stops
// with the dashed line's end at the left edge; the far right with "Now" at the right edge. The
// latest tag can always reach the middle, even when the whole timeline is short.
function tlMeasure() {
  const w = TL.view.clientWidth;
  if (!w) return;
  TL.w = w;
  const c = TL.xs[TL.cur] ?? 0;
  // Live stint: as long as its time calls for, but short enough that "Now" fits beside the centered latest tag.
  const len = Math.max(80, Math.min(TL.liveGap || 120, w / 2 - 78));
  TL.endX = c + len;
  const q = (sel) => TL.track.querySelector(sel);
  if (q(".tl-live")) {
    q(".tl-live").style.width = `${len}px`;
    q(".tl-now").style.left = `${TL.endX}px`; q(".tl-now").textContent = "Now";
    q(".tl-seg.live").style.left = `${c + len / 2}px`;
    TL.track.style.width = `${TL.endX + 60}px`;
  }
  TL.min = Math.min(c, w / 2 - 16);
  TL.max = Math.max(c, TL.endX + 44 - w / 2);
  if (!TL.raf && !TL.drag) tlSetP(Math.min(TL.max, Math.max(TL.min, TL.p)));
}
function tlSetP(p) {
  TL.p = p;
  TL.track.style.transform = `translate3d(${(TL.w / 2 - p).toFixed(1)}px,0,0)`;
  TL.el.classList.toggle("away", Math.abs(p - (TL.xs[TL.cur] ?? p)) > 60);
}
// Past an end, movement meets growing resistance (the iOS rubber-band curve).
function tlRubber(raw) {
  const band = (over) => (1 - 1 / ((over * 0.55) / TL.w + 1)) * TL.w;
  if (raw < TL.min) return TL.min - band(TL.min - raw);
  if (raw > TL.max) return TL.max + band(raw - TL.max);
  return raw;
}
function tlStop() { cancelAnimationFrame(TL.raf); TL.raf = 0; TL.v = 0; TL.tween = null; }
function tlKick() { if (!TL.raf) { TL.last = performance.now(); TL.raf = requestAnimationFrame(tlStep); } }
// One animation frame: a glide to a chosen tag, momentum with friction, or a spring back into range.
function tlStep(t) {
  const dt = Math.min(32, t - TL.last); TL.last = t;
  let p = TL.p, more = true;
  if (TL.tween) {
    const tw = TL.tween, k = Math.min(1, (t - tw.t0) / tw.ms), e = 1 - Math.pow(1 - k, 3); // ease-out
    p = tw.from + (tw.to - tw.from) * e;
    if (k >= 1) { TL.tween = null; more = false; }
  } else {
    const over = p < TL.min ? p - TL.min : p > TL.max ? p - TL.max : 0;
    if (over) {
      // Damped spring pulling back to the end (stiff enough to feel elastic, damped so it settles).
      const K = 0.0004, C = 0.045;
      TL.v += (-K * over - C * TL.v) * dt;
      p += TL.v * dt;
      const now2 = p < TL.min ? p - TL.min : p > TL.max ? p - TL.max : 0;
      if (Math.sign(now2) !== Math.sign(over) || (Math.abs(now2) < 0.4 && Math.abs(TL.v) < 0.02)) {
        p = over < 0 ? TL.min : TL.max; TL.v = 0; more = false;
      }
    } else {
      TL.v *= Math.exp(-dt / 325); // friction
      p += TL.v * dt;
      if (Math.abs(TL.v) < 0.01) { TL.v = 0; more = p < TL.min || p > TL.max; }
    }
  }
  tlSetP(p);
  TL.raf = more ? requestAnimationFrame(tlStep) : 0;
}
function tlAnimateTo(x, ms) {
  tlStop();
  if (Math.abs(x - TL.p) < 0.5) { tlSetP(x); return; }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) { tlSetP(x); return; }
  TL.tween = { from: TL.p, to: x, t0: performance.now(), ms: ms || Math.min(650, 260 + Math.abs(x - TL.p) * 0.4) };
  tlKick();
}

// Switching Recent ⇄ Timeline: the card grows or shrinks smoothly from its old height to its new one,
// the new content fades in, and the timeline glides in from the past, settling on the latest tag.
function histFlip(h0) {
  const card = document.querySelector('[data-act="hist-tab"]')?.closest(".card");
  if (!card || !h0 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const body = card.querySelector("#tl-slot, .list");
  body?.classList.add("hist-in");
  if (S.histTab === "timeline" && TL.el) {
    const to = TL.xs[TL.cur] ?? TL.p;
    const from = Math.max(TL.min, to - TL.w * 1.25);
    if (to - from > 30) {
      TL.el.classList.add("intro"); // keeps "Latest →" hidden while it scrolls in
      tlStop(); tlSetP(from);
      tlAnimateTo(to, 1000);
      setTimeout(() => TL.el.classList.remove("intro"), 1050);
    }
  }
  const h1 = card.offsetHeight;
  if (Math.abs(h1 - h0) < 2) return;
  card.style.height = `${h0}px`;
  card.style.overflow = "hidden";
  void card.offsetHeight; // commit the start height before transitioning
  card.style.transition = "height 0.45s cubic-bezier(0.2, 0.8, 0.2, 1)";
  card.style.height = `${h1}px`;
  let done = false;
  const clear = () => { if (done) return; done = true; card.style.height = card.style.overflow = card.style.transition = ""; };
  card.addEventListener("transitionend", (e) => { if (e.target === card) clear(); }, { once: false });
  setTimeout(clear, 600);
}
function tlHideHint() {
  const hint = TL.el.querySelector(".tl-hint");
  if (hint && !hint.classList.contains("gone")) { hint.classList.add("gone"); store.set("tlHinted", "1"); }
}

function tlSelect(i) {
  if (!TL.ev[i]) return;
  TL.sel = i;
  tlMarkSel();
  tlDetail();
  tlAnimateTo(TL.xs[i]);
}
function tlMarkSel() {
  TL.track.querySelectorAll(".tl-ev").forEach((b) => b.classList.toggle("sel", +b.dataset.i === TL.sel));
}

// The panel under the line: what happened at the selected point.
function tlDetail() {
  const i = TL.sel, e = TL.ev[i];
  if (!e) { TL.detail.innerHTML = ""; return; }
  const live = (since) => `<span data-tl-since="${since}">${shortDur(now() - since)}</span>`;
  const next = TL.ev[i + 1];
  let h;
  if (e.kind === "start") {
    h = `<div class="tl-d-head"><span class="eyebrow">Tracking began</span><span class="mono dim">${esc(fmtWhen(e.at))}</span></div>
      <p><b>${esc(name(e.it))}</b> was IT when the app started keeping score. The game was already underway, so earlier tags weren't recorded.</p>
      <p class="tl-d-meta">${next
        ? `${esc(name(e.it))} held it for at least ${shortDur(next.at - e.at)} after that.`
        : `${esc(name(e.it))} is still IT: ${live(e.at)} since tracking began.`}</p>`;
  } else {
    const prev = TL.ev[i - 1];
    const held = e.at - prev.at;
    const votes = e.votes ? Object.values(e.votes) : [];
    const yes = votes.filter((v) => v === true).length, no = votes.filter((v) => v === false).length;
    h = `<div class="tl-d-head"><span class="eyebrow">${i === TL.cur ? "Latest tag" : `Tag ${i} of ${TL.cur}`}</span><span class="mono dim">${esc(fmtWhen(e.at))}</span></div>
      <p><b>${esc(name(e.from))}</b> tagged <b>${esc(name(e.to))}</b>
        <span class="badge ${e.via && e.via !== "accepted" ? "badge-audit" : ""}">${VIA[e.via] || "Confirmed"}${votes.length ? ` · ${yes}–${no} vote` : ""}</span></p>
      <p class="tl-d-meta">${esc(name(e.from))} had been IT for ${prev.kind === "start" ? "at least " : ""}${shortDur(held)}.
        ${next ? `${esc(name(e.to))} held it for ${shortDur(next.at - e.at)}.` : `${esc(name(e.to))} has been IT for ${live(e.at)}.`}</p>`;
  }
  TL.detail.innerHTML = h;
}

// ── Tag web: who has tagged whom ─────────────────────────────
// Each player owns a slice of the ring (an arc), with their badge just outside it. Every confirmed
// tag is one thread, all the same width, running from the tagger's arc to the tagged player's arc
// and colored from the tagger's dark red to the tagged player's teal. More tags between two players
// means more threads, so busy rivalries read as thick bundles.
//
// Layout, per player: the threads to each partner form a group, and groups are ordered around the
// arc by where that partner sits on the ring, so bundles fan out without crossing. Within a group,
// outgoing threads come first and incoming second; the partner's arc lists the same group in
// reverse, which keeps the threads of a bundle parallel. One spacing is used everywhere (the
// tightest any player needs), so every thread looks alike. Counts stay hidden until a player is tapped.
// Only tags confirmed since tracking began are included.
const WEB = { C: 200, R: 168, RA: 138, RT: 133 }; // SVG units: center, badge ring, arc, thread anchors
const WEB_RED = "#c8243c", WEB_TEAL = "#3ee6c4";

function webLayout(d) {
  const ids = playerIds(), n = ids.length, TAU = 2 * Math.PI;
  const idx = Object.fromEntries(ids.map((id, i) => [id, i]));
  const ang = Object.fromEntries(ids.map((id, i) => [id, -Math.PI / 2 + (TAU * i) / n]));
  const gap = Math.min(0.2, (TAU / n) * 0.18);         // empty space between neighboring arcs
  const span = TAU / n - gap;                          // each player's arc
  const pad = Math.min(0.05, span * 0.08);             // keep threads off the arc's ends

  // One thread per tag, bundled by unordered pair. Bundle order: lower roster index → higher first.
  const tags = d.log.filter((t) => t.from in idx && t.to in idx && t.from !== t.to);
  const pairs = new Map();
  for (const t of tags) {
    const [a, b] = idx[t.from] < idx[t.to] ? [t.from, t.to] : [t.to, t.from];
    const k = `${a}|${b}`;
    if (!pairs.has(k)) pairs.set(k, { a, b, ab: [], ba: [] });
    pairs.get(k)[t.from === a ? "ab" : "ba"].push({ from: t.from, to: t.to });
  }

  // Each player's groups (one per partner), ordered around their arc.
  const groups = Object.fromEntries(ids.map((id) => [id, []]));
  for (const p of pairs.values()) {
    const list = [...p.ab, ...p.ba];                  // at a: a's outgoing, then incoming
    groups[p.a].push({ partner: p.b, list });
    groups[p.b].push({ partner: p.a, list: [...list].reverse() }); // at b: b's outgoing, then incoming
  }
  const rel = (p, q) => ((ang[q] - ang[p]) % TAU + TAU) % TAU; // how far clockwise q is from p
  for (const id of ids) groups[id].sort((g1, g2) => rel(id, g2.partner) - rel(id, g1.partner));

  // One spacing for every thread: the tightest any player needs, capped so sparse webs stay neat.
  const GROUP_GAP = 1.4; // extra space between bundles, in thread spacings
  let step = 0.06;
  for (const id of ids) {
    const ends = groups[id].reduce((a, g) => a + g.list.length, 0);
    if (ends) step = Math.min(step, (span - 2 * pad) / (ends + GROUP_GAP * (groups[id].length - 1)));
  }
  const width = Math.max(0.8, Math.min(2.2, step * WEB.RT * 0.55));

  // Assign each thread its two attach angles, centering each player's block on their arc.
  const ends = new Map(); // thread object → { [player]: angle }
  for (const id of ids) {
    const total = groups[id].reduce((a, g) => a + g.list.length, 0);
    if (!total) continue;
    const used = step * (total - 1 + GROUP_GAP * (groups[id].length - 1));
    let a = ang[id] - used / 2;
    groups[id].forEach((g, gi) => {
      if (gi) a += step * GROUP_GAP;
      g.list.forEach((th, k) => {
        if (k) a += step;
        if (!ends.has(th)) ends.set(th, {});
        ends.get(th)[id] = a;
      });
      a += step;
    });
    // (the loop above advances one step past the last thread; harmless)
  }

  const { C, RT } = WEB;
  const pt = (a, r) => [C + r * Math.cos(a), C + r * Math.sin(a)];
  const threads = [];
  for (const [th, e] of ends) {
    const p0 = pt(e[th.from], RT), p2 = pt(e[th.to], RT);
    // Bend toward the center: neighbors curve deeply, opposite players run nearly straight.
    const c = [C + ((p0[0] + p2[0]) / 2 - C) * 0.45, C + ((p0[1] + p2[1]) / 2 - C) * 0.45];
    threads.push({ ...th, p0, c, p2 });
  }
  // Directed bundles (A→B), for gradients and count labels.
  const bundles = new Map();
  for (const t of threads) {
    const k = `${t.from}>${t.to}`;
    if (!bundles.has(k)) bundles.set(k, { from: t.from, to: t.to, list: [] });
    bundles.get(k).list.push(t);
  }
  [...bundles.values()].forEach((b, i) => {
    b.i = i;
    const avg = (get) => b.list.reduce((s, t) => s + get(t), 0) / b.list.length;
    b.p0 = [avg((t) => t.p0[0]), avg((t) => t.p0[1])];
    b.p2 = [avg((t) => t.p2[0]), avg((t) => t.p2[1])];
    const m = b.list[Math.floor(b.list.length / 2)]; // label sits on the middle thread
    b.mid = [0.25 * m.p0[0] + 0.5 * m.c[0] + 0.25 * m.p2[0], 0.25 * m.p0[1] + 0.5 * m.c[1] + 0.25 * m.p2[1]];
  });
  return { ids, ang, span, threads, bundles: [...bundles.values()], width, total: tags.length };
}

function webHTML(d) {
  const { ids, ang, span, bundles, width } = webLayout(d);
  const { C, R, RA } = WEB, f = (v) => v.toFixed(1);
  const pt = (a, r) => [C + r * Math.cos(a), C + r * Math.sin(a)];
  const grads = bundles.map((b) => `
    <linearGradient id="wg-${b.i}" gradientUnits="userSpaceOnUse" x1="${f(b.p0[0])}" y1="${f(b.p0[1])}" x2="${f(b.p2[0])}" y2="${f(b.p2[1])}">
      <stop offset="0" stop-color="${WEB_RED}"/><stop offset="1" stop-color="${WEB_TEAL}"/>
    </linearGradient>`).join("");
  const paths = bundles.flatMap((b) => b.list.map((t) => `<path class="web-th" data-from="${b.from}" data-to="${b.to}" stroke="url(#wg-${b.i})"
      d="M${f(t.p0[0])} ${f(t.p0[1])}Q${f(t.c[0])} ${f(t.c[1])} ${f(t.p2[0])} ${f(t.p2[1])}"/>`)).join("");
  const nums = bundles.map((b) => {
    const w = String(b.list.length).length > 1 ? 24 : 18;
    return `<g class="web-num" data-from="${b.from}" data-to="${b.to}" data-x="${f(b.mid[0])}" data-y="${f(b.mid[1])}" transform="translate(${f(b.mid[0])} ${f(b.mid[1])})">
      <rect x="${-w / 2}" y="-8.5" width="${w}" height="17" rx="8.5"/><text>${b.list.length}</text></g>`;
  }).join("");
  // Each player: their inner arc (threads start just inside it), a thin outer arc of the same angular
  // width at the initials' radius, broken where the initials sit (sized in webFitOuter), and the
  // initials. A transparent wedge covering the whole slice, from just inside the inner arc to past
  // the initials, makes the entire area tappable.
  const arcPath = (a0, a1, r) => { const [x0, y0] = pt(a0, r), [x1, y1] = pt(a1, r); return `M${f(x0)} ${f(y0)}A${r} ${r} 0 0 1 ${f(x1)} ${f(y1)}`; };
  const slice = (2 * Math.PI) / ids.length;
  const players = ids.map((id) => {
    const a = ang[id], [x, y] = pt(a, R);
    const h0 = a - slice / 2, h1 = a + slice / 2, rIn = RA - 10, rOut = R + 22;
    const [p1, p2, p3, p4] = [pt(h0, rOut), pt(h1, rOut), pt(h1, rIn), pt(h0, rIn)];
    const hit = `M${f(p1[0])} ${f(p1[1])}A${rOut} ${rOut} 0 0 1 ${f(p2[0])} ${f(p2[1])}L${f(p3[0])} ${f(p3[1])}A${rIn} ${rIn} 0 0 0 ${f(p4[0])} ${f(p4[1])}Z`;
    const tagged = d.log.filter((t) => t.from === id && t.to !== id).length;
    const got = d.log.filter((t) => t.to === id && t.from !== id).length;
    return `<g class="web-p${id === S.me ? " me" : ""}${id === d.it ? " it" : ""}" data-act="web-sel" data-id="${esc(id)}" data-a="${a.toFixed(4)}" role="button" tabindex="0" aria-pressed="false"
        aria-label="${esc(name(id))}: tagged others ${tagged} time${tagged === 1 ? "" : "s"}, tagged by others ${got} time${got === 1 ? "" : "s"}">
        <title>${esc(name(id))}</title>
        <path class="web-hit" d="${hit}"/>
        <path class="web-arc" d="${arcPath(a - span / 2, a + span / 2, RA)}"/>
        <path class="web-oarc"/><path class="web-oarc"/>
        <text class="web-ini" x="${f(x)}" y="${f(y)}">${esc(initials(id))}</text>
      </g>`;
  }).join("");
  return `
      <section class="card web-card" id="web">
        <div class="card-head">
          <h2>Tag web${webEnabled() ? "" : ' <span class="badge badge-audit" title="Turned off in the Command console. Players can&#39;t see the Tag web.">Hidden from players</span>'}</h2>
          <span class="mono dim web-note">Tap a player</span>
          <button type="button" class="btn btn-sm web-reset" data-act="web-reset" hidden>Reset</button>
        </div>
        <div class="web-map">
          <svg class="web-svg" viewBox="0 0 ${2 * C} ${2 * C}">
            <defs>
              <filter id="web-glow" filterUnits="userSpaceOnUse" x="0" y="0" width="${2 * C}" height="${2 * C}">
                <feGaussianBlur stdDeviation="2.6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
              </filter>${grads}
            </defs>
            <g class="web-players" data-span="${span.toFixed(4)}">${players}</g>
            <g class="web-threads" style="stroke-width:${f(width)}">${paths}</g>
            <g class="web-lit" filter="url(#web-glow)" style="stroke-width:${f(width)}"></g>
            <g class="web-nums" aria-hidden="true">${nums}</g>
          </svg>
          <div class="web-empty" hidden><b>No tags to display</b><small></small></div>
        </div>
        <div class="web-controls" aria-hidden="true" inert>
          <div class="web-controls-inner">
            <div class="seg web-seg" role="group" aria-label="Which direction to show">
              <button type="button" data-act="web-mode" data-mode="of" aria-pressed="false">Who tagged <b class="web-n"></b></button>
              <span class="seg-div" aria-hidden="true"></span>
              <button type="button" data-act="web-mode" data-mode="by" aria-pressed="false">Who <b class="web-n"></b> tagged</button>
            </div>
          </div>
        </div>
        <div class="web-legend" aria-hidden="true">
          <span>Tagger</span><span class="web-key"></span><span>Tagged</span><span class="web-dotsep">·</span><span>One thread per tag</span>
        </div>
        <div class="web-legend web-legend-arcs" aria-hidden="true">${
          d.it === S.me
            ? `<span class="web-akey it"></span><span>You</span>`
            : `<span class="web-akey me"></span><span>You</span><span class="web-dotsep">·</span><span class="web-akey it"></span><span>IT</span>`
        }</div>
        <p class="sr-only" aria-live="polite" id="web-status"></p>
      </section>`;
}

// Draws each player's thin outer arc in two pieces, leaving a gap just wide enough for their initials,
// so the arc seems to pass behind the letters. Measured from the rendered text (the font may load late).
function webFitOuter(root) {
  const span = +root.querySelector(".web-players")?.dataset.span;
  if (!span) return;
  const { C, R } = WEB, f = (v) => v.toFixed(1);
  const pt = (a, r) => [C + r * Math.cos(a), C + r * Math.sin(a)];
  const arc = (a0, a1) => { const [x0, y0] = pt(a0, R), [x1, y1] = pt(a1, R); return `M${f(x0)} ${f(y0)}A${R} ${R} 0 0 1 ${f(x1)} ${f(y1)}`; };
  root.querySelectorAll(".web-p").forEach((g) => {
    const a = +g.dataset.a, text = g.querySelector(".web-ini");
    let w = 0;
    // The letters' extent along the ring: their width where the ring runs sideways (top/bottom),
    // their height where it runs up and down (left/right).
    try { const b = text.getBBox(); w = Math.abs(b.width * Math.sin(a)) + Math.abs(b.height * Math.cos(a)); } catch {}
    const half = Math.min(span / 2, ((w || 26) / 2 + 7) / R); // half the gap, as an angle, plus breathing room
    const [left, right] = g.querySelectorAll(".web-oarc");
    const a0 = a - span / 2, a1 = a + span / 2;
    left.setAttribute("d", half < span / 2 ? arc(a0, a - half) : "");
    right.setAttribute("d", half < span / 2 ? arc(a + half, a1) : "");
  });
}
// Refit once the display font has loaded, since it's wider than the fallback.
document.fonts?.ready.then(() => { const r = document.getElementById("web"); if (r) webFitOuter(r); });

// Applies the current focus (S.web) to the web without rebuilding it, so changes animate.
function webApply() {
  const root = document.getElementById("web");
  if (!root) return;
  const { sel, mode } = S.web;
  const shows = (f, t) => (mode === "by" ? f === sel : mode === "of" ? t === sel : f === sel || t === sel);
  const first = sel ? name(sel).split(" ")[0] : "";
  const partners = new Set();
  let shown = 0;

  // Focused threads move into the glowing group (drawn on top); the rest gray out.
  const base = root.querySelector(".web-threads"), lit = root.querySelector(".web-lit");
  root.querySelectorAll(".web-th").forEach((p) => {
    const on = !!sel && shows(p.dataset.from, p.dataset.to);
    p.classList.toggle("dim", !!sel && !on);
    const home = on ? lit : base;
    if (p.parentNode !== home) home.appendChild(p);
    if (on) { shown++; partners.add(p.dataset.from); partners.add(p.dataset.to); }
  });

  // Counts for the focused bundles, nudged apart if two would overlap.
  const nums = [...root.querySelectorAll(".web-num")];
  const live = nums.filter((g) => !!sel && shows(g.dataset.from, g.dataset.to));
  nums.forEach((g) => g.classList.toggle("show", live.includes(g)));
  const P = live.map((g) => [+g.dataset.x, +g.dataset.y]);
  for (let it = 0; it < 40; it++) {
    for (let a = 0; a < P.length; a++) for (let b = a + 1; b < P.length; b++) {
      const dx = P[b][0] - P[a][0], dy = P[b][1] - P[a][1], dist = Math.hypot(dx, dy) || 0.01, min = 24;
      if (dist < min) { const push = (min - dist) / 2, ux = dx / dist, uy = dy / dist; P[a][0] -= ux * push; P[a][1] -= uy * push; P[b][0] += ux * push; P[b][1] += uy * push; }
    }
  }
  live.forEach((g, k) => g.setAttribute("transform", `translate(${P[k][0].toFixed(1)} ${P[k][1].toFixed(1)})`));

  root.querySelectorAll(".web-p").forEach((g) => {
    const id = g.dataset.id;
    g.classList.toggle("sel", id === sel);
    g.classList.toggle("dim", !!sel && id !== sel && !partners.has(id));
    g.setAttribute("aria-pressed", String(id === sel));
  });
  webFitOuter(root);

  // The toggle opens below the ring (height + fade), smoothly pushing the legend down.
  const ctl = root.querySelector(".web-controls");
  ctl.classList.toggle("open", !!sel);
  ctl.setAttribute("aria-hidden", String(!sel));
  ctl.inert = !sel;
  root.querySelector(".web-reset").hidden = !sel;
  root.querySelector(".web-note").hidden = !!sel;
  root.querySelectorAll(".web-n").forEach((n) => { n.textContent = first; });
  root.querySelectorAll("[data-act=web-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));

  // Nothing to show: no tags at all yet, or none involving the focused player (in this direction).
  const anyThreads = root.querySelectorAll(".web-th").length > 0;
  const empty = root.querySelector(".web-empty");
  let why = "";
  if (!anyThreads) why = "Threads appear here once tags are confirmed.";
  else if (sel && !shown) {
    why = mode === "by" ? `${first} hasn't tagged anyone yet.`
      : mode === "of" ? `Nobody has tagged ${first} yet.`
      : `${first} hasn't tagged anyone or been tagged yet.`;
  }
  empty.hidden = !why;
  empty.querySelector("small").textContent = why;
  root.classList.toggle("focused", !!sel);
  root.querySelector("#web-status").textContent = sel
    ? (why ? `No tags to display. ${why}` : `Showing ${mode === "by" ? `who ${first} tagged` : mode === "of" ? `who tagged ${first}` : `all tags involving ${first}`}.`)
    : "";
}

function leaderboardHTML(d) {
  const lt = liveTotals(d);
  const rows = playerIds().map((id) => ({ id, ms: lt[id] || 0 })).sort((a, b) => b.ms - a.ms);
  const max = Math.max(1, ...rows.map((r) => r.ms));
  return rows.map((r, i) => `
    <li class="lb-row ${r.id === d.it ? "live" : ""} ${r.id === S.me ? "self" : ""}">
      <span class="lb-rank mono">${pad(i + 1)}</span>
      <div class="lb-main">
        <div class="lb-line">
          <span class="lb-name">${esc(name(r.id))}${r.id === d.it ? '<i class="it">IT</i>' : ""}${r.id === S.me ? "<i>You</i>" : ""}</span>
          <span class="lb-time mono">${fmtDur(r.ms)}<small>×${d.stints[r.id] || 0}</small></span>
        </div>
        <div class="lb-bar"><span style="width:${((r.ms / max) * 100).toFixed(1)}%"></span></div>
      </div>
    </li>`).join("");
}

// ── Modals ───────────────────────────────────────────────────
function modalSpec() {
  if (S.screen !== "main") return null;
  if (S.alertModal) {
    return { key: `alerts:${S.push === undefined ? "?" : JSON.stringify(S.push)}:${S.pushMsg}:${S.pushBusy}`, cls: "", html: alertModalHTML() };
  }
  if (S.locModal) {
    return { key: `loc:${S.locKey === undefined ? "?" : S.locKey || "-"}:${S.locMsg}`, cls: "", html: locModalHTML() };
  }
  if (S.pwModal) {
    return {
      key: "pw", cls: "",
      html: `<span class="eyebrow">Credentials</span>
        <h2>Change your password</h2>
        <form id="pw-form" style="display:grid;gap:10px;margin-top:14px">
          <input type="text" name="username" autocomplete="username" value="${esc(S.me)}" hidden>
          <input class="field" name="cur" type="password" autocomplete="current-password" placeholder="Current password" required aria-label="Current password">
          <input class="field" name="next" type="password" autocomplete="new-password" placeholder="New password (6+ characters)" minlength="6" required aria-label="New password">
          <input class="field" name="next2" type="password" autocomplete="new-password" placeholder="Confirm new password" minlength="6" required aria-label="Confirm new password">
          <p class="err" role="alert"></p>
          <div class="actions" style="margin-top:0"><button class="btn btn-ghost" type="button" data-act="close-pw">Cancel</button>
          <button class="btn btn-primary" type="submit">Update</button></div>
        </form>`,
    };
  }
  if (S.confirm) {
    return {
      key: "confirm:" + S.confirm, cls: "danger",
      html: `<span class="eyebrow" style="color:var(--red)">Confirm engagement</span>
        <h2>Tag ${esc(name(S.confirm))}?</h2>
        <p>They'll be asked to confirm. If they don't accept within ${WINDOW}, the rest of the squad audits it.</p>
        <div class="actions"><button class="btn btn-ghost" data-act="cancel-confirm">Abort</button>
        <button class="btn btn-red" data-act="confirm-tag">Confirm tag</button></div>`,
    };
  }
  const p = S.game?.pending;
  if (!p) return null;
  const key = pkey(p) + ":" + p.status;
  if (S.dismissed.has(key)) return null;
  if (p.status === "awaiting" && p.to === S.me) {
    return {
      key, cls: "warn",
      html: `<span class="eyebrow" style="color:var(--amber)">Incoming tag</span>
        <h2>${esc(name(p.from))} says they tagged you</h2>
        <p>Reported ${fmtWhen(p.at)}. Accept if it happened. If you dispute it, the other agents vote.</p>
        <div class="actions"><button class="btn btn-ghost" data-act="dispute">Dispute</button>
        <button class="btn btn-primary" data-act="accept">Accept tag</button></div>
        <button class="btn-link later" data-act="later" data-key="${esc(key)}">Decide later</button>`,
    };
  }
  if (p.status === "audit" && tally(p).voters.includes(S.me) && p.votes?.[S.me] === undefined) {
    return {
      key, cls: "warn",
      html: `<span class="eyebrow" style="color:var(--amber)">Audit requested</span>
        <h2>Did ${esc(name(p.from))} tag ${esc(name(p.to))}?</h2>
        <p>${p.reason === "timeout" ? `${esc(name(p.to))} didn't respond in time.` : `${esc(name(p.to))} disputed it.`} Your vote helps decide. Reported ${fmtWhen(p.at)}.</p>
        <div class="actions"><button class="btn" data-act="vote" data-v="no">No</button>
        <button class="btn btn-primary" data-act="vote" data-v="yes">Yes, it happened</button></div>
        <button class="btn-link later" data-act="later" data-key="${esc(key)}">Not sure — skip for now</button>`,
    };
  }
  return null;
}

function renderModal() {
  const m = modalSpec();
  const key = m?.key || null;
  if (key === S.modalKey) return;
  S.modalKey = key;
  $modal.innerHTML = m
    ? `<div class="overlay" role="dialog" aria-modal="true"><div class="card modal ${m.cls}">${m.html}</div></div>`
    : "";
  ($modal.querySelector("input:not([hidden])") || $modal.querySelector(".btn-primary, .btn-red"))?.focus();
}

// ── Alerts (browser notifications while the page is open) ────
function checkAlerts() {
  if (!S.game?.start || !S.me || !S.meta) return;
  const p = S.game.pending;
  let key = null, title = "", body = "";
  if (p?.status === "awaiting" && p.to === S.me) {
    key = "in:" + pkey(p); title = `${name(p.from)} says they tagged you`; body = "Open TAG//OPS to accept or dispute.";
  } else if (p?.status === "audit" && tally(p).voters.includes(S.me) && p.votes?.[S.me] === undefined) {
    key = "au:" + pkey(p); title = "Audit requested"; body = `Did ${name(p.from)} tag ${name(p.to)}? Cast your vote.`;
  } else {
    const d = derive(S.game);
    if (d.last?.to === S.me) { key = "it:" + pkey(d.last); title = "You are IT"; body = `${name(d.last.from)}'s tag was confirmed.`; }
  }
  if (!S.primed) { if (key) S.alerted.add(key); S.primed = true; return; } // no alert for what was already true at load
  if (!key || S.alerted.has(key)) return;
  S.alerted.add(key);
  try { navigator.vibrate?.([120, 60, 120]); } catch {}
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    try { new Notification(title, { body, tag: key, icon: "icons/icon-192.png", badge: "icons/badge-96.png" }); } catch {}
  }
}

// ── Daily brief (push notifications, sent by the GitHub Action in tools/send-briefs.mjs) ──
// Each device that opts in is stored at push/<player>/<device> with its push address and chosen hour.
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const STANDALONE = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const myTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };
function deviceId() {
  let id = store.get("device");
  if (!id) { id = "d" + randomKey().replace(/[^A-Za-z0-9]/g, "").slice(0, 16); store.set("device", id); }
  return id;
}
const hourLabel = (h) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" });
const b64uBytes = (s) => {
  const bin = atob((s + "===".slice((s.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

function todaysBrief() {
  const state = briefState(S.game);
  if (!state) return null;
  const names = Object.fromEntries(playerIds().map((id) => [id, name(id)]));
  return buildBrief({ pid: S.me, state, names, date: localParts(now(), myTz()).date, now: now() });
}

// Asks for permission, gets this browser's push address, and saves it with the chosen hour.
// Must start from a tap (iOS only shows the permission prompt in response to one).
async function pushOn(hour) {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") {
    throw new Error(perm === "denied"
      ? "Notifications are blocked for this app. Turn them on in your device or browser settings, then try again."
      : "Notification permission wasn't granted.");
  }
  let keys = { endpoint: "https://demo.invalid/push", keys: { p256dh: "demo", auth: "demo" } }; // demo: nothing is sent
  if (!DEMO) {
    if (!VAPID_PUBLIC_KEY) throw new Error("Daily briefs aren't set up yet. The admin still needs to add the notification key (see README).");
    const reg = await navigator.serviceWorker.ready;
    const appKey = b64uBytes(VAPID_PUBLIC_KEY);
    let sub = await reg.pushManager.getSubscription();
    const subKey = sub?.options?.applicationServerKey;
    if (sub && subKey && new Uint8Array(subKey).join() !== appKey.join()) { await sub.unsubscribe(); sub = null; } // key was changed
    sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
    const j = sub.toJSON();
    keys = { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth } };
  }
  await S.backend.savePush(S.me, deviceId(), { ...keys, hour, tz: myTz(), at: now() });
  S.push = await S.backend.getPush(S.me, deviceId());
}

async function pushOff() {
  if (!DEMO) {
    try { const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); await sub?.unsubscribe(); } catch {}
  }
  await S.backend.removePush(S.me, deviceId());
  S.push = null;
}

// Shows today's brief on this device right away (no server involved), as a preview and a permission check.
async function previewBrief() {
  const b = todaysBrief();
  if (!b) return;
  if (Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted") {
    throw new Error("Allow notifications to see the preview.");
  }
  const opts = { body: b.body, icon: "icons/icon-192.png", badge: "icons/badge-96.png", tag: "brief-preview" };
  const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
  // Let the service worker show it, so the preview gets the same tagger badge picture as the real brief.
  // If the worker is an older copy that doesn't answer, show a plain preview instead.
  const viaWorker = reg?.active && await new Promise((ok) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => ok(false), 1500);
    ch.port1.onmessage = (e) => { clearTimeout(t); ok(!!e.data?.ok); };
    reg.active.postMessage({ type: "preview-brief", brief: b }, [ch.port2]);
  });
  if (!viaWorker) { if (reg) await reg.showNotification(b.title, opts); else new Notification(b.title, opts); }
  S.pushMsg = "✓ Preview sent. If nothing appeared, check that notifications are allowed and Focus / Do Not Disturb is off.";
}

// On each app start: if the browser rotated this device's push address, update the stored one.
async function syncPush() {
  if (DEMO || !VAPID_PUBLIC_KEY || !pushSupported() || Notification.permission !== "granted") return;
  try {
    const saved = await S.backend.getPush(S.me, deviceId());
    if (!saved) return;
    S.backend.savePushInfo?.(S.me, deviceId(), saved); // the admin-visible summary (fills in for older signups)
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (!sub) return;
    const j = sub.toJSON();
    if (j.endpoint !== saved.endpoint) await S.backend.savePush(S.me, deviceId(), { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth }, tz: myTz() });
    else if (saved.tz !== myTz()) await S.backend.savePush(S.me, deviceId(), { tz: myTz() }); // traveled
  } catch (e) { console.warn("Push sync skipped:", e); }
}

// Once per device: if this device isn't signed up for the daily brief, open the Alerts panel by itself
// shortly after the main screen loads. Skipped when another prompt (a tag or audit) is on screen, when
// the browser can't do notifications at all, or when they're blocked. Whatever the player picks, it
// doesn't ask again on this device; Alerts is always in the menu under the player's name.
// (iPhone/iPad in Safari still sees it: the panel explains how to install the app, and the installed
// app keeps its own storage, so it asks once more there, where signing up actually works.)
async function maybePromptBrief() {
  if (store.get("briefAsked") || S.screen !== "main" || !S.me) return;
  if (!DEMO && !VAPID_PUBLIC_KEY) return;                        // feature not set up
  const iosInBrowser = IS_IOS && !STANDALONE;
  if (!iosInBrowser && (!pushSupported() || Notification.permission === "denied")) return;
  let saved;
  try { saved = await S.backend.getPush(S.me, deviceId()); } catch { return; } // rules not published: try another day
  if (saved) { store.set("briefAsked", "1"); return; }           // already on
  if ($modal.innerHTML.trim() || S.screen !== "main") return;    // something else needs attention; next open
  store.set("briefAsked", "1");
  S.alertAuto = true;
  S.alertModal = true; S.push = null; S.pushMsg = "";
  renderModal();
}

async function openAlertModal() {
  S.alertAuto = false;
  S.alertModal = true; S.push = undefined; S.pushMsg = "";
  renderModal();
  try { S.push = await S.backend.getPush(S.me, deviceId()); }
  catch (e) { console.error(e); S.push = null; S.pushMsg = "Couldn't check your notification settings. Did the admin publish the latest database rules?"; }
  renderModal();
}

async function pushAction(fn) {
  if (S.pushBusy) return;
  S.pushBusy = true; S.pushMsg = "";
  try { await fn(); } catch (e) { console.error(e); S.pushMsg = `✗ ${e.message || e.code}`; }
  finally { S.pushBusy = false; renderModal(); }
}

function alertModalHTML() {
  const head = `<span class="eyebrow">${S.alertAuto ? "New · Daily brief" : "Alerts · Daily brief"}</span>`;
  if (S.push === undefined) return `${head}<h2>Checking…</h2><div class="loader" style="margin-top:16px"></div>`;
  const b = todaysBrief();
  const on = !!S.push;
  const hour = on ? S.push.hour : (S.pickHour ?? 9);
  const msg = S.pushMsg ? `<p class="loc-msg">${esc(S.pushMsg)}</p>` : "";
  const preview = b ? `
    <div class="brief-card" aria-label="Today's brief">
      <span class="brief-app"><span class="brand-mark"></span>TAG//OPS · today</span>
      <b>${esc(b.title)}</b><span>${esc(b.body)}</span>
    </div>` : "";

  let blocker = "";
  if (IS_IOS && !STANDALONE) {
    blocker = `<p class="loc-msg">On iPhone/iPad, notifications only work in the installed app. Tap <b>Share → Add to Home Screen</b> in Safari, open TAG//OPS from your home screen, sign in, and come back here.</p>`;
  } else if (!pushSupported()) {
    blocker = `<p class="loc-msg">This browser can't receive notifications. Try Chrome, Edge, Firefox, or Safari (installed to the home screen on iPhone/iPad).</p>`;
  } else if (Notification.permission === "denied") {
    blocker = `<p class="loc-msg">Notifications are blocked for this site. Allow them in your browser or device settings, then reopen this panel.</p>`;
  }
  const hourSel = `<select class="field" id="brief-hour" aria-label="Delivery time" ${blocker ? "disabled" : ""}>
      ${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === hour ? "selected" : ""}>${hourLabel(h)}</option>`).join("")}
    </select>`;

  return `${head}
    <h2>${on ? "Daily brief is on" : "Get a daily brief?"}</h2>
    <p>One notification a day on this device: who's IT, how long it's been, and a fresh prompt to keep you on your toes. A different one every day.</p>
    ${preview}
    <label class="brief-time"><span>Deliver at</span>${hourSel}</label>
    <p class="hint">Your time zone (${esc(myTz())}). It usually arrives within about 10 minutes of the time you pick, often a little before.</p>
    ${blocker}${msg}
    <div class="actions">
      ${on
        ? `<button class="btn" data-act="brief-preview" ${S.pushBusy || blocker ? "disabled" : ""}>Preview on this device</button>
           <button class="btn btn-ghost" data-act="brief-off" ${S.pushBusy ? "disabled" : ""}>Turn off</button>`
        : `<button class="btn btn-primary" data-act="brief-on" ${S.pushBusy || blocker ? "disabled" : ""}>Turn on daily brief</button>`}
    </div>
    <p class="hint" style="margin-top:14px">Allowing notifications also lets the app alert you to incoming tags and audits while it's open in the background. Each device signs up separately.</p>
    <div class="actions" style="margin-top:8px"><button class="btn btn-sm" data-act="alerts-close">${S.alertAuto && !on ? "Not now" : "Close"}</button></div>
    ${S.alertAuto && !on ? '<p class="hint" style="text-align:center">You can turn it on anytime under <b>your name</b> (top right) → <b>Alerts</b>.</p>' : ""}`;
}

// ── Demo bar ─────────────────────────────────────────────────
function renderDemoBar() {
  if (!DEMO) return;
  let bar = document.querySelector(".demo-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "demo-bar";
    bar.innerHTML = `<span>Demo</span>
      <select aria-label="View as agent">${PLAYERS.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select>
      <button class="btn btn-sm" data-act="demo-reset">Reset</button>`;
    document.body.appendChild(bar);
    bar.querySelector("select").addEventListener("change", async (e) => {
      S.creds = { agent: e.target.value };
      store.set("agent", e.target.value);
      await S.backend.signOut();
      await S.backend.signIn(e.target.value);
    });
  }
  const sel = bar.querySelector("select");
  sel.value = S.me || S.creds.agent || "";
}

// ── Events ───────────────────────────────────────────────────
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  // Choosing anything in the player menu closes it first; the chosen action then runs as usual.
  if (el.closest("#menu-root") && act !== "menu-close") setMenu(false);
  switch (act) {
    case "menu": setMenu(!S.menu); break;
    case "menu-close": setMenu(false); break;
    case "tag": S.confirm = el.dataset.id; renderModal(); break;
    case "cancel-confirm": S.confirm = null; renderModal(); break;
    case "confirm-tag": { const t = S.confirm; S.confirm = null; renderModal(); run(ops.tag(t)); break; }
    case "retract": run(ops.retract()); break;
    case "accept": run(ops.accept()); break;
    case "dispute": run(ops.dispute()); break;
    case "vote": run(ops.vote(el.dataset.v === "yes")); break;
    case "later": S.dismissed.add(el.dataset.key); renderModal(); break;
    case "disconnect": disconnect(); break;
    case "change-pw": S.pwModal = true; renderModal(); break;
    case "close-pw": S.pwModal = false; renderModal(); break;
    case "loc-open": openLocModal(); break;
    case "loc-close": S.locModal = false; renderModal(); break;
    case "loc-start":
      locAction(async () => { const k = randomKey(); await S.backend.setLocationKey(S.me, k); S.locKey = k; S.locMsg = ""; });
      break;
    case "loc-regen":
      if (!confirm("Make a new key? Your current Shortcut stops working until you paste in the new key.")) break;
      locAction(async () => { const k = randomKey(); await S.backend.setLocationKey(S.me, k); S.locKey = k; S.locMsg = "New key created. Update the body in your Shortcut."; });
      break;
    case "loc-stop":
      if (!confirm("Stop sharing? Your location is removed from the map right away, and your Shortcut's check-ins will be rejected. Also delete the automation on your phone.")) break;
      locAction(async () => { await S.backend.stopSharing(S.me); S.locKey = null; S.locMsg = "Sharing is off and your location was removed."; });
      break;
    case "loc-test": checkInNow(true); break;
    case "checkin": checkInNow(false); break;
    case "copy": {
      const txt = el.dataset.copy === "url" ? S.backend.pingEndpoint(S.me) : pingBody(S.locKey);
      navigator.clipboard.writeText(txt).then(() => toast("Copied."), () => toast("Couldn't copy. Select the text manually."));
      break;
    }
    case "hist-tab":
      if (S.histTab !== el.dataset.tab) {
        const h0 = el.closest(".card")?.offsetHeight;
        S.histTab = el.dataset.tab; store.set("histTab", S.histTab); render();
        histFlip(h0);
      }
      break;
    case "tl-sel": if (!TL.justDragged) tlSelect(+el.dataset.i); break;
    case "tl-latest": tlSelect(TL.cur); break;
    case "web-sel": {
      const id = el.dataset.id;
      S.web = S.web.sel === id ? { sel: null, mode: null } : { sel: id, mode: null }; // tap again to clear
      webApply();
      break;
    }
    case "web-mode": S.web.mode = S.web.mode === el.dataset.mode ? null : el.dataset.mode; webApply(); break;
    case "web-reset": S.web = { sel: null, mode: null }; webApply(); break;
    case "map-full": setMapFull(!S.mapFull); break;
    case "notice-tag": {
      // Into whichever text field was used last (the message by default), at the cursor.
      const f = document.getElementById("notice-form");
      const field = S.noticeField === "title" ? f.title : f.body;
      const tag = el.dataset.tag, a = field.selectionStart ?? field.value.length, b = field.selectionEnd ?? a;
      if (field.value.length - (b - a) + tag.length > field.maxLength) break;
      field.value = field.value.slice(0, a) + tag + field.value.slice(b);
      field.focus(); field.setSelectionRange(a + tag.length, a + tag.length);
      noticeSync();
      break;
    }
    case "notice-now": {
      const f = document.getElementById("notice-form");
      const { err } = noticeFromForm(f, true);
      f.querySelector(".err").textContent = err;
      if (err) break;
      S.noticeConfirm = true; noticeSync();
      f.querySelector('[data-act="notice-now-go"]')?.focus();
      break;
    }
    case "notice-now-cancel": S.noticeConfirm = false; noticeSync(); document.querySelector('[data-act="notice-now"]')?.focus(); break;
    case "notice-now-go": submitNotice(document.getElementById("notice-form"), true); break;
    case "gh-remove":
      if (!confirm("Remove the GitHub token from this device? Send immediately will then wait for the next hourly run.")) break;
      store.set(GH_KEY, null); renderMain(); toast("Token removed from this device.");
      break;
    case "notice-del": {
      const n = S.notices?.[el.dataset.id];
      if (!n || !confirm(`Delete the notification for ${dayLabel(n.date) === "Today" ? "today" : dayLabel(n.date)}? This can't be undone.`)) break;
      S.backend.removeNotice(el.dataset.id).then(() => toast("Notification deleted."), () => toast("Couldn't delete it. Check your connection."));
      break;
    }
    case "hero": if (el.classList.contains("compact")) window.scrollTo({ top: 0, behavior: "smooth" }); break;
    case "fit-map": mapSetActive(true); clearTimeout(S.fitTimer); Object.values(S.markers).forEach((x) => x.closeTooltip()); fitMap(); break;
    case "loc-focus": focusPlayer(el.dataset.id); break;
    case "admin-switch": {
      if (el.disabled) break;
      const key = el.dataset.key, label = el.dataset.label;
      const turnOn = el.getAttribute("aria-checked") !== "true";
      el.setAttribute("aria-checked", String(turnOn)); // flip right away; the saved setting re-renders it
      el.disabled = true;
      S.backend.setSetting(key, turnOn)
        .then(() => toast(turnOn ? `${label} is on for everyone.` : `${label} is hidden from players.`))
        .catch((err) => { el.setAttribute("aria-checked", String(!turnOn)); toast(`Couldn't change the setting (${err.code || err.message}).`); })
        .finally(() => { el.disabled = false; });
      break;
    }
    case "admin-clear-locs":
      if (!confirm("Delete everyone's stored check-in? Players who are still sharing will reappear at their next check-in (if the map is on).")) break;
      S.backend.clearLocations(playerIds())
        .then(() => toast("All check-ins cleared."))
        .catch((err) => toast(`Couldn't clear check-ins (${err.code || err.message}).`));
      break;
    case "gen-pw": document.getElementById("reset-form").pw.value = genPassword(); break;
    case "copy-reset": {
      const r = S.lastReset;
      const msg = `Your TAG//OPS password was reset. Sign out if you're still signed in, then pick "${name(r.pid)}" and sign in with: ${r.pw}\n${new URL("./", location.href).href}`;
      navigator.clipboard.writeText(msg).then(() => toast("Message copied."), () => toast("Couldn't copy — select the password manually."));
      break;
    }
    case "clear-reset": S.lastReset = null; renderMain(); break;
    case "admin-confirm": case "admin-void": {
      const p = S.game?.pending;
      if (!p) break;
      const verb = act === "admin-confirm" ? "Force-confirm" : "Void";
      if (!confirm(`${verb} ${name(p.from)}'s tag on ${name(p.to)}? This skips the normal accept/audit process.`)) break;
      run((act === "admin-confirm" ? ops.adminConfirm : ops.adminVoid)(pkey(p)));
      break;
    }
    case "admin-undo": {
      const last = derive(S.game).last;
      if (!last || !confirm(`Undo ${name(last.from)}'s tag on ${name(last.to)}? ${name(last.from)} becomes IT again.`)) break;
      run(ops.adminUndo(pkey(last)));
      break;
    }
    case "alerts": openAlertModal(); break;
    case "alerts-close": S.alertModal = false; S.alertAuto = false; renderModal(); break;
    case "brief-on": {
      const hour = +document.getElementById("brief-hour").value;
      pushAction(async () => { await pushOn(hour); S.pushMsg = `✓ You're signed up. Your first brief arrives at ${hourLabel(hour)}.`; });
      break;
    }
    case "brief-off": pushAction(pushOff); break;
    case "brief-preview": pushAction(previewBrief); break;
    case "demo-reset": S.backend.reset?.(); toast("Demo data reset."); break;
  }
});
document.addEventListener("submit", (e) => {
  if (e.target.id === "pw-form") { e.preventDefault(); changePassword(e.target); }
  if (e.target.id === "reset-form") { e.preventDefault(); adminReset(e.target); }
  if (e.target.id === "log-form") { e.preventDefault(); submitLog(e.target); }
  if (e.target.id === "start-form") { e.preventDefault(); submitStart(e.target); }
  if (e.target.id === "notice-form") { e.preventDefault(); submitNotice(e.target); }
  if (e.target.id === "gh-form") { e.preventDefault(); saveGh(e.target); }
});
document.addEventListener("keydown", (e) => {
  // Escape leaves the full screen map first.
  if (e.key === "Escape" && S.mapFull && !S.menu && !$modal.innerHTML.trim()) { e.preventDefault(); setMapFull(false); return; }
  // Escape also clears the Tag web focus (when no dialog or menu is open).
  if (e.key === "Escape" && S.web.sel && !S.menu && !$modal.innerHTML.trim()) { S.web = { sel: null, mode: null }; webApply(); }
  // Tag web players (SVG groups) act as buttons for keyboard users.
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.('.web-p[data-act="web-sel"]')) {
    e.preventDefault(); e.target.dispatchEvent(new MouseEvent("click", { bubbles: true })); return;
  }
  // Check-in list rows act like buttons for keyboard users too.
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.('[data-act="loc-focus"]')) { e.preventDefault(); focusPlayer(e.target.dataset.id); return; }
  if (S.menu) {
    // Menu keys: Escape closes (back to the name button); arrows / Home / End move between items.
    if (e.key === "Escape") { e.preventDefault(); setMenu(false, true); return; }
    const items = [...$menu.querySelectorAll(".me-item")];
    const i = items.indexOf(document.activeElement);
    const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
    if (go !== undefined && items.length) { e.preventDefault(); items[(go + items.length) % items.length].focus(); return; }
    if (e.key === "Tab") setTimeout(() => { if (S.menu && !$menu.contains(document.activeElement)) setMenu(false); });
  }
  if (e.key === "Escape" && (S.confirm || S.pwModal || S.locModal || S.alertModal)) { S.confirm = null; S.pwModal = false; S.locModal = false; S.alertModal = false; renderModal(); }
});
document.addEventListener("input", (e) => { if (e.target.closest?.("#notice-form")) { S.noticeConfirm = false; noticeSync(); } });
document.addEventListener("focusin", (e) => { if (e.target.closest?.("#notice-form") && (e.target.name === "title" || e.target.name === "body")) S.noticeField = e.target.name; });
// Changing the delivery time saves right away when the brief is already on.
document.addEventListener("change", (e) => {
  if (e.target.id !== "brief-hour") return;
  const hour = +e.target.value;
  S.pickHour = hour;
  if (!S.push) return;
  pushAction(async () => {
    await S.backend.savePush(S.me, deviceId(), { hour, tz: myTz() });
    S.push = await S.backend.getPush(S.me, deviceId());
    S.pushMsg = `✓ Saved. Your brief arrives daily at ${hourLabel(hour)}.`;
  });
});

// ── Clock tick: live timers, leaderboard, auto-escalation ───
function tick() {
  if (S.screen !== "main" || !S.game?.start) return;
  const d = derive(S.game);
  const t = document.getElementById("main-timer");
  if (t) { t.innerHTML = clockHTML(now() - d.since); if (SC.m && window.scrollY > 0) heroApply(); } // keep the slim bar's timer right-aligned as digits change
  const lb = document.getElementById("lb-body");
  if (lb) lb.innerHTML = leaderboardHTML(d);
  document.querySelectorAll("[data-ago]").forEach((el) => { el.textContent = ago(+el.dataset.ago); });
  // Refresh check-in ages and colors once a minute (they only change at minute granularity).
  if (!S.lastLocRefresh || Date.now() - S.lastLocRefresh > 60000) { S.lastLocRefresh = Date.now(); updateMap(); }
  document.querySelectorAll("[data-countdown]").forEach((el) => { el.textContent = countdown(+el.dataset.countdown); });
  document.querySelectorAll("[data-tl-since]").forEach((el) => { el.textContent = shortDur(now() - +el.dataset.tlSince); });

  // Any open client can push an unanswered tag into audit once the response window passes.
  const p = S.game.pending;
  if (p?.status === "awaiting" && now() - p.at >= TIMEOUT) {
    const k = pkey(p);
    if (!S.escalating.has(k)) { S.escalating.add(k); run(ops.escalate(k)); }
  }
}

// ── Boot ─────────────────────────────────────────────────────
async function boot() {
  S.creds = readCreds();
  if (!DEMO && !isConfigured()) return show("unconfigured");
  show("loading");
  try {
    const mod = DEMO ? await import(`./backend-demo.js?v=${APP_VERSION}`) : await import(`./backend-firebase.js?v=${APP_VERSION}`);
    S.backend = mod.createBackend();
  } catch (e) {
    console.error(e);
    return show("error", "Couldn't load the secure channel. Check your connection and reload.");
  }
  S.backend.watchAuth(onAuth);
  setInterval(tick, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
}
boot();

// Installable app support (see sw.js). Fails silently where service workers aren't available.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("Service worker not registered:", e));
}
