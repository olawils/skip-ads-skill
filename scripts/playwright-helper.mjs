#!/usr/bin/env node
// playwright-helper.mjs - open a URL with skip-ads.js injected into every frame and report what it did.
//
//   npm i playwright-core            (uses your installed Google Chrome, no browser download)
//   node playwright-helper.mjs <url> [--seconds 60] [--headed] [--dry-run] [--cookie reject|accept|close|none]
//                                     [--speed] [--cdp http://127.0.0.1:9222] [--no-trusted] [--screenshot out.png]
//
// Some players (YouTube) ignore synthetic element.click(). skip-ads.js then lists the target in
// status().needsClick and this helper presses it with a real click sent INTO THE PAGE through CDP
// Input.dispatchMouseEvent. That never moves the system cursor or takes focus. Pass --no-trusted to only report.
//
// Headless by default so nothing appears on screen. --headed shows a window (macOS may bring it forward,
// so only use it when someone needs to look).
//
// Default: launches Chrome with a brand-new throwaway profile, so the user's own Chrome, tabs and
// sign-ins are never touched. With --cdp it attaches to a Chrome that was started with
// --remote-debugging-port and opens ONE new tab, which it closes at the end; other tabs are left alone.

import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, 'skip-ads.js');

const args = process.argv.slice(2);
const url = args.find((a) => /^https?:|^file:/.test(a));
const flag = (n) => args.includes(n);
const value = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
if (!url) { console.error('usage: node playwright-helper.mjs <url> [--seconds N] [--headed] [--dry-run] [--cookie reject|accept|close|none] [--speed] [--cdp URL] [--screenshot file.png]'); process.exit(2); }

const seconds = Number(value('--seconds', 60));
const config = {
  autoStart: true,
  dryRun: flag('--dry-run'),
  cookieChoice: value('--cookie', 'reject'),
  speedVideoAds: flag('--speed'),
  verbose: true,          // every action is also console.debug'ed, which we stream below
};

let browser, context, page, profileDir;
if (flag('--cdp')) {
  browser = await chromium.connectOverCDP(value('--cdp', 'http://127.0.0.1:9222'));
  context = browser.contexts()[0] ?? (await browser.newContext());
  page = await context.newPage();               // a new tab only
} else {
  profileDir = mkdtempSync(join(tmpdir(), 'skip-ads-profile-'));
  context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome', headless: !flag('--headed'), viewport: { width: 1280, height: 800 },
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  page = context.pages()[0] ?? (await context.newPage());
}

// Init scripts run in every frame (top and iframes) before the page's own scripts.
// With --cdp they are added to the shared context, but only pages opened later get them.
await page.addInitScript((cfg) => { window.__skipAdsConfig = cfg; }, config);
await page.addInitScript({ path: SCRIPT });

// Stream actions from every frame as they happen (consent iframes often vanish right after a click).
page.on('console', (msg) => {
  const text = msg.text();
  if (!text.startsWith('[skip-ads]') || / control /.test(text)) return;
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${text.slice(11)}`);
});

const seen = new Set();
const trustedTries = new Map();
const cdp = await context.newCDPSession(page);
// Headless Chrome says "HeadlessChrome" in its user agent and many sites then serve a stripped page
// (no player ads, no consent banner). Present the same browser's normal UA instead.
{
  const ua = await page.evaluate(() => navigator.userAgent);
  if (/HeadlessChrome/.test(ua)) await cdp.send('Network.setUserAgentOverride', { userAgent: ua.replace('HeadlessChrome', 'Chrome') });
}
async function cdpClick(x, y) {
  // Goes to the page's renderer only: no system cursor, no keyboard, no focus change.
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
async function trustedClicks(frame, st) {
  if (flag('--no-trusted') || flag('--dry-run') || !st.needsClick?.length) return;
  let ox = 0, oy = 0;
  if (frame !== page.mainFrame()) {
    const box = await (await frame.frameElement()).boundingBox();
    if (!box) return;
    ox = box.x; oy = box.y;
  }
  for (const t of st.needsClick) {
    const key = frame.url() + t.el;
    const n = trustedTries.get(key) ?? 0;
    if (n >= 3) continue;                       // never loop on a control that does not react
    trustedTries.set(key, n + 1);
    await cdpClick(ox + t.x, oy + t.y);
    console.log(`[${new Date().toISOString().slice(11, 19)}] trusted click: ${t.type} ${t.el} at ${Math.round(ox + t.x)},${Math.round(oy + t.y)}`);
  }
}
async function report(final = false) {
  for (const frame of page.frames()) {
    let st;
    try {
      st = await Promise.race([
        frame.evaluate(() => window.__skipAds && window.__skipAds.status()),
        new Promise((r) => setTimeout(() => r(null), 3000)),   // a busy ad frame must not stall the loop
      ]);
    } catch { continue; }
    if (!st) continue;
    await trustedClicks(frame, st).catch((e) => console.log('trusted click failed:', e.message));
    const adKey = 'ad:' + frame.url();
    if (st.video.adPlaying !== (seen.has(adKey))) {
      if (st.video.adPlaying) seen.add(adKey); else seen.delete(adKey);
      const btns = st.video.skipButtons.map((b) => `${b.el}${b.clickable ? '' : ' (not clickable yet)'}`).join(', ');
      console.log(`[${new Date().toISOString().slice(11, 19)}] video ad ${st.video.adPlaying ? 'STARTED' : 'ended'}${btns ? ' - skip: ' + btns : ''}`);
    }
    if (final && (st.frame === 'top' || Object.values(st.counts).some(Boolean))) {
      console.log(`\n${st.frame} ${st.url.slice(0, 100)}\n  counts: ${JSON.stringify(st.counts)}\n  video: ${JSON.stringify({ adPlaying: st.video.adPlaying, players: st.video.players, skipButtons: st.video.skipButtons })}`);
      for (const o of st.overlays) console.log(`  overlay ${o.kind}: ${o.el} -> ${o.action}`);
    }
  }
}

try {
  await page.goto(url, { waitUntil: 'commit', timeout: 45000 });
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) { await page.waitForTimeout(1000); await report(); }
  if (flag('--follow')) {
    // Open one same-site article link with a real (CDP) click, like a reader would. AdSense
    // vignettes and many interstitials only appear on such in-site navigations.
    const pt = await page.evaluate(() => {
      const links = [...document.querySelectorAll('main a[href], article a[href], a[href]')].filter((a) => {
        try { const u = new URL(a.href); if (u.hostname !== location.hostname || u.pathname.length < 12 || u.hash || u.pathname === location.pathname) return false; } catch { return false; }
        const r = a.getBoundingClientRect();
        if (r.width < 40 || r.height < 10 || r.top < 80 || r.bottom > innerHeight) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit && (hit === a || a.contains(hit));
      });
      const a = links[0]; if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, href: a.href };
    });
    if (pt) {
      console.log(`[${new Date().toISOString().slice(11, 19)}] following same-site link ${pt.href}`);
      await cdpClick(pt.x, pt.y);
      const end2 = Date.now() + seconds * 1000;
      while (Date.now() < end2) { await page.waitForTimeout(1000); await report(); }
    } else console.log('no same-site link to follow');
  }
  await report(true);
  if (flag('--screenshot')) await page.screenshot({ path: value('--screenshot', 'skip-ads.png') });
} finally {
  if (flag('--cdp')) { await page.close(); await browser.close(); }  // closes our tab and the CDP connection, not Chrome
  else { await context.close(); rmSync(profileDir, { recursive: true, force: true }); }
}
