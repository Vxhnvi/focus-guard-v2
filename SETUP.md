# Focus Guard — setup, step by step

About ten minutes end to end, and most of that is on your phone. Do the steps in
order; each one is checkable, so you find out immediately if something is wrong
rather than three steps later.

---

## Load unpacked is a one-time thing

Worth clearing up first, because it is the single most confusing part of running
an unpacked extension.

**You click Load unpacked once, ever.** The tile it creates stays in Chrome
across restarts, reboots and updates. Changing the files does not require loading
it again — Chrome is already pointed at the folder, it just needs telling to
re-read it, which is the **Reload extension** button in Settings or the ↻ arrow on
the tile.

The one thing that *does* break it is moving or deleting the folder. Chrome does
not copy an unpacked extension; it reads those files off the disk every time it
starts. If the folder disappears, the tile shows "could not be loaded" and you
have to load unpacked again from wherever the files ended up. That is why Step 0
matters so much, and it is the reason to do it once, properly, in a folder you
will never clean out.

---

## Already running an older version? Read this instead

You do not need to redo the phone setup — your topic and all your settings are
stored in Chrome, not in these files.

1. Copy the new files over your existing `focus-guard` folder, replacing
   everything. Nothing in the folder holds your settings, so nothing is lost.
2. Go to `chrome://extensions` and click the **reload** arrow on the Focus Guard
   tile. From this version on there is a **Reload extension** button in Settings,
   so this is the last time you need the extensions page for it.
3. If you are coming from 1.0, this asks for one new permission, **tabs**, which
   is what the distraction feature uses to see which site is in your active tab.
   Chrome may grey the extension out and ask you to confirm; click through to
   re-enable it. If you would rather not grant it, open Settings and set the
   distraction mode to **Ignore tabs completely** — nothing will ever query a
   tab, and the away alarm and breaks work exactly as before.

**Check:** the tile shows version 1.2.0 and no red **Errors** button. Then skip
to Step 7 below for the newer features, and Step 10 for the update workflow.

---

## Step 0 — Move this folder somewhere permanent

**Do this before anything else.**

Chrome does not copy an unpacked extension. It reads these files off the disk
every single time it starts. Right now the folder lives in a temporary working
folder that gets cleaned up eventually, and when that happens Chrome will show
"could not be loaded" and the extension will stop working.

So copy the whole `focus-guard` folder somewhere it will live forever. Something
like:

```
C:\Users\PRANAV SINGH\FocusGuard
```

Load it from *there* in the next step, not from the temporary folder.

**Check:** the new folder contains `manifest.json`, plus an `icons` folder.

---

## Step 1 — Load it into Chrome

1. Open a new tab and go to `chrome://extensions`
2. Turn on **Developer mode** — the toggle is in the top-right corner
3. Click **Load unpacked**
4. Select the folder from Step 0 — the one that *contains* `manifest.json`, not
   its parent
5. Click the puzzle-piece icon in the toolbar and **pin** Focus Guard so its
   icon is always visible

**Check:** a "Focus Guard" tile appears with no red **Errors** button on it.
Click the extension icon and the popup should open saying "Not studying".

Needs Chrome 116 or newer. Check at `chrome://version` if you are unsure.

---

## Step 2 — Create your topic

1. Click the Focus Guard icon
2. Click **Settings** at the bottom-right of the popup
3. Next to **ntfy topic**, click **Generate**
4. Click **Copy**

A topic is just a secret word that your phone listens on. Anyone who knows it
can send you notifications, which is why you let the generator pick a random
one instead of typing something like your name.

**Check:** the topic box shows something like `focusguard-a7f3k29p`.

---

## Step 3 — Set up your phone

1. Open the Play Store, install **ntfy** (the icon is a little megaphone)
2. Open it, tap the **+** button
3. Paste or type the topic name **exactly** as it appears in Settings, then
   subscribe. Leave the server as the default `ntfy.sh`.
4. Long-press the subscription you just made and open its settings
5. Pick a **loud alert sound**, and turn on the option to **override Do Not
   Disturb**

Step 5 is the one everyone skips, and skipping it is why the alert ends up
sitting silently in the notification shade instead of dragging you back to your
desk. It is the whole point of the tool. Do not skip it.

**Check:** the ntfy app lists your topic with no error banner.

---

## Step 4 — Prove the alert actually reaches you

Back in the extension's Settings page, click **Send test alert**.

**Check:** your phone makes a noise within a second or two, and a green
confirmation appears under the button.

If the green note appears but the phone stays silent, the problem is on the
phone side: either the topic name does not match character for character, or
Android has notifications muted for the ntfy app. If a red note appears
instead, the message never left the computer — check your internet connection
and that the server field reads `https://ntfy.sh`.

Do not move on until this step works. Everything else depends on it.

---

## Step 5 — Turn on the camera

Chrome will only ask for camera permission from a page you can actually see,
and the part of the extension that does the watching is invisible by design.
That is why there is a button for it.

1. Make sure **Use the camera to confirm I'm there** is ticked
2. Click **Grant camera access** and click **Allow** on Chrome's prompt
3. Click **Start camera test** — you should see yourself, plus live numbers

Now check three things:

- **Sit still and read something on screen.** The verdict should say you are
  present most of the time. If it keeps saying away while you are clearly
  sitting there, set Sensitivity to **Twitchy**.
- **Look at "image noise".** Under about 9 is healthy. Over about 14 means your
  room is too dim for the camera to be trustworthy — add a lamp, or accept that
  the keyboard signal is doing most of the work.
- **Step out of frame** (or cover the lens with your hand). The verdict should
  flip to away within about five seconds. If it stays stuck on present,
  something in view is moving — a curtain, a fan, a pet, a screen reflection.
  Set Sensitivity to **Strict**.

4. Click **Stop camera test** when you are done

That last click matters: the test holds the camera open, and leaving it running
wastes battery and blocks other apps.

---

## Step 6 — One-minute smoke test

Do not trial this with the two-minute default; you will spend the afternoon
staring at a wall. Shorten it, prove it works, then set it back.

1. In Settings, drag **Ring after I'm away for** down to **45 seconds**
2. Drag **Give up after** down to **2**, so a failed test cannot spam you
3. Click the extension icon and press **Start study session**
4. Walk out of the room. Out of camera view, hands off the keyboard and mouse.
5. Wait

**Check:** your phone rings roughly 45 to 60 seconds later.

Then come back, press **Stop**, and drag **Ring after I'm away for** back up to
**2m** and **Give up after** back to **5**.

If it did not ring, work backwards: was the badge showing `ON`? Did Settings
still have your topic? Did the test alert in Step 4 work? Was something in
camera view moving?

---

## Step 7 — Decide what happens on YouTube

Open Settings and scroll to **Distractions**. This is the part that watches which
site is in the tab you are looking at, and it has four settings for **When a
listed site is the tab I'm looking at**:

- **Ring my phone and show a desktop notification** — the default. After a short
  allowance for genuine lookups, both your phone and your laptop tell you what
  you are doing and how long you have been doing it.
- **Block the site** — the tab is redirected to a page that says why. There is an
  escape hatch on it for when you genuinely need the site, and it is counted.
- **Say nothing, just record it** — silent, but it all shows up in the stats.
  Start here if you find the alerts annoying; seeing the number at the end of the
  week does most of the work anyway.
- **Ignore tabs completely** — off.

Under it is the site list, one hostname per line, already filled in with the
usual suspects. Delete anything you actually need for studying, and add your own.
Subdomains are automatic, so `youtube.com` on its own also covers
`m.youtube.com`. **Restore starter list** puts the original list back.

**Check:** start a session, open one of the listed sites, and wait past the
**Allow a quick look for** window. In notify mode your phone should ring and the
popup should show a warning line naming the site. In block mode the tab should
flip to the "Not now." page almost immediately.

One thing that is deliberate rather than broken: a listed site sitting in a
background tab while you work in another app does *not* count. Chrome has to be
the window you are actually looking at.

---

## Step 8 — Take a break on purpose

The break button is the fix for the most annoying thing about a presence alarm,
which is that a legitimate break looks exactly like walking off.

1. Start a session
2. In the popup, press **10m**
3. The card turns amber and a countdown starts

Nothing will nag you while that countdown runs. **+5 min** buys more time and
**Back early** ends it immediately. The badge on the icon reads `BRK`.

The useful half is what happens at zero. If you are back at your desk, you get a
quiet notification on the laptop. If you are not back, your phone rings loudly
and then keeps ringing on your normal repeat interval until you sit down — which
is the whole point, so a ten minute break cannot quietly become forty.

**Check:** set a **1** minute break by pressing **5m** and then using
**Back early** after a few seconds — the popup should return to normal and the
session should carry on. Then, to see the alert, start a 5m break and walk away
for six minutes.

---

## Step 9 — Use it for real

Press **Start study session** when you sit down, **Stop** when you finish.

The badge on the icon shows `ON` while it is watching, `BRK` on a break, `??`
when you are on a listed site, and a red `!` when it thinks you have gone. The
popup keeps a running count of how many times you walked off, which is a
slightly brutal but useful number.

The **Stats** link at the bottom-left of the popup opens the history: focus time
today and this week, time lost to listed sites, walk-off count, a two-week chart
broken down into clean focus, distracted time and break time, and your worst
sites by time spent. It fills in over the first few days and is the part most
likely to actually change your behaviour.

Leave the thresholds alone for the first few sessions and see how it behaves.
Then tune, in this order:

1. **Getting nagged during legitimate short breaks?** Use the break buttons
   instead of just walking off. If it still happens, raise **Ring after I'm away
   for**.
2. **Never getting nagged even though you left?** Set Sensitivity to
   **Strict**, and look around for whatever is moving in frame.
3. **Distraction alerts firing on things you actually need?** Remove that site
   from the list rather than turning the whole feature off.
4. **Ignoring the alerts?** Set **Give up after** to zero. It will then ring
   every two minutes until you physically sit down. Effective, and slightly
   merciless.

---

## Step 10 — Changing it later, without the copying dance

Once the folder is in its permanent home, you are done moving files around. From
then on the loop is: edit the files in place, click **Reload extension** in
Settings, done. No copying, no `chrome://extensions`.

The folder is a git repository, which is what makes that safe. Every version is
recorded, so a change that breaks something is one command away from being
undone. Two things are already saved:

```
v1.1.0   the version you had running and confirmed working
main     current, 1.2.0, adds the Reload button
```

**To reload after a change.** Open Settings and click **Reload extension**. The
version number sits next to the button so you can confirm it actually took. If a
study session is running it will warn you first and want a second click, because
reloading restarts the timers — time already recorded is safe in your stats, but
the running session is not.

**To undo a change you have not committed:**

```
git restore .
```

That returns every file to the last saved version, including files that were
deleted. Then hit **Reload extension**.

**To go all the way back to the version you know worked:**

```
git checkout v1.1.0
```

Reload after that too. To come back to the latest, `git checkout main`.

**To save a change you want to keep:**

```
git add -A
git commit -m "what changed and why"
```

Worth doing before you start the next experiment rather than after, since it is
the commit that gives you something to roll back to.

**Before reloading, it is worth running the checks.** They need Node and take
about a second:

```
node tools/verify.mjs
node tests/test_detector.mjs
node tests/test_state.mjs
```

The first one catches the mistakes Chrome will only complain about after loading:
a syntax error, a renamed file still being imported, a button wired to an element
id that no longer exists, a `chrome.*` call whose permission is missing. The
other two exercise the presence detector and drive the real session logic through
ninety scripted assertions. All three exit non-zero if something is wrong, and a
green run means the folder is at least loadable.

**Check:** run `git log --oneline` in the folder. You should see two entries, the
newer one mentioning the Reload button.

---

## Things worth knowing before you rely on it

Chrome has to stay running, though it does not need to be the window you are
looking at. Closing Chrome ends the session.

The extension cannot see your phone. If you sit at your desk scrolling on your
phone, in view of the camera, it will happily count that as studying.

Block mode is a speed bump, not a wall. It only sees Chrome tabs, so another
browser, an app, or an incognito window is invisible to it, and the escape hatch
is right there on the page. It works by making the lazy path slightly harder than
the honest one, which is all a blocker you installed yourself can ever do.

Motion is a proxy for presence, not proof of it. A pet on the desk or a video
playing in view of the lens both read as you being there.

Nothing about your browsing leaves the computer. The tab permission is used to
turn the active tab's address into a hostname and compare it to your list;
hostnames from your own list are the only thing stored, and only as time totals
for the stats page. The one outbound request the extension ever makes is the
notification text going to your ntfy topic.
