#!/usr/bin/env node
// Loads extension/ into a throwaway, headless Chromium profile and visits real sites.
// For each: counts requests the extension blocked (net::ERR_BLOCKED_BY_CLIENT), checks the page still
// renders, and reads what the content script did. Also checks the per-site pause and the off switch.
//   npx playwright-core install chromium     (branded Chrome ignores --load-extension)
//   node tests/run-extension-test.mjs [url ...] [--seconds 20] [--shots dir]
import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const EXT = join(here, '..', 'extension');
const args = process.argv.slice(2);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const seconds = Number(val('--seconds', 20));
const shots = val('--shots', null);
const urls = args.filter((a) => /^https?:/.test(a));
if (!urls.length) urls.push('https://www.theguardian.com/international', 'https://edition.cnn.com/', 'https://www.independent.co.uk/', 'https://www.lemonde.fr/');

const profile = mkdtempSync(join(tmpdir(), 'skip-ads-ext-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--autoplay-policy=no-user-gesture-required'],
});
let sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
const inSW = (fn, arg) => sw.evaluate(fn, arg);
await new Promise((r) => setTimeout(r, 1500));
const rs = await inSW(async () => ({ enabled: await chrome.declarativeNetRequest.getEnabledRulesets(), available: await chrome.declarativeNetRequest.getAvailableStaticRuleCount() }));
console.log('extension loaded; enabled rulesets:', rs.enabled.join(', '), '| static rules still available:', rs.available);

async function visit(url, label) {
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  const ua = await page.evaluate(() => navigator.userAgent);
  await cdp.send('Network.setUserAgentOverride', { userAgent: ua.replace('HeadlessChrome', 'Chrome') });
  const blocked = new Map();
  let total = 0;
  page.on('request', () => total++);
  page.on('requestfailed', (r) => {
    if (r.failure()?.errorText !== 'net::ERR_BLOCKED_BY_CLIENT') return;
    const h = new URL(r.url()).hostname; blocked.set(h, (blocked.get(h) || 0) + 1);
  });
  let err = null;
  try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (e) { err = e.message.split('\n')[0]; }
  await page.waitForTimeout(seconds * 1000);
  const health = await page.evaluate(() => ({ title: document.title.slice(0, 60), text: document.body ? document.body.innerText.length : 0, videos: document.querySelectorAll('video').length })).catch(() => ({}));
  // Content scripts report per frame to session storage, keyed by tab; find this page's tab by its top frame URL.
  const stats = await inSW(async (u) => {
    const all = await chrome.storage.session.get(null);
    const key = Object.keys(all).find((k) => Object.values(all[k].frames || {}).some((f) => f.frame === 'top' && u.startsWith(f.url.slice(0, 40))));
    if (!key) return null;
    const frames = Object.values(all[key].frames);
    const sum = {};
    for (const f of frames) for (const [k, v] of Object.entries(f.counts || {})) if (v) sum[k] = (sum[k] || 0) + v;
    return { badge: await chrome.action.getBadgeText({ tabId: Number(key.slice(4)) }), counts: sum, needsClick: frames.some((f) => f.needsClick), adPlaying: frames.some((f) => f.adPlaying), protected: frames.flatMap((f) => f.protected || []) };
  }, page.url());
  if (shots) await page.screenshot({ path: join(shots, `ext_${label}.png`) }).catch(() => {});
  const top = [...blocked.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([h, n]) => `${h}(${n})`).join(' ');
  const nBlocked = [...blocked.values()].reduce((a, b) => a + b, 0);
  console.log(`\n[${label}] ${url}${err ? '  LOAD ERROR: ' + err : ''}`);
  console.log(`  requests ${total}, blocked ${nBlocked}; top blocked: ${top || '-'}`);
  console.log(`  page: "${health.title}" text=${health.text} chars, videos=${health.videos}`);
  if (stats) console.log(`  badge=${stats.badge} content-script: ${JSON.stringify(stats.counts)} adPlaying=${stats.adPlaying} needsClick=${stats.needsClick} protected=${stats.protected.join(',') || '-'}`);
  await page.close();
  return nBlocked;
}

try {
  for (const [i, u] of urls.entries()) await visit(u, 'site' + (i + 1) + '-' + new URL(u).hostname.replace(/^www\./, ''));
  // Per-site pause: the first site must load with nothing blocked.
  const site = new URL(urls[0]).hostname.replace(/^www\./, '');
  await inSW((s) => chrome.storage.local.set({ paused: [s] }), site);
  await new Promise((r) => setTimeout(r, 1000));
  const paused = await visit(urls[0], 'paused-' + site);
  console.log(paused === 0 ? `\nPASS pause on ${site}: nothing blocked` : `\nFAIL pause on ${site}: ${paused} blocked`);
  await inSW(() => chrome.storage.local.set({ paused: [], enabled: false }));
  await new Promise((r) => setTimeout(r, 1000));
  const off = await visit(urls[0], 'off');
  console.log(off === 0 ? 'PASS off switch: nothing blocked' : `FAIL off switch: ${off} blocked`);
  await inSW(() => chrome.storage.local.set({ enabled: true }));
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
