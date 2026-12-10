# TAG//OPS — a tag tracker for the squad

A static web app (works on GitHub Pages) for an ongoing game of tag. Everyone uses the same link and signs in with their own password. The app shows:

- Who is **IT** right now, with a live count-up timer.
- The **3 most recent tags**.
- A **leaderboard** of total time spent IT across all stints.
- When you're IT, a red alert screen with a **Tag** button for each other player.

When someone taps **Tag**, the target gets a prompt to **Accept** or **Dispute**. If they dispute it, or don't answer within 1 hour, the tag goes to an **audit**: the other 5 players vote, and 3 matching votes decide it.

**Try it first, no setup needed:** open `index.html?demo` (see "Local preview" below). Demo data stays in your browser. Use the agent picker at the bottom to switch players. Open two tabs as different agents to watch a tag go through.

---

## Why Firebase?

GitHub Pages only hosts static files. It can't store the shared game state. The app uses Google **Firebase** (free Spark plan) for two things:

| Piece | Purpose |
|---|---|
| **Realtime Database** | Shared game state. Every open screen updates instantly. |
| **Authentication** (Email/Password) | One login per agent. Each device stays signed in after the first password entry. |

The Firebase config values in `js/config.js` are meant to be public. Security comes from `database.rules.json`.

## Setup (about 15 minutes)

### 1. Create the Firebase project
1. Go to <https://console.firebase.google.com> and click **Add project**. Google Analytics isn't needed.
2. **Build → Authentication → Get started → Sign-in method**: enable **Email/Password**. Leave "Email link" off.
3. **Build → Realtime Database → Create database**. Pick a location and start in **locked mode**.
4. In the database's **Rules** tab, paste the contents of `database.rules.json` and click **Publish**.

### 2. Connect the app
1. **Project settings (gear icon) → General → Your apps → Web (`</>`)**. Register an app; you can skip Hosting.
2. Copy the `firebaseConfig` values into `js/config.js`. Make sure `databaseURL` is included. If the console omits it, copy the URL from the Realtime Database page.

### 3. Publish on GitHub Pages
1. Create a GitHub repo, for example `tag-ops`, and push this folder to it.
2. **Repo → Settings → Pages**: set Source to *Deploy from a branch*, branch `main`, folder `/ (root)`.
3. After a minute the site is live at `https://<your-username>.github.io/tag-ops/`.
4. Optional: add `<your-username>.github.io` under Firebase **Authentication → Settings → Authorized domains**.

> A public repo means anyone can read the *code*, but that's fine: the game data is protected by the auth rules, not by hiding the code. A private repo needs a paid GitHub plan to use Pages.

### 4. Run the one-time setup
1. Open `https://<your-username>.github.io/tag-ops/setup.html`.
2. Type a password for each agent (6+ characters, all different), or click **Generate all** for readable ones like `kite-amber-74`. Tick **Admin** for anyone who should get the command console (Jonny is ticked by default). Pick who starts as IT, then click **Initialize operation**.
3. Copy or download the list. **Passwords are shown only once.** Nobody, including you, can look them up later.
4. Use **Copy message** to send each friend **only their own** login message privately. Each message has the site link and their password.

### 5. Lock it down (recommended)
- **Leave Email/Password sign-up turned on.** The admin password reset creates a new login from the browser, which needs it. That's safe: a stranger who makes an account still can't read or write anything, because the rules only allow rostered logins.
- You can delete `setup.html` and `js/setup.js` from the repo. Re-running setup can't overwrite the game, because the rules only allow writing the roster once (after that, only admins can change it).

## Admin console

Admins see a **Command console** panel at the bottom of the main screen. It's collapsed until clicked, and other players never see it. Inside, the tools are grouped into four collapsible sections: **Password reset**, **Tag log management** (pending tag, undo last tag, log a past tag, game start), **Player features**, and **Notifications** (who has Alerts on, custom notifications, instant delivery). Each section's header shows a quick status (e.g. "1 pending", "4/7 on · 2 upcoming").

| Tool | What it does |
|---|---|
| **Reset a password** | Pick a player, type or generate a new password. They're signed out on every device and must sign in with the new one. **Copy message** gives you a ready-to-send note. |
| **Pending tag** | **Force confirm** or **Void** a stuck pending tag or audit, skipping the normal accept/vote process. |
| **Player features** | On/off switches for the **Field map** and the **Tag web** (saved in `meta/settings` as `mapEnabled` / `webEnabled`). While a feature is off, players can't see it; admins still can, marked "Hidden from players". With the map off, check-ins are still recorded. **Check-ins** (expand it) shows how many are stored and has **Clear all check-ins**, which deletes everyone's stored location. |
| **Log a past tag** | Add a tag that happened but wasn't entered: pick who tagged whom and when. It's checked against the history (the tagger must have been IT then), so log older tags first. Shown as "Logged by admin". **Game start** lets you change who was IT first and when, e.g. to backfill tags from before the app existed. |
| **Who gets notifications** | Each player's daily brief status: on or off, how many devices, the hour they picked and their time zone, and the date of their last brief. Read from `pushInfo`, a summary the app and the hourly job keep current. It never includes push addresses or keys. |
| **Custom notifications** | Schedule a one-off notification for a specific day: to the whole squad, a role (whoever is IT, everyone except IT, or whoever made the last tag), or chosen players. Either it **replaces that day's daily brief** for them, or it goes out at **its own hour** as an extra. Placeholders work like the daily brief's (tap a chip to insert one): `{it}` `{by}` `{you}` `{rand}` `{dur}` `{day}`. A live preview shows how it will read. **Send immediately** skips the day and time; it asks you to confirm (showing who has Alerts on) before it sends. **Upcoming** lists what's scheduled (with **Delete**); past days drop off on their own. See [Custom notifications](#custom-notifications). |
| **Instant delivery** | Optional. Save a GitHub token on your device so **Send immediately** starts the sending job right away (about a minute). Without it, immediate ones go out at the next hourly run. See [Custom notifications](#custom-notifications). |
| **Undo last tag** | Removes the most recent confirmed tag. IT goes back to the previous person, and their timer continues from when they were originally tagged. Undone tags are kept in `game/undone` for the record. |

**How the reset works:** a web page can't change someone else's Firebase password (that needs a paid server plan). Instead, the app creates a fresh login for that player with the new password, points the roster at it, and removes the old login from the roster. The old account then has no access. It still shows in Firebase → Authentication → Users, and you can delete it there to tidy up, but you don't have to.

**Admins can't reset their own password from the console.** Use **Password** in the player menu (tap your name, top right), or have a second admin do it. If the only admin forgets their password, use the console steps below to add a different player as admin.

### Adding an admin after setup (or if you ran setup before admins existed)
1. Publish the latest `database.rules.json` in Firebase → Realtime Database → **Rules**.
2. Firebase → **Authentication → Users**: find the player's login (e.g. `jonny@agents.tagops.example.com`, or `jonny.r…@` after a reset) and copy its **User UID**.
3. Firebase → **Realtime Database → Data**: hover over `meta`, click **+**, and add a child named `admins`. Under `admins`, add a child whose **key** is that UID and whose **value** is `true`.
4. Reload the app. The Command console appears for that player.

## How sign-in works

- Everyone opens the same site link. On the first visit on a device, they pick their name and type their password.
- After that, the device stays signed in, even after closing the browser. **Sign out** in the player menu (tap your name, top right) ends the session on that device.
- Players can change their own password from the player menu (**Password**). They need their current password to do it.
- **Forgotten passwords:** an admin resets them from the Command console (see "Admin console"). Firebase's own "reset password" email can't be used, because the logins use placeholder email addresses.
- Because the link is shared, the passwords are the only lock. Use real passwords (the generated ones are fine), not names or birthdays. Firebase slows down repeated wrong guesses automatically.

## Security model and limits

- Only the 7 rostered logins can read or write game data. Everyone else is denied by the database rules.
- Tag history entries and the game start can't be **edited** by the rules. But any rostered player who uses developer tools could still delete entries or forge a "confirmed" tag. The app itself enforces the game rules, such as only IT can tag and voters can't be the tagger or target. This is a trust-among-friends design. Making those rules tamper-proof would need server code (Firebase Cloud Functions, which requires the paid Blaze plan).
- **Notifications:** players get tag prompts and audit requests in the app whenever it's open, plus a notification if they allowed notifications and the app is open in the background. The **daily brief** (below) is the only notification that reaches a closed app.
- Times use the Firebase server clock, so a device with the wrong time won't skew the timers.
- **Privacy page:** [privacy.html](privacy.html) explains to players what's stored, who can see it, the outside services involved, and the limits. It's linked from the footer, the player menu, the sign-in screen and the Location panel. Update it (and its date) if the app starts collecting anything new.

## Install it like an app (PWA)

TAG//OPS can be added to a home screen. It then opens full-screen with its own icon, with no browser bars.

- **iPhone / iPad (Safari):** open the site, tap **Share → Add to Home Screen → Add**. This only works from Safari, not from Chrome on iOS.
- **Android (Chrome):** open the site, then tap **⋮ → Add to Home screen → Install** (or accept the "Install app" banner if one appears).
- **Desktop (Chrome / Edge):** click the install icon at the right end of the address bar.

Notes:
- **On iPhone/iPad, the installed app is signed out the first time.** iOS keeps home-screen apps separate from Safari, so you sign in once more inside the installed app.
- **Updates still arrive automatically.** The service worker (`sw.js`) always fetches the latest files when online, and only uses saved copies when offline. Offline, the app opens but can't show live game data.
- **Version numbers** look like **v26.12.01**: year, month, then a release counter that restarts at 01 each month (the next December 2026 release is 26.12.02; the first in January 2027 is 27.01.01). The footer and the player menu show it. On each release, change `APP_VERSION` in `js/app.js` and both `?v=` in `index.html` to the new number, so phones fetch the new files. (`privacy.html` has no version tag on purpose: upload it only when its text changes.)
- The icons are generated by `node tools/make-icons.mjs` (writes `icons/`). Edit the colors or shapes in that script and re-run it to change them.

## Location check-ins (opt-in)

The **Field map** on the main screen shows each sharing player's latest check-in, sent about every 12 hours. Markers are teal, or red for the current tagger. The ring around each marker and the "last updated" time are teal when on schedule, amber when overdue (12–24h), and grey when stale (over 24h). Players turn it on themselves (tap your name, top right → **Location**). After that they can tap **Check in** on the Field map anytime to post their current location, and optionally set up an Apple Shortcut or Android automation to check in automatically. Only the latest point is kept. Full setup and privacy notes: [LOCATION-SHARING.md](LOCATION-SHARING.md).

## Daily brief notifications (opt-in)

Each player can sign up, per device, for one notification a day at an hour they choose (tap your name, top right → **Alerts**). The first time someone opens the app on a device that isn't signed up, the Alerts panel opens by itself once (with a **Not now** button). It waits if a tag or audit prompt is on screen, and skips devices where notifications are blocked or unsupported. It says who's IT and how long it's been, with a rotating prompt: a "go tag someone" nudge for the tagger, a "stay on the lookout" warning for everyone else. On Android (and desktop Chrome) the notification's picture is the tagger's initials on a red-outlined tile, drawn on the phone by `sw.js`; iPhones always show the app icon. The prompts live in `js/briefs.js`. Each player works through the whole list in their own random order before any prompt repeats. To preview a week of them: `node tools/send-briefs.mjs --preview`.

**How it's sent:** GitHub Pages can't run code on a schedule, so a free **GitHub Action** (`.github/workflows/daily-brief.yml`) runs every hour, reads the game with a Firebase service account, and sends a standard Web Push to each device whose chosen hour has come. Nothing to pay for and no server to run.

**Limits:**
- **iPhone/iPad:** works only in the installed app (Safari → Share → Add to Home Screen), iOS 16.4 or later. Turn it on from inside the installed app.
- The job runs at :50 each hour and sends the briefs due at the *next* hour, so they usually land a few minutes before or right at the chosen time (GitHub starts scheduled jobs a little late). A skipped run is made up by the next one, up to 6 hours late.
- **GitHub pauses scheduled workflows in a public repo after 60 days without a commit.** It emails you first. Click **Enable workflow** on the Actions tab, or upload any change, to keep it running.

### Custom notifications
Admins schedule these in the Command console. They're stored at `notices/<id>` (admins only can read or write them; see `database.rules.json`) and sent by the same hourly job as the brief:
- **Day** is each player's own calendar day (their phone's time zone), like the brief.
- **With daily brief:** that day, players it's for get this *instead of* their brief, at their usual hour. If someone's brief already went out before it was scheduled, they get it at the next hourly run instead.
- **A set hour:** sent as an extra notification on the first run at or after that hour, in each player's time zone (same timing and 6-hour catch-up as the brief). Each device gets it once.
- **Roles** are decided when it's sent, so "Whoever is IT" follows the game even if IT changes after you schedule it.
- Placeholders are filled in per player when it's sent; `{rand}` picks a random other player (not IT). The title is optional; without one it uses the brief's title ("Jonny is IT" / "You're IT · Day 3").
- Only players who turned on **Alerts** receive them. A forced test run (**Run workflow → force**) sends today's brief, or the brief-replacing custom notification if there is one; timed ones wait for their hour.
- **Send immediately** saves it for today with no hour; the job sends it on its next run to everyone it's for, whatever their time (once per device, and only within 12 hours of saving).
- Two days after their date, they're deleted (by the job and by the app), so nothing piles up.

**Instant delivery (optional).** The app can't send pushes itself (that needs the private key, which lives only in GitHub secrets), so "Send immediately" starts the workflow through GitHub's API, the same request cron-job.org makes. In the console → Notifications → **Instant delivery**, paste a fine-grained token limited to this repo with only **Actions: Read and write** (the cron-job.org token works), and check the repository (`owner/repo`) and workflow file name. The token is saved only in that browser's local storage and is sent only to GitHub. It can start, cancel or delete runs of this repo's workflows, nothing else. Remove it from the same panel if you used a shared device.

**To turn it on:** publish the latest `database.rules.json` in Firebase → Realtime Database → **Rules** (it adds `notices` and `pushInfo`), and upload `js/briefs.js`, `tools/send-briefs.mjs` and the app files. Nothing else changes in the GitHub setup.

### One-time setup (about 15 minutes)
1. **Make the signing keys.** In a terminal in this folder, run `node tools/make-vapid-keys.mjs`. It prints a PUBLIC and a PRIVATE key.
   - Paste the PUBLIC key into `js/config.js` as `VAPID_PUBLIC_KEY`.
   - Keep the PRIVATE key for step 3. Don't save it in any file you upload.
2. **Get a Firebase service account.** Firebase console → gear → **Project settings → Service accounts → Generate new private key**. A JSON file downloads. ⚠️ It gives full admin access to your Firebase project: never upload it to the repo. Delete it from your computer after step 3.
3. **Add two GitHub secrets.** Repo → **Settings → Secrets and variables → Actions → New repository secret**:
   - `FIREBASE_SERVICE_ACCOUNT`: open the JSON file in a text editor and paste its **entire** contents.
   - `VAPID_PRIVATE_KEY`: the private key from step 1.
4. **Add the workflow file.** Drag-and-drop upload can skip folders starting with a dot, so create it by hand: repo → **Add file → Create new file**, name it `.github/workflows/daily-brief.yml` (typing the slashes makes the folders), paste the contents of that file from this folder, and **Commit changes**.
5. **Upload** `package.json`, `js/config.js` (with the public key), and the other updated files. **Publish** the latest `database.rules.json` in Firebase.
6. **Test it.** Turn on the daily brief in the app (iPhone: from the installed app). Then repo → **Actions → Daily brief → Run workflow**, tick **force**, type your player id (e.g. `jonny`), and run it. A notification should arrive within a minute. The run's log shows only counts ("1 sent…"), never names, because Actions logs in a public repo are public.
7. **Set up the hourly trigger** (next section). GitHub's own schedule (`cron:` in the workflow) is best-effort: it can start very late or not at all, so don't rely on it alone.

### Reliable hourly trigger (cron-job.org)
A free timer service starts the workflow every hour, exactly the way the **Run workflow** button does. The workflow's own `cron:` stays as a backup; a device never gets two briefs in one day, whichever run reaches it first.

1. **Make a GitHub token that can only start workflows in this repo.** GitHub → your avatar → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
   - Name: `tagops-brief-trigger`. Expiration: the longest offered (set a calendar reminder to renew it).
   - Repository access: **Only select repositories** → this repo.
   - Permissions → Repository permissions → **Actions: Read and write**. Leave everything else as No access.
   - Generate, and copy the token (starts with `github_pat_`). It's shown once.
2. **Create the timer.** Sign up at <https://cron-job.org> (free), then **Create cronjob**:
   - URL: `https://api.github.com/repos/<your-username>/<repo>/actions/workflows/daily-brief.yml/dispatches`
   - Schedule: every hour at minute **57** (Custom: minutes `57`, every hour, every day).
   - **Advanced** tab:
     - Request method: **POST**
     - Headers: `Authorization` = `Bearer <your token>` · `Accept` = `application/vnd.github+json` · `X-GitHub-Api-Version` = `2022-11-28`
     - Request body: `{"ref":"main"}`
   - Save, then use **Test run**. It should answer **HTTP 204**, and a new run labeled **workflow_dispatch** appears on the Actions tab.
3. Leave **force** unset (the default). Each run sends only to devices whose chosen hour is next, so briefs arrive a couple of minutes before the hour.

If the token leaks, delete it in GitHub (step 1's page) and make a new one: it can only manage this repo's workflow runs (start, cancel, re-run, delete runs, turn workflows on or off). It can't change code, read your secrets, or touch Firebase.

## Game rules in the app

| Situation | What happens |
|---|---|
| IT taps **Tag** on someone | A pending tag is created. Only one can be pending at a time. |
| Target taps **Accept** | Confirmed. IT passes to the target, backdated to the moment of the tag. |
| Target taps **Dispute**, or 1 hour passes with no answer | Audit. The 5 other players vote Yes or No. |
| 3 Yes votes | Confirmed ("Audit verified"). |
| 3 No votes | Voided and recorded in `game/voided`. The tagger stays IT. |
| During an audit | The target can concede. The tagger can withdraw. |

Change the 1-hour window (set in minutes) with `RESPONSE_TIMEOUT_MIN` in `js/config.js`.

**Tag history:** the Tags card has two tabs. **Recent** lists the last 3 confirmed tags. **Timeline** shows the whole game on one line: the latest tag is centered with a pulsing dot, older tags run to the left (drag, swipe or use the arrow keys), and each stretch of line is labeled with who was IT and for how long. Spacing grows with time, compressed so long stints don't leave screens of empty line. The left end has a **Tracking began** marker (`game/start`), with a dashed line beyond it because the game was already underway when tracking started. Tap any point for details.

**Tag web:** every player gets a slice of a ring: an inner arc the threads fan out from, and a thin outer arc that breaks around their initials. Tap anywhere in a player's slice (on or around the initials, or between the two arcs) to focus on them. Each confirmed tag is one thread, all the same width, running from the tagger's slice to the tagged player's slice and fading from the tagger's dark red to the tagged player's teal, so frequent rivals show up as wide bundles. Bundles are ordered around each slice so they fan out without crossing. When focused, their threads glow, the rest gray out, the exact counts appear, and a toggle switches between "Who tagged {name}" and "Who {name} tagged" (tap the active option again to see both). **Reset** or Escape returns to the full web. Only tags confirmed since tracking began are counted.

## Local preview

ES modules don't load from `file://`, so serve the folder with any static server, for example:

```bash
npx serve .
```

Then open `http://localhost:3000/?demo`.

## Reset / start over
1. Firebase → Authentication → Users: delete all 7 users.
2. Firebase → Realtime Database → Data: delete the root data.
3. Run `setup.html` again and send out the new passwords.

## Files

```
index.html             player app
privacy.html           privacy & data page for players
setup.html             one-time admin setup
css/styles.css         theme
js/config.js           Firebase config, roster, timeout   ← edit this
js/app.js              UI and game logic
js/backend-firebase.js Firebase auth and database adapter
js/backend-demo.js     offline demo adapter (?demo)
js/setup.js            setup logic
database.rules.json    paste into Firebase → Realtime Database → Rules
LOCATION-SHARING.md    iPhone/iPad Shortcut + Android check-in guide
js/briefs.js           daily brief prompts (shared by the app and the sender)
tools/send-briefs.mjs  sends the daily brief (run by GitHub Actions)
tools/make-vapid-keys.mjs  one-time notification key generator
.github/workflows/daily-brief.yml  hourly schedule for the daily brief
package.json           packages for the daily-brief Action only
manifest.webmanifest   app name, colors, icons for home-screen install
sw.js                  service worker (network-first; offline fallback)
icons/                 app icons + notification status-bar badge (generated by tools/make-icons.mjs)
```
