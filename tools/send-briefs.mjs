// ─────────────────────────────────────────────────────────────
//  Sends each subscribed device its daily brief (Web Push).
//  Runs every hour from .github/workflows/daily-brief.yml. A device gets its brief on the first
//  run at or after the hour its player picked (in their own time zone), once per day.
//
//  Needs (as GitHub Actions secrets → environment variables):
//    FIREBASE_SERVICE_ACCOUNT  the whole service-account JSON (Firebase → Project settings → Service accounts)
//    VAPID_PRIVATE_KEY         from tools/make-vapid-keys.mjs (the public half goes in js/config.js)
//  Optional:
//    SITE_URL   the app's address (opens when a notification is tapped)     FORCE=true  send now, ignoring times
//    ONLY       a player id: with FORCE, send only to that player's devices
//
//  The Actions log of a PUBLIC repo is public, so this script logs counts only, never names or endpoints.
//
//  Local, no setup needed:  node tools/send-briefs.mjs --preview   (prints sample briefs from made-up data)
// ─────────────────────────────────────────────────────────────
import { firebaseConfig, PLAYERS, VAPID_PUBLIC_KEY } from "../js/config.js";
import { briefState, buildBrief, localParts, POOLS } from "../js/briefs.js";

// If a scheduled run is skipped or late, still send up to this many hours after the chosen time.
const CATCH_UP_HOURS = 6;

if (process.argv.includes("--preview")) {
  preview();
} else {
  await send();
}

async function send() {
  const env = process.env;
  const missing = ["FIREBASE_SERVICE_ACCOUNT", "VAPID_PRIVATE_KEY"].filter((k) => !env[k]);
  if (!VAPID_PUBLIC_KEY) missing.push("VAPID_PUBLIC_KEY (in js/config.js)");
  if (missing.length) { console.error(`Not configured. Missing: ${missing.join(", ")}`); process.exit(1); }

  const { initializeApp, cert } = await import("firebase-admin/app");
  const { getDatabase } = await import("firebase-admin/database");
  const { default: webpush } = await import("web-push");

  initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)), databaseURL: firebaseConfig.databaseURL });
  const db = getDatabase();
  const read = async (path) => (await db.ref(path).get()).val();
  const [players, game, push] = await Promise.all([read("meta/players"), read("game"), read("push")]);

  const state = briefState(game);
  if (!players || !state) { console.log("No game yet. Nothing to send."); return; }
  const names = Object.fromEntries(Object.entries(players).map(([id, p]) => [id, p.name]));

  const site = env.SITE_URL || "./";
  webpush.setVapidDetails(site.startsWith("http") ? site : "mailto:noreply@example.com", VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
  const force = env.FORCE === "true", only = (env.ONLY || "").trim().toLowerCase();

  const n = { sent: 0, notDue: 0, expired: 0, failed: 0 };
  const now = Date.now();
  for (const [pid, devices] of Object.entries(push || {})) {
    if (!players[pid]) continue;
    for (const [dev, s] of Object.entries(devices || {})) {
      const { date, hour } = localParts(now, s.tz);
      const due = force
        ? !only || only === pid
        : s.last !== date && hour >= s.hour && hour < s.hour + CATCH_UP_HOURS;
      if (!due) { n.notDue++; continue; }

      const brief = buildBrief({ pid, state, names, date, now });
      const payload = JSON.stringify({ ...brief, tag: "daily-brief", url: site });
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 6 * 3600, urgency: "normal" });
        await db.ref(`push/${pid}/${dev}/last`).set(date);
        n.sent++;
      } catch (e) {
        // 404/410: the browser dropped this subscription (app deleted, permission revoked…). Clean it up.
        if (e.statusCode === 404 || e.statusCode === 410) { await db.ref(`push/${pid}/${dev}`).remove(); n.expired++; }
        else { n.failed++; console.error(`One send failed (HTTP ${e.statusCode ?? "?"}).`); }
      }
    }
  }
  console.log(`Daily brief: ${n.sent} sent, ${n.notDue} not due yet, ${n.expired} expired removed, ${n.failed} failed.`);
  if (n.failed && !n.sent) process.exitCode = 1;
}

// Prints a week of briefs for two sample players using made-up timings, plus the prompt counts.
function preview() {
  const names = Object.fromEntries(PLAYERS.map((p) => [p.id, p.name]));
  const ids = Object.keys(names);
  const H = 3600e3, now = Date.now();
  const scenarios = [
    { label: "IT for 5 hours", state: { it: ids[1], since: now - 5 * H, by: ids[0] } },
    { label: "IT for 4 days", state: { it: ids[2], since: now - 98 * H, by: ids[1] } },
  ];
  for (const { label, state } of scenarios) {
    console.log(`\n=== ${label} (${names[state.it]} is IT, tagged by ${names[state.by]}) ===`);
    for (const pid of [state.it, state.by, ids[ids.length - 1]]) {
      console.log(`\n-- as ${names[pid]} --`);
      for (let d = 0; d < 7; d++) {
        const date = localParts(now + d * 864e5, "UTC").date;
        const b = buildBrief({ pid, state, names, date, now });
        console.log(`${date}  ${b.title}: ${b.body}`);
      }
    }
  }
  const count = (o) => Object.values(o).reduce((a, l) => a + l.length, 0);
  console.log(`\nPrompts: ${count(POOLS.IT)} for the tagger, ${count(POOLS.WATCH)} for everyone else.`);
}
