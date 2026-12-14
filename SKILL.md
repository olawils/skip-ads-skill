---
name: skip-ads
description: Get past ads while driving a web browser (Claude in Chrome, Playwright, Puppeteer, raw CDP) by pressing the site's own controls - "Skip ad" on YouTube, Google IMA, JW Player, video.js/Brightcove, Kaltura, Dailymotion and other players once it is clickable, muting (or opt-in 2x) unskippable ads (Twitch ad breaks, Spotify Web audio ads), rejecting cookie banners (OneTrust, Didomi, Usercentrics, Quantcast, Sourcepoint, Cookiebot, Osano, TrustArc and others), closing Google vignettes, sticky/anchor ads, newsletter, app-install and push-notification prompts and "continue to site" interstitials. Use this whenever an agent is browsing or automating pages and an ad, consent banner, pop-up or video pre-roll gets in the way, when a task involves watching or scraping YouTube or news sites, or when the user says things like "skip the ads", "get rid of this pop-up", "close the cookie banner", "the ad is blocking the page". It never clicks ads, never bypasses paywalls, login walls or anti-adblock walls, and never fakes ad views.
---

# skip-ads

Helps a browser-driving agent get past ads the way a patient person would: wait for the
"Skip ad" button and press it, mute a pre-roll, decline a cookie banner, close a newsletter
pop-up. Everything goes through the page's own buttons. Nothing is hidden, removed or blocked.

Files (paths relative to this skill folder):
- `scripts/skip-ads.js` - injectable snippet. Exposes `window.__skipAds.start() / stop() / status() / scan() / tick()`.
- `scripts/playwright-helper.mjs` - opens a URL in a throwaway Chrome profile (or a new tab over CDP) with the snippet in every frame, does the real clicks it asks for, and prints what happened.
- `tests/` - offline fixtures (`npm test`), a live IMA SDK harness and the extension test.
- `extension/` - the same script as a Manifest V3 Chrome extension for people's own browsing, with
  EasyList/EasyPrivacy request blocking. Agents don't need it; mention it if a user wants this in their own Chrome
  (README has the 4-step Load unpacked install).

## Ground rules (why they exist)

- **Only press the site's own dismiss controls.** Removing DOM nodes or blocking requests breaks
  pages and is what anti-adblock scripts look for. Pressing "Skip" or "Close" is what any viewer does.
- **Never click the ad.** The snippet refuses links to ad networks, off-site links and
  call-to-action text ("Learn more", "Install", "Shop now"). Don't override that by hand either:
  an ad click costs advertisers money and can open unwanted pages.
- **Leave paywalls, login/registration walls, "disable your ad blocker" walls, consent-or-pay walls and
  captchas / bot checks alone.** They are reported as `protected` or `consent-or-pay`. Tell the user;
  don't hunt for a way around them.
- **Real clicks go into the page, never through the system.** When a site ignores scripted clicks
  (YouTube, some JW setups), press the target with CDP `Input.dispatchMouseEvent` (Playwright's
  `page.mouse` uses it too) or Claude in Chrome's click. Never move the user's cursor, use their
  keyboard or clipboard, or bring a window to the front; run headless unless someone must watch.
- **No faked impressions.** Never seek a video ad to its end, fire synthetic "ended" events or
  speed beyond 2x. Muting is fine; 2x speed is opt-in (`speedVideoAds: true`) and only for
  players that accept it.
- **Cookie banners default to "reject"** (least data shared). Use `cookieChoice: 'accept'` only if
  the user asked for it, `'close'` to just close, `'none'` to leave banners alone.
- **Don't fight the user's own dialogs.** Overlays that appear within 2.5 s of a real click or key
  press are treated as opened on purpose and left alone. If the task needs a newsletter form or a
  login dialog, call `__skipAds.stop()` first.

## When to run it

Start it as soon as you land on a page where ads or overlays are likely (YouTube, news, recipe and
download sites) and the task needs the page content or the video. Skip it on banking, checkout,
admin or form-heavy pages where a stray click would matter more than an overlay.

Full-page navigations wipe the snippet. Single-page apps (YouTube) keep it. Re-inject after a
navigation, or use an init script (Playwright `addInitScript`, CDP
`Page.addScriptToEvaluateOnNewDocument`) so it is always there.

## How to use it per tool

### Playwright (preferred: own profile, user's Chrome untouched)

```bash
cd <skill-folder> && npm i playwright-core     # once; uses the installed Google Chrome
node scripts/playwright-helper.mjs "https://www.youtube.com/watch?v=..." --seconds 60
```
Headless by default (nothing appears on screen). Flags: `--headed`, `--follow` (after the first
period, open one same-site link with a real click, which is when AdSense vignettes show), `--dry-run`, `--cookie reject|accept|close|none`, `--speed`,
`--cdp http://127.0.0.1:9222` (attach to a Chrome started with `--remote-debugging-port`; opens
one new tab, closes only that tab), `--no-trusted`, `--screenshot out.png`.

In your own Playwright code:
```js
await page.addInitScript(() => { window.__skipAdsConfig = { autoStart: true }; });
await page.addInitScript({ path: '<skill-folder>/scripts/skip-ads.js' });
// every second or so (iframes: add the frame's frameElement().boundingBox() offset):
const cdp = await page.context().newCDPSession(page);
for (const t of (await page.evaluate(() => __skipAds.status())).needsClick)
  for (const type of ['mousePressed', 'mouseReleased'])
    await cdp.send('Input.dispatchMouseEvent', { type, x: t.x, y: t.y, button: 'left', clickCount: 1 });
```

### Claude in Chrome

1. Work in a new tab (`tabs_create`), never in the user's existing tabs.
2. Read `scripts/skip-ads.js` and run its full text with the JavaScript tool, then
   `window.__skipAds.start()` (pass options such as `{cookieChoice: 'reject'}` if needed).
3. Check `JSON.stringify(window.__skipAds.status())` every 2-5 s while a video ad might play, or once
   after load for a normal page (see "How often to check").
4. For each entry in `status().needsClick`, press it for real: use `find` ("Skip ad button") and click
   the returned ref, or click the screenshot point `x * (screenshotWidth / innerWidth)`, same for y.

### Puppeteer / raw CDP

Puppeteer: `await page.evaluateOnNewDocument(src)` with the file contents, then the same
`status()` / `page.mouse.click` loop. Raw CDP: `Page.addScriptToEvaluateOnNewDocument {source}` and
`Input.dispatchMouseEvent` (mousePressed + mouseReleased) for `needsClick` targets.

### osascript (user's own Chrome, last resort)

`osascript -e 'tell application "Google Chrome" to execute active tab of front window javascript "..."'`
only works when View > Developer > Allow JavaScript from Apple Events is on. If you get
"Executing JavaScript through AppleScript is turned off", report that to the user. Don't change
the setting yourself, and don't use another trick to get around it.

## Detecting ad states

`status()` returns:
- `video.adPlaying` / `video.players[]` - players in an ad state and why: YouTube `.ad-showing`, video.js /
  Brightcove / Vimeo OTT `.vjs-ad-playing`, JW `.jw-flag-ads`, IMA (`.ima-ad-container`, `.videoAdUi`, or an
  imasdk iframe beside a playing video), Kaltura `.playkit-ad-break`, Twitch `video-ad-label`, Spotify ad
  subtitle, or the generic detector: a small "Ad · 0:12" / "Ad 1 of 3" / "Anzeige" / "Publicité" /
  "Anuncio" / "Anúncio" / "Skip in 5" label lying on top of a visible video (Dailymotion, Facebook, X).
  `video.mediaNotFound` lists ad states where no media element could be found to mute.
- `video.skipButtons[]` - each with `clickable`. A countdown ("Skip in 5") is not clickable; the snippet waits.
- `overlays[]` - each with `kind` (`cookie`, `consent-or-pay`, `newsletter`, `ad-modal`, `sticky-ad`,
  `notification-prompt`, `app-install`, `interstitial`, `vignette`, `ad-frame`, `modal`, `protected`) and
  the `action` it took or why it didn't.
- `needsClick[]` - targets whose site ignored a synthetic click (YouTube does this). Click them for real at
  `x, y` (viewport CSS pixels of that frame; add the iframe's offset for ads inside frames).

Ads in cross-origin iframes (IMA's skip button, Dailymotion's player, vignette close buttons, Sourcepoint
banners) are only reachable when the script runs inside those frames: use an init script, which reaches
every frame, rather than a one-off evaluate in the top page.
- `counts`, `log` (last 20 actions), `options`.

`scan()` gives the same picture without acting. `start({dryRun: true})` logs `would-click` only.
`start({clickMode: 'report'})` never clicks: everything lands in `needsClick` for you to press.

## How often to check

The snippet reacts to DOM changes by itself (MutationObserver, 150 ms debounce) and also polls
every second. The agent only needs to:
- **Live streams (Twitch):** ads can't be skipped; the snippet mutes during the break and unmutes after.
  Report the break, don't try to shorten it.
- **Video pages:** read `status()` every 1-2 s while `video.adPlaying` is true (that is when
  `needsClick` targets appear), every 5-10 s otherwise.
- **Article pages:** once 2-3 s after load, and again after scrolling (exit-intent and scroll
  pop-ups).
- Stop polling once the task is done; call `stop()` before leaving the snippet unattended. `stop()`
  restores the volume and speed it changed.

It caps itself at 20 actions a minute and never clicks the same element twice within 2.5 s, so a
stuck page can't turn into a click storm.

## Reporting

Tell the user briefly what happened, in plain words, for example:
- "Skipped 2 YouTube ads (needed a real click, YouTube ignores scripted clicks); muted one unskippable 15 s ad and restored the sound after it."
- "Declined the cookie banner on theguardian.com. Le Monde shows a 'consent or subscribe' wall; I left it for you to choose."
- "A paywall / bot check is blocking the page; I didn't try to get around it."
Mention anything left alone as `protected` or `consent-or-pay`, and any `refused` entries in the log
(it found something ad-like and refused to click it).
