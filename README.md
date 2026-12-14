# skip-ads

An agent skill (Claude Code / Agent Skills format) and a small injectable script that help
browser-driving AI agents get past ads: press **Skip ad** on YouTube and other players once it is
clickable, mute an unskippable pre-roll, decline cookie banners, close newsletter pop-ups, ad modals
and "continue to site" interstitials.

It works with Claude in Chrome, Playwright, Puppeteer and raw CDP.

It only presses the site's own buttons. It does **not** hide or remove page elements, block
requests, click ads, get around paywalls, login walls, anti-adblock walls or bot checks, or fake ad
views (no seeking to the end, no synthetic "ended" events).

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
node scripts/playwright-helper.mjs "https://www.example-news.com/" --seconds 30 --cookie reject --headless
```

By default it starts Chrome with a **new throwaway profile**, so your own Chrome, tabs and sign-ins
are never touched. With `--cdp http://127.0.0.1:9222` it attaches to a Chrome started with
`--remote-debugging-port=9222`, opens one new tab and closes only that tab at the end.

Flags: `--seconds N`, `--headless`, `--dry-run`, `--cookie reject|accept|close|none`, `--speed`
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
with a real click: `page.mouse.click(x, y)` in Playwright/Puppeteer, `Input.dispatchMouseEvent` in
CDP, or a click via Claude in Chrome. The Playwright helper does this for you.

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
| video ad | player classes `.ad-showing`, `.ad-interrupting`, `.vjs-ad-playing`, `.jw-flag-ads`, IMA UI | mute (optional 2x), press Skip when clickable, restore after |
| cookie | CMP ids (OneTrust, Didomi, Cookiebot, Quantcast, Usercentrics, TrustArc, Sourcepoint iframes) or cookie/consent text | press reject (or accept / close per option) |
| consent-or-pay | cookie banner whose alternative is a paid subscription | left alone unless `cookieChoice: 'accept'` |
| newsletter | email field or newsletter/subscribe text in a floating dialog | press close / "No thanks" |
| ad-modal | floating dialog marked as ad / sponsored / vignette | press close |
| interstitial | "Continue to site" / "Skip this ad" controls (same-site only) | press it |
| ad-frame | the script running inside an ad network iframe (e.g. a vignette) | press its own close button, never a link |
| protected | paywall, metered wall, login/registration wall, anti-adblock wall | report only |
| modal | any other dialog | report only |

## Test results (December 2026, macOS 27.2, Google Chrome 158, playwright-core 1.66)

All live tests ran in a separate, throwaway Chrome profile launched by Playwright. The user's own
Chrome windows, tabs and profile were not touched. No osascript was used.

Offline fixture (`npm test`, `tests/fixture.html`): **11/11 pass** - idempotent injection, no skip
during the countdown, mute during the ad and restore after, skip pressed once clickable, cookie
"Reject all" chosen over "Accept all", newsletter closed without subscribing, same-site "Continue
to site" pressed, an ad link with "Learn more" never clicked, paywall left alone, `stop()` works.

Live:

| site | result |
|---|---|
| YouTube (consent page) | Worked. The "Before you continue" consent page was handled ("Reject all", or "Accept all" with `--cookie accept`). |
| YouTube (skippable pre-roll) | Worked, after a fix. The ad was detected and muted at once; "Skip" appeared about 5 s later. YouTube **ignored the scripted click** (the first version kept clicking every 3 s with no effect). The script now detects this and hands the button to the agent, and the helper's real mouse click skipped the ad straight away. Volume was restored afterwards. `--speed` also worked: YouTube accepted 2x during the ad and 1x was restored after. |
| YouTube with cookies rejected | No ads were served in two 75 s runs, so nothing to skip. |
| The Guardian | Worked. Sourcepoint consent banner (in a cross-origin iframe) was declined with "No, thank you"; the page was readable afterwards. |
| Le Monde | Consent-or-pay wall ("accept" or "subscribe"). The first version pressed "Reject all cookies", which on this site leads to the subscription offer. It is now classed `consent-or-pay` and left for the user. A "subscribe to support us" banner was correctly left alone as `protected`. |
| Der Spiegel | Consent-or-pay wall ("Consent and continue" or "Subscribe now", no reject). Left alone, as intended. |
| The Independent | A subscription upsell modal (class `...skip-selling-paywall`) appeared. Because it is paywall-related it was left alone, even though it has a close button. This is a conservative choice and a known limit. |
| Forbes | A "Verification Required" bot check (slider captcha) appeared instead of the site, presumably because the browser is automated. Left alone; the welcome-ad interstitial could not be tested. |
| CNN | No overlays to act on; a sticky header marked "Ad Feedback" was correctly not touched. |

Not tested live: newsletter pop-ups and ad modals on a real site (none appeared during the runs;
only covered by the fixture), Google full-screen "vignette" ads inside ad iframes, Usercentrics
shadow-DOM banners, video.js/JW Player/IMA players, the `--cdp` attach mode, Puppeteer, Claude in
Chrome, and osascript injection into an existing Chrome window.

## Known limits

- Selectors and wording change. YouTube in particular renames classes; the text heuristic ("Skip",
  "Skip ad", "Skip ads", several languages) is the fallback.
- A full-screen overlay sitting on top of the player blocks the skip button. The script only clicks
  the topmost element at a point, by design.
- Cross-origin iframes need the script injected into them (Playwright `addInitScript` and CDP
  `addScriptToEvaluateOnNewDocument` do this; a one-off `evaluate` in the top page does not).
- `counts.skipped` only counts scripted clicks that worked. Skips done by the agent's real click show
  up as `counts.needsClick`.

## Licence

MIT, see [LICENSE](LICENSE).
