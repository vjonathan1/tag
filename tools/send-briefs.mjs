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
// The hourly job starts at :50 (see the workflow). Looking 15 minutes ahead makes that run count as the
// next hour's: a player who picked 8 AM gets theirs from the ~7:50 run, usually 0–10 minutes before 8,
// since GitHub often starts scheduled jobs a few minutes late.
const LOOKAHEAD_MS = 15 * 60e3;

if (process.argv.includes("--preview")) {
  preview();
} else {
  // Safety net: never let a stuck network call hold the job open.
  const guard = setTimeout(() => { console.error("Timed out after 3 minutes."); process.exit(1); }, 180e3);
  try { await send(); }
  catch (e) { console.error(`Failed: ${e.code ? e.code + ": " : ""}${e.message}`); process.exitCode = 1; }
  // The Firebase admin SDK keeps a live database connection open, which stops Node from exiting
  // on its own (the job would then sit "running" until GitHub's 10-minute timeout). Exit explicitly.
  clearTimeout(guard);
  process.exit(process.exitCode ?? 0);
}

async function send() {
  const env = process.env;
  const missing = ["FIREBASE_SERVICE_ACCOUNT", "VAPID_PRIVATE_KEY"].filter((k) => !env[k]);
  if (!VAPID_PUBLIC_KEY) missing.push("VAPID_PUBLIC_KEY (in js/config.js)");
  if (missing.length) { console.error(`Not configured. Missing: ${missing.join(", ")}`); process.exit(1); }

  const { initializeApp, cert } = await import("firebase-admin/app");
  const { getDatabase } = await import("firebase-admin/database");
  const { default: webpush } = await import("web-push");
  const { createECDH } = await import("node:crypto");

  // Check 1: the two halves of the notification key belong together.
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(env.VAPID_PRIVATE_KEY.trim(), "base64url"));
    if (ecdh.getPublicKey("base64url") !== VAPID_PUBLIC_KEY) {
      throw new Error("VAPID_PRIVATE_KEY (GitHub secret) doesn't match VAPID_PUBLIC_KEY in js/config.js. Re-copy both from the same run of make-vapid-keys.mjs.");
    }
  } catch (e) { if (e.message.startsWith("VAPID")) throw e; throw new Error(`VAPID_PRIVATE_KEY looks malformed (${e.message}).`); }
  console.log("✓ Notification keys match.");

  // Check 2: the service account parses and is for this Firebase project.
  let sa;
  try { sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); }
  catch { throw new Error("FIREBASE_SERVICE_ACCOUNT isn't valid JSON. Paste the downloaded file's entire contents, including the { and }."); }
  if (sa.project_id !== firebaseConfig.projectId) {
    throw new Error(`FIREBASE_SERVICE_ACCOUNT is for project "${sa.project_id}", but js/config.js uses "${firebaseConfig.projectId}".`);
  }
  console.log("✓ Service account is for this project.");

  initializeApp({ credential: cert(sa), databaseURL: firebaseConfig.databaseURL });
  const db = getDatabase();
  const read = async (path) => (await db.ref(path).get()).val();
  const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error(
    "Couldn't read the database within 30 seconds. The service account key may have been deleted or revoked: generate a new one and update the secret.")), ms));
  const [players, game, push] = await Promise.race([Promise.all([read("meta/players"), read("game"), read("push")]), timeout(30e3)]);
  const devCount = Object.values(push || {}).reduce((a, d) => a + Object.keys(d || {}).length, 0);
  console.log(`✓ Database read. ${devCount} subscribed device(s) across ${Object.keys(push || {}).length} player(s).`);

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
      const { date, hour } = localParts(now + LOOKAHEAD_MS, s.tz);
      const due = force
        ? !only || only === pid
        : s.last !== date && hour >= s.hour && hour < s.hour + CATCH_UP_HOURS;
      if (!due) { n.notDue++; continue; }
      if (!s.endpoint || !s.keys) { n.failed++; console.error("One subscription is incomplete; turn the daily brief off and on again on that device."); continue; }

      const brief = buildBrief({ pid, state, names, date, now });
      const payload = JSON.stringify({ ...brief, tag: "daily-brief", url: site });
      try {
        // urgency "high": Android delivers right away instead of holding it until the phone wakes up.
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 6 * 3600, urgency: "high" });
        await db.ref(`push/${pid}/${dev}/last`).set(date);
        n.sent++;
      } catch (e) {
        // 404/410: the browser dropped this subscription (app deleted, permission revoked…). Clean it up.
        if (e.statusCode === 404 || e.statusCode === 410) { await db.ref(`push/${pid}/${dev}`).remove(); n.expired++; }
        else {
          n.failed++;
          // The push service's reason (e.g. "BadJwtToken") contains no personal data.
          const host = (() => { try { return new URL(s.endpoint).host; } catch { return "?"; } })();
          console.error(`One send failed: ${host} answered HTTP ${e.statusCode ?? "?"} ${String(e.body || e.message || "").slice(0, 200)}`);
        }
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
