# skip-ads

An agent skill (Claude Code / Agent Skills format) and a small injectable script that help
browser-driving AI agents get past ads on any site: press **Skip ad** once it is clickable (YouTube,
Google IMA, JW Player, video.js / Brightcove, Kaltura, Dailymotion, Connatix and unknown players via
a generic detector), mute unskippable ads (Twitch ad breaks, Spotify Web audio ads), decline cookie
banners (OneTrust, Didomi, Usercentrics, Quantcast, Sourcepoint, Cookiebot, Osano, TrustArc, Google
Funding Choices and more), and close Google vignettes, sticky/anchor ads, newsletter, app-install and
push-notification prompts and "continue to site" interstitials.

It works with Claude in Chrome, Playwright, Puppeteer and raw CDP, and ships as a **Chrome
extension** that also blocks ad and tracker requests (see below).

It only presses the site's own buttons. It does **not** hide or remove page elements, block
requests, click ads, get around paywalls, login walls, anti-adblock walls or bot checks, or fake ad
views (no seeking to the end, no synthetic "ended" events).

## Chrome extension (everyday browsing)

`extension/` is a Manifest V3 Chrome extension built from the same script. It does two things:

1. **Blocks ad and tracker requests** with declarativeNetRequest static rules generated from
   [EasyList](https://easylist.to/) (ads) and EasyPrivacy (trackers): about 98,000 domains plus
   URL-pattern rules and the lists' own exception rules, 13,408 rules in total, under Chrome's
   30,000 guaranteed static rules.
2. **Runs `skip-ads.js` on every page** for what network blocking can't stop. YouTube in-stream ads
   come from youtube.com itself, so they are muted, and Skip is pressed where the site accepts it. It
   also handles cookie banners (reject by default), sticky-ad close buttons, newsletter, app and
   notification prompts.

The popup has an on/off switch, **Pause on this site** (nothing blocked or clicked there), a cookie
banner choice and a count of requests blocked on the tab. It has a plain icon and no remote code;
the only permissions are `declarativeNetRequest`, `storage` and `activeTab`. The same rules apply:
it never clicks ads, and paywalls, login walls, anti-adblock walls and consent-or-pay walls are
left alone.

### Install in your Chrome (4 steps)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked**.
4. Pick the `extension` folder (from this repo, or unzip `SkipAds-Extension.zip` from the
   [latest release](https://github.com/olawils/skip-ads-skill/releases/latest)).

Chrome won't let anything install an unpacked extension for you; these steps are the supported way.
To update, replace the folder and click the reload icon on the extension's card.

### Rebuild the rules

```bash
npm run build:extension          # downloads the current EasyList + EasyPrivacy, regenerates extension/rules
npm run test:extension           # loads it into a throwaway headless Chromium and visits sites
```
Testing needs Playwright's Chromium (`npx playwright-core install chromium`), because branded Google
Chrome ignores `--load-extension`.

The generated rules are derived from EasyList / EasyPrivacy and are licensed **CC BY-SA 3.0**, see
[extension/rules/LICENSE.md](extension/rules/LICENSE.md). Everything else is MIT.

### Extension test results (headless Chromium 160, throwaway profile, December 2026)

| site | requests blocked | page | notes |
|---|---|---|---|
| The Guardian | 18 of 119 (ophan analytics, Sourcepoint CMP, an ad-opt-out pixel) | works, full text | Because the CMP script is blocked, no consent banner appears. |
| CNN | 34 of 151 (doubleclick, stickyadstv, brightline, chartbeat...) | works | The empty grey ad slot at the top stays: there is no cosmetic hiding. |
| The Independent | 27 of 70 (smartadserver, doubleclick, googletagmanager, chartbeat) | works | |
| Le Monde | 3 of 45 (rubicon, amplitude, CMP) | works | |
| Dailymotion | 69 of 175 (doubleclick, 2mdn, dm-event, dmxleo) | works, video plays | The pre-roll never loaded. |
| YouTube | 9 of 219 (youtube.com ad/stat pings, google.com) | works, video plays | No pre-roll in this run. In-stream ads are first-party and can't be blocked by request rules; when one plays it is muted. YouTube ignores scripted clicks, so **you press Skip yourself**, and the popup says so. |
| AccuWeather videos | 25 of 73 | page works, **but the video player is gone** | EasyList blocks Connatix, which is the site's video player. Use **Pause on this site** there. |
| pause on youtube.com | 0 blocked | works | PASS |
| off switch | 0 blocked | works | PASS |

The popup rendered with no errors, and the on/off switch enables and disables both rulesets.

**What still gets through:**
- YouTube in-stream ads: muted, but Skip needs your click.
- Empty ad placeholders (no element hiding).
- Ads served first-party or from domains not on the lists.
- Anything on a paused site.
- Consent banners that offer only Accept / Customize.

## Install (Claude Code)

```bash
git clone https://github.com/olawils/skip-ads-skill ~/.claude/skills/skip-ads
cd ~/.claude/skills/skip-ads && npm install     # only needed for the Playwright helper and tests
```

Claude Code picks up `~/.claude/skills/skip-ads/SKILL.md` automatically. It triggers when an agent
is browsing and ads or overlays get in the way, or when you say "skip the ads", "close this
cookie banner" and so on. Project-level install: put the folder in `<project>/.claude/skills/skip-ads/`.

The helper uses `playwright-core` with your installed Google Chrome (`channel: 'chrome'`), so no
browser download is needed.

## Usage

### Quick try with the Playwright helper

```bash
node scripts/playwright-helper.mjs "https://www.youtube.com/watch?v=..." --seconds 60
node scripts/playwright-helper.mjs "https://www.example-news.com/" --seconds 30 --cookie reject --follow
```

By default it starts Chrome **headless** with a **new throwaway profile**, so nothing appears on
screen and your own Chrome, tabs and sign-ins are never touched. Real clicks are sent into the page
with CDP `Input.dispatchMouseEvent`; the system cursor and keyboard are never used. With `--cdp http://127.0.0.1:9222` it attaches to a Chrome started with
`--remote-debugging-port=9222`, opens one new tab and closes only that tab at the end.

Flags: `--seconds N`, `--headed` (show a window), `--follow` (then open one same-site link with a real
click, which is when AdSense vignettes appear), `--dry-run`, `--cookie reject|accept|close|none`, `--speed`
(2x speed during video ads, off by default), `--no-trusted`, `--screenshot file.png`.

### The script API

Inject `scripts/skip-ads.js` into the page (any way you like), then:

```js
window.__skipAds.start({ cookieChoice: 'reject' });  // starts MutationObserver + 1 s poll
window.__skipAds.status();   // { video, overlays, needsClick, counts, log, ... }
window.__skipAds.scan();     // what it would do now, without acting
window.__skipAds.tick();     // one pass now
window.__skipAds.stop();     // disconnects, restores muted / playbackRate
```

Injecting twice is a no-op (the second copy returns the first instance). To start automatically
from an init script, set `window.__skipAdsConfig = { autoStart: true, ...options }` first.

| option | default | meaning |
|---|---|---|
| `skipVideoAds` | `true` | press "Skip ad" when it is visible, enabled and on top |
| `muteVideoAds` | `true` | mute while an ad plays, restore afterwards |
| `speedVideoAds` | `false` | opt-in: raise playbackRate to `maxAdSpeed` (capped at 2) during ads |
| `closeOverlays` | `true` | close newsletter pop-ups, ad modals, interstitials |
| `cookieChoice` | `'reject'` | `'reject'`, `'accept'`, `'close'` or `'none'` |
| `clickMode` | `'auto'` | `'auto'`: synthetic click, escalate to `needsClick` if ignored; `'report'`: never click |
| `dryRun` | `false` | log `would-click` only |
| `maxActionsPerMinute` | `20` | safety valve |

**Real clicks.** Some sites, YouTube among them, ignore scripted `element.click()`. The script
notices (the button is still there 1.2 s later), stops sending scripted clicks for that kind of
target and lists it in `status().needsClick` with viewport coordinates. The agent then presses it
with a real click sent into the page: CDP `Input.dispatchMouseEvent` (Playwright and Puppeteer
`page.mouse` use the same thing), or a click via Claude in Chrome. The Playwright helper does this
for you. For a target inside an iframe, add the iframe's position (`frame.frameElement().boundingBox()`).

### Puppeteer

```js
const src = fs.readFileSync('scripts/skip-ads.js', 'utf8');
await page.evaluateOnNewDocument('window.__skipAdsConfig = { autoStart: true };');
await page.evaluateOnNewDocument(src);
await page.goto(url);
setInterval(async () => {
  const st = await page.evaluate(() => window.__skipAds.status());
  for (const t of st.needsClick) await page.mouse.click(t.x, t.y);
}, 1000);
```

### Raw CDP

`Page.addScriptToEvaluateOnNewDocument({ source })`, then poll `Runtime.evaluate` with
`JSON.stringify(window.__skipAds.status())` and press `needsClick` targets with
`Input.dispatchMouseEvent` (`mousePressed` then `mouseReleased`, `button: 'left'`, `clickCount: 1`).

### Claude in Chrome

Open a new tab, run the file's contents with the JavaScript tool, then `window.__skipAds.start()`.
Read `status()` every few seconds while a video ad may play and click `needsClick` targets with a
normal click (use `find` for "Skip ad button", or scale `x, y` by screenshot width / `innerWidth`).

## What counts as what

| kind | how it is detected | what it does |
|---|---|---|
| video ad | player state (table below) or the generic detector: a small "Ad · 0:12", "Ad 1 of 3", "Publicité", "Anzeige", "Anuncio", "Anúncio" or "Skip in 5" label lying on top of a visible video | mute (optional 2x), press Skip when clickable, restore volume and speed after |
| close ad | a control whose text or aria-label is "Close ad" (en, fr, de, es, pt) | press it |
| cookie | known CMP buttons (OneTrust, Didomi, Usercentrics incl. shadow DOM, Quantcast, Sourcepoint iframes, Cookiebot, Osano, TrustArc, Funding Choices, Iubenda, Complianz, CookieYes, Klaro) or cookie/consent text | press reject (or accept / close per option) |
| consent-or-pay | cookie banner whose alternative is a paid subscription | left alone unless `cookieChoice: 'accept'` |
| sticky-ad | floating `adhesion` / anchor / sticky-ad strip, Google `ins[data-anchor-status]` | press its close button, never the ad |
| vignette | `#google_vignette` / `ins[data-vignette-loaded]` | the script copy inside the ad frame presses `#dismiss-button` (never the ad link or AdChoices) |
| notification-prompt | OneSignal, PushEngage, iZooto, CleverPush, Webpushr or "allow notifications" text | press "No thanks" / "Not now" / "Later" |
| app-install | smart banners, "open in the app" text | press "Continue in browser" / "Not now" / close, never "Open app" |
| newsletter | email field or newsletter/subscribe text in a floating dialog | press close / "No thanks" |
| ad-modal | floating dialog marked as ad / sponsored | press close |
| interstitial | "Continue to site" / "Skip this ad" controls (same-site only) | press it |
| protected | paywall, metered wall, login/registration wall, anti-adblock wall (incl. Google `fc-ab-root`, Admiral) | report only |
| modal | any other dialog | report only |

Player support:

| player | ad state | skip control |
|---|---|---|
| YouTube | `.html5-video-player.ad-showing` / `.ad-interrupting` | `.ytp-skip-ad-button` and variants (needs a real click) |
| Google IMA SDK | `.ima-ad-container` with a video, `.videoAdUi` in the IMA iframe, or an imasdk iframe beside a playing video | `.videoAdUiSkipButton` inside the IMA iframe |
| video.js (contrib-ads, videojs-ima), Brightcove, Vimeo OTT | `.vjs-ad-playing` | `.vjs-ad-skip`, IMA button, text |
| JW Player | `.jw-flag-ads` | `.jw-skip.jw-skippable` |
| Kaltura | `.playkit-ad-break` | `.playkit-ad-skip-button`, text |
| Dailymotion, Connatix, Facebook / Instagram / X web video | generic label detector | `dm-sdk-skip-ad-button`, `[class*="skip-ad-button"]`, text in 5 languages |
| Twitch | `[data-a-target="video-ad-label"]` | none (not skippable): mute during the break |
| Spotify Web | ad subtitle / "Advertisement" now-playing widget | none: mute only, reported in `video.mediaNotFound` if no media element is reachable |

## Test results (December 2026, macOS 27.2, Google Chrome 158, playwright-core 1.66)

All live runs used a separate, throwaway Chrome profile launched headless by Playwright. The
user's own Chrome, windows, tabs and profile were not touched, and no osascript was used.

**Offline fixtures (`npm test`): 31/31 pass, three runs in a row.**
- `fixture.html`, the basics: YouTube-like player, cookie reject, newsletter, paywall left alone, "continue to site", ad link never clicked.
- `fixture-players.html`, with mocks of:
  - IMA: ad video muted, content video untouched, Skip Ad pressed.
  - JW Player: ignores scripted clicks, so it is skipped with a real CDP click.
  - video.js: mute during the ad and restore after.
  - An unknown player with German labels: "Anzeige · 0:15" detected, "Werbung überspringen" pressed.
  - Twitch-style: mute during the break.
  - An onboarding "Skip" button away from any video, which is never pressed.
- `fixture-overlays.html`:
  - A vignette served from an ad host, closed via its own close button. The ad link and AdChoices are never clicked.
  - Usercentrics in shadow DOM and Osano: both denied.
  - Sticky ad: closed, and its "Shop now" link is not clicked.
  - OneSignal prompt: declined.
  - App banner: dismissed with "Continue in browser".
  - Anti-adblock wall: left alone.

Live:

| site / player | result |
|---|---|
| YouTube (skippable pre-roll) | **Worked.** Ad muted at once. "Skip" ignores scripted clicks, so it was pressed with a CDP click, and the ad ended. Sound was restored. Re-checked after all changes. |
| Google IMA SDK (`tests/ima-live.html`: real IMA SDK, Google's public skippable sample tag) | **Worked**, 2 of 2 runs. The ad video was muted (detected as an imasdk iframe beside a playing video). "Skip Ad" inside the cross-origin IMA iframe was pressed as soon as it was clickable (IMA accepts scripted clicks). With `--speed`, the ad ran at 2x. Speed and sound were restored. |
| Dailymotion (video page) | **Worked.** The pre-roll ("Ad 1 of 3", in the geo.dailymotion.com player iframe) was found by the generic detector and muted, and "Skip ad" was pressed. A first video had no ad. The "I understand"-only cookie notice was left alone: there is no reject option. |
| AccuWeather videos (Connatix player) | **Worked.** The ad was detected and "Skip Ad" pressed after the countdown. The Ketch consent banner offers only Accept or Customize, so it was left alone. |
| Twitch (two channels) | **Not verified.** No pre-roll was served to the logged-out headless session: one channel was offline, the other played straight away. Covered by the fixture only. |
| CBS News live, IGN videos, weather.com | **No ad was served** in the runs, so there was nothing to skip. On weather.com a "Close this ad" control was found but was not clickable (covered), so it wasn't pressed. |
| Usercentrics, Didomi, TrustArc (vendors' own sites) | **Worked:** "Deny", "I disagree" and "Reject Optional" were pressed. |
| Osano (osano.com) | Closed with the banner's own "Close this consent banner" button. |
| The Guardian (Sourcepoint), earlier run | **Worked:** "No, thank you" pressed inside the Sourcepoint iframe. |
| Le Monde, Der Spiegel (earlier) | Consent-or-pay walls, left alone as intended. |
| Cookiebot, Quantcast, Le Figaro, El País | No consent banner was shown to this session (region), so there was nothing to test. |
| Allrecipes, El País | Sticky and giga ad units were seen, but they have no close control in the page (or it sits inside the ad iframe), so nothing was pressed. The first run also showed a CookieYes-hint false match (`sticky-square` contains `cky-`), which is now fixed. |
| timeanddate.com, merriam-webster.com with `--follow` | **No Google vignette appeared** after an in-site click, so vignettes are covered by the fixture only. |
| Forbes, The Independent (earlier) | A bot check and a paywall-tagged upsell were left alone. |

Not tested live:
- Twitch ad breaks, Spotify Web audio ads, Google vignettes, Kaltura, Brightcove, Vimeo OTT, a JW Player site with ads, and Facebook / Instagram / X video ads (these need a signed-in session, which this throwaway profile deliberately doesn't have).
- Push-notification and app-install prompts on real sites.
- The `--cdp` attach mode, Puppeteer, Claude in Chrome, and osascript.

## Known limits

- Selectors and wording change. Where a vendor selector stops matching, the text heuristic (Skip / Skip ad / Close ad in en, fr, de, es, pt) is the fallback.
- A full-screen overlay on top of the player blocks the skip button. The script only clicks the topmost element at a point, by design.
- Cross-origin iframes (IMA, Dailymotion, vignettes, Sourcepoint) need the script injected into them. Playwright `addInitScript` and CDP `addScriptToEvaluateOnNewDocument` do this; a one-off `evaluate` in the top page does not.
- First-layer banners that offer only "Accept" / "Customize" (Ketch, some OneTrust setups) are left alone. The script does not dig into settings panels.
- `counts.skipped` only counts scripted clicks that worked. Skips done with a real click show up as `counts.needsClick`.
- In headless runs the helper presents Chrome's normal user agent (it drops "Headless"), so sites serve their usual page.

## Licence

MIT, see [LICENSE](LICENSE).
