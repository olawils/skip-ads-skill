// Skip Ads - content script. Runs skip-ads.js (loaded just before this file, in the extension's
// isolated world) unless the extension is off or the site is paused, and reports a summary.
(function () {
  'use strict';
  if (!window.__skipAds || window.__skipAdsExt) return;
  window.__skipAdsExt = true;

  // The site the user is on: for iframes (ad frames, players) that is the top page's host.
  function topHost() {
    try {
      const a = location.ancestorOrigins;
      if (a && a.length) return new URL(a[a.length - 1]).hostname;
    } catch (e) {}
    return location.hostname;
  }
  const site = topHost().replace(/^www\./, '');
  const isPaused = (list) => (list || []).some((d) => site === d || site.endsWith('.' + d));

  let last = '';
  function report() {
    if (!chrome.runtime?.id) return;                  // extension reloaded: this copy is orphaned
    const st = window.__skipAds.status();
    const stats = {
      running: st.running, frame: st.frame, url: location.href.slice(0, 200),
      counts: st.counts, adPlaying: st.video.adPlaying, needsClick: st.needsClick.length,
      protected: st.overlays.filter((o) => o.kind === 'protected' || o.kind === 'consent-or-pay').map((o) => o.kind),
    };
    const s = JSON.stringify(stats);
    if (s === last) return;
    last = s;
    chrome.runtime.sendMessage({ type: 'skip-ads-stats', stats }).catch(() => {});
  }

  function apply(s) {
    const on = s.enabled !== false && !isPaused(s.paused);
    if (on) window.__skipAds.start({ cookieChoice: s.cookieChoice || 'reject' });
    else window.__skipAds.stop();
  }

  chrome.storage.local.get(['enabled', 'paused', 'cookieChoice']).then((s) => {
    const go = () => apply(s);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true }); else go();
  });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local') return;
    chrome.storage.local.get(['enabled', 'paused', 'cookieChoice']).then((s) => { window.__skipAds.stop(); apply(s); });
  });
  setInterval(report, 2000);
})();
