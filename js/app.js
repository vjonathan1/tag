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
import { briefState, buildBrief, localParts } from "./briefs.js";

// Shown in the footer so you can check which version a device is running.
// Keep in sync with the ?v= numbers in index.html.
const APP_VERSION = 21;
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
  S.locs = {}; S.locSub = false; S.locModal = false; S.fitSig = null;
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
  const top = r.bottom + window.scrollY + 10;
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
    <section class="card hero">
      <span class="reticle tl"></span><span class="reticle tr"></span><span class="reticle bl"></span><span class="reticle br"></span>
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
  const keepFields = {}, keepOpen = [];
  document.querySelectorAll("#admin-console form").forEach((f) =>
    [...f.elements].forEach((el) => { if (el.name) keepFields[`${f.id}.${el.name}`] = el.value; }));
  document.querySelectorAll("#admin-console, #admin-console details").forEach((el) => keepOpen.push(el.open));

  $app.innerHTML = `
    <header class="topbar">
      <div class="brand"><span class="brand-mark"></span>TAG<span>//</span>OPS</div>
      <button type="button" class="agent-chip" id="me-btn" data-act="menu" aria-haspopup="menu" aria-expanded="${S.menu}" aria-controls="me-menu" title="Your menu">
        <span class="dot"></span><span class="lbl">Agent</span><b>${esc(name(me))}</b>${ICON.chevron}
      </button>
    </header>
    <main class="wrap">
      <div class="stack">${hero}${pendingHTML(p)}${targets}</div>
      <div class="cols">
        <section class="card">
          <div class="card-head"><h2>Recent tags</h2><span class="mono dim">Last 3</span></div>
          <ul class="list">${historyHTML(d)}</ul>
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
            <button class="btn btn-sm" data-act="fit-map">Fit all</button>
            ${checkinBtn()}
          </span>
        </div>
        <div id="map-slot" class="map-slot"></div>
        <ul class="list loc-list" id="loc-list">${locListHTML(d)}</ul>
        <p class="lb-note map-legend">
          <span><i class="dot-fresh"></i>Under ${CHECKIN_HOURS}h</span>
          <span><i class="dot-late"></i>${CHECKIN_HOURS}–${CHECKIN_HOURS * 2}h (overdue)</span>
          <span><i class="dot-stale"></i>Over ${CHECKIN_HOURS * 2}h</span>
        </p>
        <p class="lb-note">Check-ins arrive about every ${CHECKIN_HOURS} hours from players who turned on <b>Location</b> sharing. Only the latest one is kept.</p>
      </section>` : ""}
      ${isAdmin() ? adminHTML(d, p) : ""}
      <footer class="foot">
        <span>TAG//OPS v${APP_VERSION} · ${playerIds().length} agents · ${d.log.length} confirmed tags · <a class="foot-link" href="privacy.html">Privacy</a></span>
      </footer>
    </main>`;

  document.querySelectorAll("#admin-console form").forEach((f) =>
    [...f.elements].forEach((el) => { const k = `${f.id}.${el.name}`; if (el.name && k in keepFields) el.value = keepFields[k]; }));
  document.querySelectorAll("#admin-console, #admin-console details").forEach((el, i) => { if (i < keepOpen.length) el.open = keepOpen[i] || (i === 0 && !!S.lastReset); });
  mountMap();
  if (!S.pushSynced) { S.pushSynced = true; syncPush(); setTimeout(maybePromptBrief, 1500); }
}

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

function mountMap() {
  const slot = document.getElementById("map-slot");
  if (!slot) { S.fitSig = null; return; } // map hidden: refit when it comes back
  // The map element is created once and moved into each re-render, so Leaflet keeps its state.
  if (!S.mapEl) { S.mapEl = document.createElement("div"); S.mapEl.className = "map"; }
  slot.appendChild(S.mapEl);
  if (S.map) { S.map.invalidateSize(); updateMap(); return; }
  loadLeaflet().then((L) => {
    if (S.map) return;
    S.map = L.map(S.mapEl, { zoomControl: true, attributionControl: true, worldCopyJump: true }).setView([39.5, -98.35], 4);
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
  if (adminBlock) adminBlock.outerHTML = adminMapHTML(); // keep the stored check-in count current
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
  // moves, or stops sharing). "Fit all" does the same on demand after manual panning.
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
  const last = d.last;
  return `
    <details class="card admin-card" id="admin-console" ${r ? "open" : ""}>
      <summary class="card-head"><h2>Command console</h2><span class="mono dim">Admin only ▾</span></summary>
      <div class="admin-grid">
        <div class="admin-block">
          <h3>Reset a password</h3>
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
          <p class="hint">Signs them out everywhere. To change your own password, use <b>Change password</b> below.</p>
        </div>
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
        ${adminMapHTML()}
        ${adminLogHTML(d, p)}
      </div>
    </details>`;
}

function adminMapHTML() {
  const on = mapEnabled();
  const count = Object.values(S.locs).filter(Boolean).length;
  return `
    <div class="admin-block" id="admin-map-block">
      <h3>Field map</h3>
      <p>${on ? "<b>On</b>: visible to all players." : "<b>Off</b>: hidden from players (admins still see it). Check-ins are still recorded."}
        ${count} stored check-in${count === 1 ? "" : "s"}.</p>
      <div class="actions">
        <button class="btn btn-sm ${on ? "" : "btn-primary"}" data-act="admin-map">${on ? "Turn map off" : "Turn map on"}</button>
        ${count ? '<button class="btn btn-sm btn-ghost" data-act="admin-clear-locs">Clear all check-ins</button>' : ""}
      </div>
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
    <div class="admin-block admin-wide">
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
      <details class="subdetails">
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
    case "fit-map": clearTimeout(S.fitTimer); Object.values(S.markers).forEach((x) => x.closeTooltip()); fitMap(); break;
    case "loc-focus": focusPlayer(el.dataset.id); break;
    case "admin-map": {
      const turnOn = !mapEnabled();
      if (!confirm(turnOn ? "Turn the Field map on for everyone?" : "Hide the Field map from players? Admins still see it, and check-ins keep coming in.")) break;
      S.backend.setSetting("mapEnabled", turnOn)
        .then(() => toast(turnOn ? "Field map is on." : "Field map is off."))
        .catch((err) => toast(`Couldn't change the setting (${err.code || err.message}).`));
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
});
document.addEventListener("keydown", (e) => {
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
  if (t) t.innerHTML = clockHTML(now() - d.since);
  const lb = document.getElementById("lb-body");
  if (lb) lb.innerHTML = leaderboardHTML(d);
  document.querySelectorAll("[data-ago]").forEach((el) => { el.textContent = ago(+el.dataset.ago); });
  // Refresh check-in ages and colors once a minute (they only change at minute granularity).
  if (!S.lastLocRefresh || Date.now() - S.lastLocRefresh > 60000) { S.lastLocRefresh = Date.now(); updateMap(); }
  document.querySelectorAll("[data-countdown]").forEach((el) => { el.textContent = countdown(+el.dataset.countdown); });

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
