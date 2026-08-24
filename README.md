# Focus Guard

A Chrome extension that rings your phone when you wander off mid-study.

You press start, and it quietly watches whether you are actually at your desk. If you disappear for longer than your threshold, your phone gets a loud, urgent notification telling you to come back. It keeps nagging at an interval you choose until you sit down again.

Three things it watches, all optional except the first:

- **Absence.** You left the desk and did not come back.
- **Breaks.** You chose to leave, for a set number of minutes. Nothing nags you while the break runs, and your phone rings the moment it expires.
- **Distraction.** You are still at the desk, but the tab in front of you is YouTube. It can log that quietly, tell you off, or block the site outright.

Everything it records goes into a daily history, viewable on a **Stats** page with a two-week chart.

## How it decides you are gone

Two independent signals, combined generously:

**Keyboard and mouse idleness** comes from Chrome's `idle` API, which reports activity at the operating-system level rather than per tab. Typing in Word, editing a PDF, or scrolling in a completely different app all count. Chrome also reports when the screen is locked, which is treated as unambiguously away.

**The camera** runs locally and looks for movement in frame. A person at a desk always produces small motion, such as breathing, blinking, head drift, and hand shifts, while an empty chair produces only sensor noise.

You are counted as present if *either* signal fires. That combination is what makes it usable: reading a long page without touching the keyboard does not trigger a false alarm, and neither does typing with your face turned away from the lens.

The camera path deliberately ships no machine-learning model. Manifest V3 forbids loading remote scripts, so bundling a face detector would mean shipping several megabytes of weights. Instead the detector shrinks each frame to 96x72 greyscale, applies a box blur to suppress sensor noise, subtracts the frame's mean brightness so that auto-exposure changes and mains flicker do not read as a person, and then counts how many pixels changed. Several positive samples inside a four second window are required before it declares you present, so a single noisy frame cannot vouch for you. If your Chrome happens to expose the native `FaceDetector` API, a real face is used as a stronger confirmation on top of that.

## Breaks

The problem with a presence alarm is that legitimate breaks look exactly like walking off. So breaks are a first-class thing: in the popup, press **5m**, **10m**, **15m** or **20m** and the session enters a sanctioned absence. Alerts stop, the badge turns to `BRK`, and a countdown replaces the buttons. **+5 min** extends it and **Back early** ends it immediately.

The point is the other half. When the break runs out, your phone rings. If you are already back at the desk it is a quiet desktop notification instead, since ringing a phone you are sitting next to is pointless. If you are not back, it uses the loud urgent alert and then keeps nagging on your normal repeat interval until you actually return, so a ten minute break cannot silently become forty.

Break time is measured from timestamps rather than counted per tick, so it stays exact even if Chrome suspends the extension for the whole break. It is recorded separately from focus time, and never credited as studying.

## Distracting sites

Sitting at the desk is not the same as working. Focus Guard can also watch which site is in the tab you are actually looking at, and compare it against a list you control. It starts with an opinionated list of the usual suspects, editable in settings, one hostname per line. Subdomains are covered automatically, so a single `youtube.com` entry also catches `m.youtube.com`.

There are four modes, chosen in settings:

**Ring my phone and show a desktop notification.** The default. After a short allowance for genuine lookups, both your phone and your laptop tell you what you are doing and for how long. Rate-limited so it nags rather than spams.

**Block the site.** The tab is redirected to a local page that says what happened and shows your focus time so far. That page has an escape hatch, **I need this for studying**, which grants a few minutes and is counted, because a blocker with no way out gets uninstalled the first time it eats a lecture link. Blocking notifies you as well.

**Say nothing, just record it.** Silent. Everything still shows up in the stats, which is a surprisingly effective intervention on its own.

**Ignore tabs completely.** No tab reading at all.

Two deliberate exclusions. A listed site sitting in a background tab while you type in Word is not a distraction, so Chrome itself has to be the focused application before anything counts. And a break is allowed to be spent on YouTube, so all of this is suppressed while a break is running.

## Stats

The **Stats** link in the popup opens a page showing focus time today and over the last seven days, time lost to listed sites, walk-off count, a fourteen-day stacked bar chart of clean focus, distracted time and break time, your worst sites by time spent, and a day-by-day table. There is also a button to delete the whole history.

The chart is hand-drawn SVG for the same reason the detector has no model: MV3 forbids remote scripts, and vendoring a charting library for fourteen rectangles is not a trade worth making.

Data is written as deltas against a watermark rather than as session totals, which means a session that runs past midnight puts each slice of time into the day it actually happened on. History is kept for 120 days and lives only in this extension's local storage.

## Install

`SETUP.md` walks through the whole thing as an ordered checklist with a way to
verify each step, including moving this folder somewhere permanent first. Follow
that on a first install; the sections below are the reference version.

1. Put the folder somewhere permanent first. Chrome does not copy an unpacked extension, it reads these files off the disk on every start, so a temporary folder means a broken extension later.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** with the toggle in the top right.
4. Click **Load unpacked** and select the `focus-guard` folder.
5. Pin the extension so the icon is visible, then click it.

Requires Chrome 116 or newer, because of the offscreen-document API used to reach the camera from the background.

Step 4 happens once. The tile persists across Chrome restarts, and changing the files afterwards needs only a reload, not another load-unpacked.

## Changing it later

The folder is a git repository, and Settings has a **Reload extension** button. Together those make the edit loop: change the files in place, click Reload, done — no copying and no trip to `chrome://extensions`.

The button calls `chrome.runtime.reload()`, which is precisely what the ↻ arrow on the tile does. It asks for a second click if a study session is running, because reloading tears down the service worker and `chrome.storage.session` goes with it; time already recorded is safe in the stats, the running session is not. It also stops the camera test first rather than leaving the device held open across a restart. The version number displayed beside it is there so a reload can be confirmed at a glance.

Git is the safety net rather than the delivery mechanism. `git restore .` undoes uncommitted edits, including deleted files; `git checkout v1.1.0` goes back to the last version confirmed working on real hardware; `git add -A && git commit -m "..."` saves a change worth keeping. Run the three checks below before reloading and most breakage never reaches Chrome at all.

## Set up your phone (Android)

The phone alert goes through [ntfy](https://ntfy.sh), which is free and needs no account.

1. Install **ntfy** from the Play Store or F-Droid.
2. In the extension, open **Settings** and click **Generate** to create a topic name. A topic is just a secret word; anyone who knows it can send you notifications, so let the generator pick one rather than using something guessable like your name.
3. In the ntfy app, tap **+** and subscribe to exactly that topic name.
4. Long-press the subscription, open its settings, choose a loud **alert sound**, and allow it to **override Do Not Disturb**. This step is what makes it actually wake you rather than sitting silently in the shade.
5. Back in the extension settings, click **Send test alert**. It should land on your phone within a second or two.

Absence and break-overrun alerts are sent with ntfy's `urgent` priority, so Android treats them as a high-priority interruption. Distraction alerts use `high` instead, which is a rung quieter — you are still at the desk, after all. The ntfy app can give the two different sounds if you want.

## Grant camera access

Chrome only shows a camera prompt from a visible page, and the background watcher is invisible by design. So the settings page has a **Grant camera access** button; click it once and approve. After that the watcher can use the camera silently for every future session.

Next to it is **Start camera test**, which shows a live preview along with the exact percentage of pixels changing and whether that currently reads as present or away. Use it to sanity-check your lighting and to pick a sensitivity, then stop the test before starting a real session.

## Tuning

**Ring after I'm away** defaults to two minutes. Short enough that it stings, long enough to survive a bathroom break. If you are getting nagged during legitimate short breaks, raise it before you touch anything else.

**Sensitivity** only matters when the camera is on. If it never nags you even though you left the room, go stricter, since something in frame is probably moving, perhaps a curtain, a pet, a screen reflection, or a fan. If it nags while you sit still and read, go twitchier.

**Give up after** caps how many times it will ring for a single absence. Slide it to zero if you want it to keep ringing until you physically return, which is effective and slightly merciless.

**Grace period** is a quiet window right after you press start, so you can fetch coffee and settle in before the watching begins.

**Allow a quick look for** is the distraction equivalent: how long a listed site can be on screen before it is worth complaining about. Twenty seconds covers checking one thing; it does not cover an episode. Blocking ignores this setting, because a blocked site is either allowed or it isn't.

**Then nag at most every** rate-limits the distraction alerts, separately from the away alerts. Distraction alerts go out at ntfy's `high` priority while absence alerts use `urgent`, so if you want them to sound different on your phone, subscribe with per-priority sounds in the ntfy app.

**Default break length** is only the fallback used when a break starts without an explicit choice. The popup always offers 5, 10, 15 and 20 minutes regardless.

## Privacy

Camera frames are analysed in memory and discarded immediately. Nothing is recorded, encoded, uploaded, or written to disk. The only outbound network request the extension makes is the notification text posted to your ntfy topic, and it only holds permission for `https://ntfy.sh` unless you point it at your own server and approve that.

The distraction feature needs the `tabs` permission, which is worth being clear about because Chrome's install prompt words it alarmingly. What it grants is the ability to read the address of your tabs. Focus Guard uses it in exactly one way: while a session is running, it asks for the URL of the active tab, reduces it to a hostname, and checks that hostname against your list. Nothing is sent anywhere, no page content is read, and no injected scripts are involved. Only hostnames that appear on your own list are written down, and only as a per-hostname time total for the stats page. If you would rather not grant it at all, set the distraction mode to **Ignore tabs completely** and no tab is ever queried; the away alarm and breaks work exactly the same.

Study history, including those hostname totals, lives in `chrome.storage.local`, which never leaves the machine. Your settings live in `chrome.storage.sync`, so they follow your Chrome profile if you have sync on. The Stats page has a button to delete the history outright.

Worth knowing: ntfy.sh is a public relay, and topics are unlisted rather than private. Notification text is visible to anyone who knows the topic name. Focus Guard's absence and break alerts contain nothing sensitive, but distraction alerts do name the site you are on, which is one more reason the topic name should stay secret. If you would rather not rely on a third party at all, ntfy is open source and self-hostable; put your server URL in settings and the extension will ask for permission to reach it.

## Known limits

Motion detection is a proxy for presence, not proof. A pet on the desk, a curtain in a draft, or a video playing in view of the camera can all read as you being there. Anything genuinely important should not depend on this.

The extension cannot see your phone. If you walk away from the keyboard to scroll social media while still visible on camera, it will happily count you as present and studying.

Block mode is a speed bump, not a wall. It only sees Chrome tabs, so another browser, an app, or an incognito window is invisible to it, and the escape hatch is right there on the page. It works by making the lazy path slightly harder than the honest one, which is all a self-imposed blocker can ever do.

Chrome must be running, though it does not need to be the focused window. Closing Chrome entirely ends the session.

## Checking it still works

Three checks, all running under plain Node with no dependencies. Useful if you start changing thresholds or logic.

```
node tools/verify.mjs        # static integrity of the extension folder
node tests/test_detector.mjs # feeds synthetic frames to the real detector
node tests/test_state.mjs    # drives the real service worker on a virtual clock
```

`tools/verify.mjs` catches the class of mistake unit tests cannot see, because it only surfaces once Chrome loads the folder: a syntax error, an import or stylesheet pointing at a renamed file, a `getElementById` for an element that no longer exists on the page, a duplicate element id, inline script that the MV3 content security policy will refuse, a `chrome.*` call whose permission is not declared in the manifest, a config key read but never defined, or a mis-sized icon.

`test_detector.mjs` builds synthetic empty-room and occupied-room frames, including auto-exposure drift and heavy low-light sensor noise, and asserts the detector reaches the right verdict.

`test_state.mjs` mocks the `chrome.*` APIs and `Date.now`, then drives the real service worker through ninety scripted assertions: the grace period, repeat spacing, the repeat cap, locked screens, camera failure, returning to the desk, concurrent event sources, a hung ntfy server, breaks silencing alerts and then ringing when they expire, break time never being credited as focus time, all four distraction modes, subdomain matching, the temporary site reprieve, internal pages never being blocked, background tabs not counting, and a session crossing midnight landing in the right two day buckets.

All three exit non-zero on failure.

## Files

| File | Role |
| --- | --- |
| `SETUP.md` | First-time setup checklist, in order, with a check after each step |
| `.gitignore` / `.gitattributes` | Keeps OS clutter out of the repo, and the icons treated as binary |
| `manifest.json` | MV3 manifest, permissions, entry points |
| `background.js` | Service worker: session state machine, breaks, distraction, ntfy delivery |
| `offscreen.html` / `offscreen.js` | Hidden document that holds the webcam stream and reports presence |
| `detector.js` | Dependency-free motion and face presence detector |
| `popup.html` / `popup.js` | Start and stop, live status, break controls |
| `options.html` / `options.js` | Settings, ntfy setup, site list, camera test |
| `stats.html` / `stats.js` | Daily history, chart, worst sites |
| `blocked.html` / `blocked.js` | The page a blocked tab lands on, with the escape hatch |
| `history.js` | Daily history storage, delta writes, retention |
| `config.js` | Shared defaults, site matching, helpers |
| `ui.css` | Shared styling |
| `tests/` | Node test suites for the detector and the state machine |
| `tools/verify.mjs` | Static integrity check of the whole folder |
| `tools/make_icons.py` | Regenerates the icon set with Pillow |
