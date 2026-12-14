#!/usr/bin/env node
// Offline checks of skip-ads.js against the fixtures in this folder, in a headless throwaway Chrome profile.
//   npm i && npm test
// Pages are served from a fake origin through request interception, so iframes can come from an
// "ad host" (googleads.g.doubleclick.net) without touching the network.
import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, '..', 'scripts', 'skip-ads.js');
const VIGNETTE = `<!DOCTYPE html><html><body style="margin:0;background:#fff">
  <a href="https://ad.doubleclick.net/clk?v=3" id="ad"><button>Learn more</button></a>
  <div id="abgc" aria-label="AdChoices" style="width:20px;height:20px;background:#ccc"></div>
  <div id="dismiss-button" role="button" aria-label="Close ad" style="position:absolute;top:10px;right:10px;padding:8px;background:#eee">Close</div>
  <script>window.events=[];document.getElementById('ad').onclick=(e)=>{e.preventDefault();events.push('AD-CLICKED')};
  document.getElementById('abgc').onclick=()=>events.push('ADCHOICES-CLICKED');
  document.getElementById('dismiss-button').onclick=()=>{events.push('dismiss');parent.postMessage('vignette-dismissed','*')};</script></body></html>`;

const profile = mkdtempSync(join(tmpdir(), 'skip-ads-test-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1280, height: 1000 } });
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); if (!ok) failed++; };

await ctx.route('https://fixture.test/**', (r) => r.fulfill({ contentType: 'text/html', body: readFileSync(join(here, new URL(r.request().url()).pathname.slice(1))) }));
await ctx.route('https://googleads.g.doubleclick.net/**', (r) => r.fulfill({ contentType: 'text/html', body: VIGNETTE }));
await ctx.route('https://ad.doubleclick.net/**', (r) => r.abort());

// Real clicks go into the page through CDP (Input.dispatchMouseEvent), never through the system cursor.
async function trustedPass(page, cdp) {
  for (const frame of page.frames()) {
    const st = await frame.evaluate(() => window.__skipAds && window.__skipAds.status()).catch(() => null);
    if (!st || !st.needsClick.length) continue;
    let ox = 0, oy = 0;
    if (frame !== page.mainFrame()) { const b = await (await frame.frameElement()).boundingBox(); if (!b) continue; ox = b.x; oy = b.y; }
    for (const t of st.needsClick) {
      const x = ox + t.x, y = oy + t.y;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
  }
}
async function openFixture(name) {
  const page = await ctx.newPage();
  await page.addInitScript(() => { window.__skipAdsConfig = { autoStart: true }; });
  await page.addInitScript({ path: SCRIPT });
  await page.goto('https://fixture.test/' + name);
  return { page, cdp: await ctx.newCDPSession(page) };
}
async function runFor(page, cdp, ms) { const end = Date.now() + ms; while (Date.now() < end) { await trustedPass(page, cdp); await page.waitForTimeout(400); } }
const muted = (page, id) => page.evaluate((i) => document.getElementById(i).muted, id);

try {
  // ---- 1. basics: YouTube-like player, cookie banner, newsletter, paywall, continue-to-site
  {
    const page = await ctx.newPage();
    await page.addInitScript({ path: SCRIPT });
    await page.goto('https://fixture.test/fixture.html');
    const same = await page.evaluate((src) => { const a = window.__skipAds; (0, eval)(src); return a === window.__skipAds; }, readFileSync(SCRIPT, 'utf8'));
    check('second injection is a no-op', same);
    await page.evaluate(() => window.__skipAds.start());
    await page.waitForTimeout(600);
    const early = await page.evaluate(() => ({ events: [...window.events], muted: document.querySelector('video').muted }));
    check('basic: skip not pressed during countdown', !early.events.includes('skip'));
    check('basic: video ad muted while ad plays', early.muted === true);
    check('basic: cookie banner rejected', early.events.includes('cookie-reject') && !early.events.includes('cookie-accept'));
    check('basic: newsletter closed, not subscribed', early.events.includes('newsletter-close') && !early.events.includes('NL-SUBSCRIBED'));
    await page.waitForTimeout(3000);
    const st = await page.evaluate(() => window.__skipAds.status());
    const ev = await page.evaluate(() => window.events);
    check('basic: skip pressed once clickable', ev.filter((e) => e === 'skip').length === 1);
    check('basic: mute restored after the ad', (await page.evaluate(() => document.querySelector('video').muted)) === false);
    check('basic: "continue to site" pressed', ev.includes('continue'));
    check('basic: ad link never clicked', !ev.includes('AD-CLICKED'));
    check('basic: paywall left alone', !ev.includes('PAYWALL-CLOSED') && st.overlays.some((o) => o.kind === 'protected'));
    check('basic: stop() reports not running', (await page.evaluate(() => window.__skipAds.stop())).running === false);
    await page.close();
  }

  // ---- 2. players: IMA, JW Player, video.js, generic (German), Twitch-style
  {
    const { page, cdp } = await openFixture('fixture-players.html');
    await page.waitForTimeout(800);
    check('IMA: ad video muted', await muted(page, 'ima-ad-video'));
    check('IMA: content video untouched', !(await muted(page, 'ima-content')));
    check('JW: muted during ad', await muted(page, 'jw-video'));
    check('video.js: muted during ad', await muted(page, 'vjs-video'));
    check('generic (de): ad label detected, muted', await muted(page, 'gen-video'));
    check('Twitch-style: muted during ad break', await muted(page, 'tw-video'));
    let ev = await page.evaluate(() => window.events);
    check('no skip pressed during countdowns', !ev.some((e) => /skip$/.test(e)));
    await runFor(page, cdp, 4500);
    ev = await page.evaluate(() => window.events);
    check('IMA: Skip Ad pressed', ev.includes('ima-skip'));
    check('JW: scripted click ignored, then real CDP click skipped', ev.includes('jw-untrusted-ignored') && ev.includes('jw-skip'));
    check('generic (de): "Werbung überspringen" pressed', ev.includes('gen-skip'));
    check('intro "Skip" outside an ad never pressed', !ev.includes('INTRO-SKIPPED'));
    const restored = await Promise.all(['ima-ad-video', 'jw-video', 'vjs-video', 'gen-video', 'tw-video'].map((i) => muted(page, i)));
    check('sound restored on all players after their ads', restored.every((m) => m === false), JSON.stringify(restored));
    await page.close();
  }

  // ---- 3. overlays: vignette in an ad iframe, Usercentrics (shadow DOM), Osano, sticky ad, push prompt, app banner, anti-adblock
  {
    const { page, cdp } = await openFixture('fixture-overlays.html');
    await runFor(page, cdp, 4000);
    const ev = await page.evaluate(() => window.events);
    const vf = page.frames().find((f) => f.url().includes('doubleclick'));
    const vev = vf ? await vf.evaluate(() => window.events).catch(() => []) : [];
    check('vignette: closed with its own close button', ev.includes('vignette-dismissed'));
    check('vignette: ad link and AdChoices never clicked', !vev.includes('AD-CLICKED') && !vev.includes('ADCHOICES-CLICKED'));
    check('Usercentrics (shadow DOM): denied', ev.includes('uc-deny') && !ev.includes('UC-ACCEPTED'));
    check('Osano: denied', ev.includes('osano-deny') && !ev.includes('OSANO-ACCEPTED'));
    check('sticky ad: closed, ad not clicked', ev.includes('sticky-closed') && !ev.includes('AD-CLICKED'));
    check('notification prompt: declined', ev.includes('notify-declined') && !ev.includes('NOTIFY-ALLOWED'));
    check('app banner: stayed in browser, app not opened', ev.includes('app-banner-dismissed') && !ev.includes('APP-OPENED'));
    check('anti-adblock wall left alone', !ev.includes('ANTI-ADBLOCK-CLOSED'));
    await page.close();
  }
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
