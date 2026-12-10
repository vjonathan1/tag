// ─────────────────────────────────────────────────────────────
//  Daily brief: the text of each player's daily notification, plus the admin's scheduled
//  ("custom") notifications, which use the same placeholders.
//
//  Shared by the app (the "preview" in the Alerts panel) and by tools/send-briefs.mjs
//  (the GitHub Action that actually sends them), so the preview always matches what arrives.
//  Pure JavaScript: no browser or Node APIs, so it runs in both.
//
//  Each player gets one prompt per day, picked from the pools below. The pick is random-looking
//  but repeatable: it's seeded by (date, player), so the preview and the real notification agree,
//  and different players get different orders. Each player sees every prompt in the pool before
//  any prompt repeats (the pool changes as the stint gets older, which reshuffles the order).
//
//  Placeholders:
//    {it}   first name of whoever is IT          {by}   who tagged them (left out if nobody has yet)
//    {you}  the reader's first name              {rand} a random other player who isn't IT
//    {dur}  how long IT has lasted ("3 days")    {day}  which day of the stint it is (1, 2, 3…)
// ─────────────────────────────────────────────────────────────

// For the player who IS IT.
const IT = {
  any: [
    "⏰ It's time to tag someone new.",
    "Who will you tag today?",
    "{dur} as IT. ⏳ The squad is getting comfortable. Fix that.",
    "Mission briefing: locate a target, close the distance, make contact.",
    "Your shadow is not a valid target. Try a person.",
    "Intel suggests {rand} has let their guard down. 👀",
    "Nobody stays IT forever. Unless they stop trying...",
    "Today's objective: Pass the title. Tomorrow's objective: stay far away.",
    "The leaderboard is watching, {you}. Every minute counts. ⌚",
    "Stealth over speed. Get close before they notice.",
    "🎯 Pick a target. Commit. Don't look back.",
    "The best tags start with a friendly 👋 \"hey, got a sec?\"",
    "{rand} hasn't been looking over their shoulder lately. Just saying. 🤷",
    "⌛ Agents who wait get nothing. Move out.",
    "Clock's running: {dur} and counting.",
    "Plan A: sneak up. Plan B: run. Plan C: act casual, then run.",
    "{rand} thinks you've given up. Prove him wrong.",
    "🌎 Somewhere out there, someone is getting comfortable. Find him and capitalize.",
    "Status: IT. Mood: hunting. 🎯",
    "A good agent studies patterns. Who's predictable this week?",
    "Today's lucky target: 🎯{rand}. Probably. Maybe? Go find out.",
    "You can't tag anyone from the couch, {you}.",
    "Every hour you stay IT goes on your permanent record.",
    "Operation Pass-It-On is a go. Awaiting your move.",
    "Reminder: You are IT. This is not a drill.",
    "Need a target? How about {rand}?",
  ],
  // Tagged within the last 24 hours.
  fresh: [
    "{by} got you. Return the favor to someone else.",
    "Fresh tag from {by}. Shake it off and pass it on.",
    "New day, new IT. That's you. Go.",
    "Day one as IT is the best day to end it.",
    "{by} is celebrating right now. Ruin someone else's day.",
  ],
  // IT for 3 days or more.
  long: [
    "{dur}?! The squad is laughing. Time to act.",
    "Day {day} as IT. This is becoming a lifestyle.",
    "Long stints wreck the leaderboard. End this one today.",
    "Day {day}. The squad has started to forget you're a threat. Use that.",
    "{dur} as IT. Time for a new strategy, agent.",
    "{dur}?? This is supposed to be a game of tag, not a lifelong career.",
    "You've been plotting for {day} days. Must be a really good plan.",
    "Wow. {day} days. You know, some people would call this complacency, {you}.",
    "Just so you know, tag is literally child's play. Tag someone today, {you}.",
    "To clarify, bigger numbers on this leaderboard are actually worse. And right now you're at {dur}.",
  ],
};

// For everyone else.
const WATCH = {
  any: [
    "{it} has been IT for {dur}. Stay on the lookout!",
    "Field report: {it} is IT. Keep your head on a swivel.",
    "🚨 Threat level elevated: {it} is IT.",
    "Check your six. {it} could be anywhere.",
    "{it} is IT. Trust no one who waves at you.",
    "Today's survival tip: never let {it} get within arm's reach.",
    "Reminder: {it} is still IT after {dur}. They're getting desperate.",
    "🏃 Keep moving, agent. {it} is hunting.",
    "If {it} suddenly wants to hang out, it's a trap.",
    "{it} is IT. Plan your exits accordingly.",
    "Briefing: Subject: {it}, Status: IT, Time on the Clock: {dur}. Avoid contact.",
    "Stay sharp. {it} only needs one moment.",
    "🔍 Intel says {it} is going after {rand}. Or you. Probably you.",
    "Watch the doors today. {it} is IT.",
    "Friendly reminder: {it} is not your friend today.",
    "{it} has had {dur} to plan. Assume they have a plan.",
    "👤 Low profile today, {you}. {it} is IT.",
    "The safest place is wherever {it} isn't.",
    "Every hour {it} stays IT helps your leaderboard spot. Keep dodging.",
    "Eyes open 👀: {it} has been IT for {dur}.",
    "📍 Suspicious activity reported near {rand}. {it} may be closing in.",
    "Rule one: don't get tagged. Rule two: see rule one.",
    "{it} is IT. Act natural. Stay out of reach.",
    "Agent {you}, your mission today: absolutely nothing involving {it}.",
    "{it} has been IT for {dur}. Don't be the one who ends the streak.",
    "Don't trust {it}. Or {rand}. You know, just to be safe",
    "Be wary of {it}-shaped shadows today",
  ],
  // IT changed hands within the last 24 hours.
  fresh: [
    "Breaking: {by} tagged {it}. New hunter on the loose.",
    "{it} just became IT. They're motivated. Be careful.",
    "New IT alert: {it}. Fresh hunters are the most dangerous.",
    "{by} passed it to {it}. Everyone else: stay alert.",
  ],
  // The same person has been IT for 3 days or more.
  long: [
    "{it} has been IT for {dur}. Desperation makes people bold. Stay alert.",
    "Day {day} of {it} being IT. Don't be the one who ends the streak.",
    "{it} has been IT for {dur}. Someone check on them. From a distance.",
    "Day {day}. {it} is running out of patience, and you're running out of luck.",
    "You won't be the reason {it}'s {day}-day streak comes to an end. Right? Right?!",
    "Every day that passes gives {it} more time to plan his attack. Stay ready.",
  ],
  // The reader made the most recent tag (in the last 3 days).
  yours: [
    "You tagged {it} {dur} ago. They haven't forgotten.",
    "{it} owes you one, and not in a good way. Watch out.",
    "Revenge is on {it}'s mind. You know why.",
  ],
};

const DAY = 864e5;
const toArr = (v) => (Array.isArray(v) ? v.filter(Boolean) : v ? Object.keys(v).sort((a, b) => a - b).map((k) => v[k]) : []);

// Who is IT, since when, and who tagged them, from game/start + game/log (same rules as the app).
export function briefState(game) {
  if (!game?.start) return null;
  let it = game.start.it, since = game.start.at, by = null;
  for (const t of toArr(game.log)) { it = t.to; since = Math.max(since, t.at); by = t.from; }
  return { it, since, by };
}

// "less than an hour" · "5 hours" · "3 days"
export function span(ms) {
  const h = Math.floor(ms / 3600e3), d = Math.floor(ms / DAY);
  if (h < 1) return "less than an hour";
  if (d < 1) return `${h} hour${h === 1 ? "" : "s"}`;
  return `${d} day${d === 1 ? "" : "s"}`;
}

// The calendar date ("2026-12-02") and hour (0–23) at time `ts` in an IANA time zone.
export function localParts(ts, tz) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ts));
  } catch {
    return localParts(ts, "UTC"); // unknown time zone
  }
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) % 24 };
}

// FNV-1a: a small, stable string hash used as the daily "dice roll".
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
// A shuffled order of 0..n-1, the same every time for the same seed.
function shuffled(n, seed) {
  const a = [...Array(n).keys()];
  let s = seed || 1;
  for (let i = n - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
// Deals prompts like a shuffled deck: each player works through every prompt in the pool, in their
// own random order, before any prompt comes back. The deck is reshuffled each time it runs out.
function deal(pid, date, n) {
  const day = Math.floor(Date.parse(date + "T00:00:00Z") / DAY);
  const round = Math.floor(day / n), k = day % n;
  const deck = (r) => shuffled(n, hash(`${pid}|${r}|${n}`));
  // Across a reshuffle, the prompts the last deck ended with move toward the back of the new one,
  // so nothing comes back within about a week. A deck's last `m` cards never move, which keeps
  // "how did the previous deck end" a simple calculation.
  const m = Math.min(7, Math.floor(n / 3));
  const cur = deck(round), prevEnd = new Set(deck(round - 1).slice(n - m));
  const body = cur.slice(0, n - m);
  const order = [...body.filter((x) => !prevEnd.has(x)), ...body.filter((x) => prevEnd.has(x)), ...cur.slice(n - m)];
  return order[k];
}

// "Rece Stewart" → "RS"; one word → its first two letters ("Rece" → "RE"). Same rule as the app's avatars.
export function initialsOf(fullName) {
  const words = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length > 1 ? words.map((w) => w[0]).join("") : words[0]).slice(0, 2).toUpperCase();
}

// The placeholder values for one reader on one day. `seed` varies {rand} (the daily brief uses "rand").
function briefVars({ pid, state, names, date, now, seed = "rand" }) {
  const first = (id) => String(names?.[id] || id || "").trim().split(/\s+/)[0];
  const ms = Math.max(0, now - state.since);
  const days = Math.floor(ms / DAY);
  const others = Object.keys(names || {}).filter((id) => id !== pid && id !== state.it).sort();
  const rand = others.length ? first(others[hash(`${date}|${pid}|${seed}`) % others.length]) : "someone";
  const vars = { it: first(state.it), by: first(state.by), you: first(pid), rand, dur: span(ms), day: days + 1 };
  return { vars, ms, days, isIt: state.it === pid };
}
const fill = (text, vars) => String(text || "").replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
const defaultTitle = ({ vars, days, isIt }) => (isIt ? `You're IT · Day ${days + 1}` : `${vars.it} is IT`);

// Builds one player's notification for one day.
//   pid    the reader              state  from briefState()
//   names  { id: "Full Name" }     date   the reader's local date "YYYY-MM-DD"     now  current time (ms)
export function buildBrief({ pid, state, names, date, now }) {
  const v = briefVars({ pid, state, names, date, now });
  const { ms, days, isIt } = v;
  const fresh = ms < DAY, long = days >= 3;

  const src = isIt ? IT : WATCH;
  let pool = [...src.any, ...(fresh ? src.fresh : []), ...(long ? src.long : [])];
  if (!isIt && state.by === pid && days < 3) pool.push(...WATCH.yours);
  if (!state.by) pool = pool.filter((t) => !t.includes("{by}")); // nobody has tagged yet

  const i = deal(pid, date, pool.length);
  // `it`: the tagger's initials, drawn as the notification's picture on Android (see sw.js).
  return { title: defaultTitle(v), body: fill(pool[i], v.vars), it: initialsOf(names?.[state.it] || state.it) };
}

// ── Custom notifications (scheduled by an admin in the Command console) ──
// Stored at notices/<id>:
//   date   "YYYY-MM-DD", in each reader's own time zone
//   hour   0–23 to send at that hour, or absent to send in place of that day's daily brief
//   aud    { type: "all" } · { type: "role", role: "it" | "notit" | "by" } · { type: "players", players: { id: true } }
//   title  optional (placeholders allowed; default: the daily brief's title)   body  the message (placeholders allowed)
// Roles are worked out when the notification goes out, so "whoever is IT" means IT at that moment.
export const NOTICE_ROLES = { it: "Whoever is IT", notit: "Everyone except IT", by: "Whoever made the last tag" };
export const NOTICE_TAGS = {
  it: "who's IT", by: "who tagged them", you: "the reader", rand: "a random other player", dur: "how long IT has lasted", day: "day of the stint",
};
export function noticeIsFor(notice, pid, state) {
  const a = notice?.aud || {};
  if (a.type === "players") return !!a.players?.[pid];
  if (a.type === "role") return a.role === "it" ? state.it === pid : a.role === "notit" ? state.it !== pid : a.role === "by" ? !!state.by && state.by === pid : false;
  return true;
}
export function buildNotice({ notice, pid, state, names, date, now }) {
  const v = briefVars({ pid, state, names, date, now, seed: notice.id || "notice" });
  if (!state.by) v.vars.by = "nobody yet";
  return {
    title: notice.title ? fill(notice.title, v.vars) : defaultTitle(v),
    body: fill(notice.body, v.vars),
    it: initialsOf(names?.[state.it] || state.it),
  };
}

// For a quick look at every prompt: node tools/send-briefs.mjs --preview
export const POOLS = { IT, WATCH };
