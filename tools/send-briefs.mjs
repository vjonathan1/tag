// ─────────────────────────────────────────────────────────────
//  Sends each subscribed device its daily brief (Web Push), plus any custom notifications an
//  admin scheduled in the Command console (notices/<id>, see js/briefs.js).
//  Runs every hour from .github/workflows/daily-brief-notif.yml. A device gets its brief on the first
//  run at or after the hour its player picked (in their own time zone), once per day.
//  Custom notifications for a reader's date either replace that day's brief (no hour set) or go
//  out on the first run at or after their own hour. A brief-slot one that's added after that day's
//  brief already went out is sent on the next run instead. "Send immediately" ones (asap) go out on
//  the next run, whatever the time (the app can start a run right away). Ones more than two days old
//  are deleted. Each run also refreshes pushInfo, the admin-visible summary of who has the brief on
//  (hour, time zone, last brief date; never push addresses).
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
import { briefState, buildBrief, buildNotice, noticeIsFor, localParts, POOLS } from "../js/briefs.js";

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
  const [players, game, push, noticesRaw] = await Promise.race([Promise.all([read("meta/players"), read("game"), read("push"), read("notices")]), timeout(30e3)]);
  const devCount = Object.values(push || {}).reduce((a, d) => a + Object.keys(d || {}).length, 0);
  console.log(`✓ Database read. ${devCount} subscribed device(s) across ${Object.keys(push || {}).length} player(s).`);

  const state = briefState(game);
  if (!players || !state) { console.log("No game yet. Nothing to send."); return; }
  const names = Object.fromEntries(Object.entries(players).map(([id, p]) => [id, p.name]));

  const site = env.SITE_URL || "./";
  webpush.setVapidDetails(site.startsWith("http") ? site : "mailto:noreply@example.com", VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
  const force = env.FORCE === "true", only = (env.ONLY || "").trim().toLowerCase();
  // Player ids are public (js/config.js), so echoing the one that was typed in is fine.
  console.log(force ? `Mode: forced${only ? ` for player "${only}"` : " for everyone"}.` : "Mode: scheduled (each device at its chosen hour, once a day).");
  if (!force && only) console.log(`Note: player "${only}" was given without force, so it's ignored. Tick "force" to send now.`);

  const n = { sent: 0, notDue: 0, expired: 0, failed: 0, custom: 0, replaced: 0 };
  const now = Date.now();

  // Custom notifications: drop ones more than two days past (every time zone has moved on by then).
  const notices = [];
  for (const [id, x] of Object.entries(noticesRaw || {})) {
    if (!x?.date || Date.parse(x.date + "T00:00:00Z") + 2 * 864e5 < now) { await db.ref(`notices/${id}`).remove(); continue; }
    notices.push({ id, ...x });
  }
  notices.sort((a, b) => (a.at || 0) - (b.at || 0));
  if (notices.length) console.log(`${notices.length} custom notification(s) scheduled.`);

  // Sends one notification. Returns false if the device's subscription is gone (and removes it).
  const deliver = async (pid, dev, s, msg, tag) => {
    const payload = JSON.stringify({ ...msg, tag, url: site });
    try {
      // urgency "high": Android delivers right away instead of holding it until the phone wakes up.
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 6 * 3600, urgency: "high" });
      return true;
    } catch (e) {
      // 404/410: the browser dropped this subscription (app deleted, permission revoked…). Clean it up.
      if (e.statusCode === 404 || e.statusCode === 410) { await db.ref(`push/${pid}/${dev}`).remove(); n.expired++; return false; }
      n.failed++;
      // The push service's reason (e.g. "BadJwtToken") contains no personal data.
      const host = (() => { try { return new URL(s.endpoint).host; } catch { return "?"; } })();
      console.error(`One send failed: ${host} answered HTTP ${e.statusCode ?? "?"} ${String(e.body || e.message || "").slice(0, 200)}`);
      return null;
    }
  };

  for (const [pid, devices] of Object.entries(push || {})) {
    if (!players[pid]) continue;
    for (const [dev, s] of Object.entries(devices || {})) {
      const { date, hour } = localParts(now + LOOKAHEAD_MS, s.tz);
      if (!s.endpoint || !s.keys) { n.failed++; console.error("One subscription is incomplete; turn the daily brief off and on again on that device."); continue; }
      const mine = notices.filter((x) => !x.asap && x.date === date && noticeIsFor(x, pid, state));
      // "Send immediately": any run within 12 hours of it being saved (a forced run for one player only sends theirs).
      const now1 = notices.filter((x) => x.asap && (x.at || 0) > now - 12 * 3600e3 && noticeIsFor(x, pid, state) && (!force || !only || only === pid));

      // 1) The daily brief slot. A custom notification with no hour takes its place that day.
      const due = force
        ? !only || only === pid
        : s.last !== date && hour >= s.hour && hour < s.hour + CATCH_UP_HOURS;
      const key = `${pid}~${dev}`;
      let alive = true, briefDone = s.last === date;
      if (!due) n.notDue++;
      else {
        const replace = mine.filter((x) => x.hour == null);
        const msgs = replace.length
          ? replace.map((notice) => buildNotice({ notice, pid, state, names, date, now }))
          : [buildBrief({ pid, state, names, date, now })];
        let ok = false;
        for (const [i, msg] of msgs.entries()) {
          const r = await deliver(pid, dev, s, msg, i ? `daily-brief-${i}` : "daily-brief");
          if (r === false) { alive = false; break; }
          if (r) ok = true;
        }
        if (ok) {
          await db.ref(`push/${pid}/${dev}/last`).set(date);
          for (const x of replace) { await db.ref(`notices/${x.id}/sent/${key}`).set(true); (x.sent ||= {})[key] = true; }
          n.sent++; briefDone = true; if (replace.length) n.replaced++;
        }
      }

      // 2) "Send immediately" ones, once per device.
      if (!alive) continue;
      for (const notice of now1) {
        if (notice.sent?.[key]) continue;
        const r = await deliver(pid, dev, s, buildNotice({ notice, pid, state, names, date, now }), `notice-${notice.id}`);
        if (r === false) { alive = false; break; }
        if (r) { await db.ref(`notices/${notice.id}/sent/${key}`).set(true); (notice.sent ||= {})[key] = true; n.custom++; }
      }

      // 3) Custom notifications with their own hour, once per device (not part of a forced run).
      //    Also brief-slot ones that missed the slot because that day's brief had already gone out.
      if (!alive || force) continue;
      for (const notice of mine) {
        if (notice.sent?.[key]) continue;
        if (notice.hour == null ? !briefDone : hour < notice.hour || hour >= notice.hour + CATCH_UP_HOURS) continue;
        const r = await deliver(pid, dev, s, buildNotice({ notice, pid, state, names, date, now }), `notice-${notice.id}`);
        if (r === false) break;
        if (r) { await db.ref(`notices/${notice.id}/sent/${key}`).set(true); n.custom++; }
      }
    }
  }
  console.log(`Daily brief: ${n.sent} sent (${n.replaced} replaced by a custom notification), ${n.notDue} not due yet, ${n.expired} expired removed, ${n.failed} failed.`);
  if (notices.length) console.log(`Custom notifications (timed or immediate): ${n.custom} sent.`);

  // Refresh the admin-visible summary from the signups as they are now (after removals and `last` updates).
  const fresh = (await read("push")) || {};
  const info = {};
  for (const [pid, devices] of Object.entries(fresh)) {
    for (const [dev, x] of Object.entries(devices || {})) {
      if (typeof x?.hour !== "number" || !x.tz) continue;
      (info[pid] ||= {})[dev] = { hour: x.hour, tz: x.tz, ...(x.at ? { at: x.at } : {}), ...(x.last ? { last: x.last } : {}) };
    }
  }
  await db.ref("pushInfo").set(info);
  if (force && only && !push?.[only]) {
    console.log(`No signed-up devices for player "${only}". Check the id matches js/config.js, and that this player turned on the daily brief (Alerts) on their phone.`);
  }
  if (n.failed && !n.sent && !n.custom) process.exitCode = 1;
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
