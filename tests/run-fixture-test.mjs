#!/usr/bin/env node
// Offline check of skip-ads.js against tests/fixture.html in a throwaway Chrome profile.
//   npm i playwright-core && node tests/run-fixture-test.mjs
import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const profile = mkdtempSync(join(tmpdir(), 'skip-ads-test-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true });
const page = ctx.pages()[0] ?? (await ctx.newPage());
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); if (!ok) failed++; };

try {
  await page.addInitScript({ path: join(here, '..', 'scripts', 'skip-ads.js') });
  await page.goto(pathToFileURL(join(here, 'fixture.html')).href);

  // Idempotent: a second injection keeps the same instance.
  const same = await page.evaluate(async (src) => { const a = window.__skipAds; (0, eval)(src); return a === window.__skipAds; },
    await (await import('node:fs/promises')).readFile(join(here, '..', 'scripts', 'skip-ads.js'), 'utf8'));
  check('second injection is a no-op', same);

  await page.evaluate(() => window.__skipAds.start());
  await page.waitForTimeout(600);
  const early = await page.evaluate(() => ({ events: [...window.events], muted: document.querySelector('video').muted }));
  check('skip not pressed during countdown', !early.events.includes('skip'));
  check('video ad muted while ad plays', early.muted === true);
  check('cookie banner: reject chosen', early.events.includes('cookie-reject') && !early.events.includes('cookie-accept'));
  check('newsletter closed, not subscribed', early.events.includes('newsletter-close') && !early.events.includes('NL-SUBSCRIBED'));

  await page.waitForTimeout(3000);
  const st = await page.evaluate(() => window.__skipAds.status());
  const events = await page.evaluate(() => window.events);
  const muted = await page.evaluate(() => document.querySelector('video').muted);
  check('skip pressed once clickable', events.filter((e) => e === 'skip').length === 1);
  check('mute restored after the ad', muted === false);
  check('"continue to site" pressed', events.includes('continue'));
  check('ad link never clicked', !events.includes('AD-CLICKED'));
  check('paywall left alone', !events.includes('PAYWALL-CLOSED') && st.overlays.some((o) => o.kind === 'protected'));

  const stopped = await page.evaluate(() => window.__skipAds.stop());
  check('stop() reports not running', stopped.running === false);
  console.log('\ncounts', JSON.stringify(st.counts));
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
