// Skip Ads - popup.
const $ = (id) => document.getElementById(id);

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let site = '';
  try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol)) site = u.hostname.replace(/^www\./, ''); } catch (e) {}
  $('site').textContent = site || 'this page';
  if (!site) $('pause').disabled = true;

  const s = Object.assign({ enabled: true, paused: [], cookieChoice: 'reject' },
    await chrome.storage.local.get(['enabled', 'paused', 'cookieChoice']));
  $('enabled').checked = s.enabled;
  $('pause').checked = !!site && s.paused.includes(site);
  $('cookie').value = s.cookieChoice;

  $('enabled').onchange = () => chrome.storage.local.set({ enabled: $('enabled').checked });
  $('cookie').onchange = () => chrome.storage.local.set({ cookieChoice: $('cookie').value });
  $('pause').onchange = async () => {
    const cur = (await chrome.storage.local.get('paused')).paused || [];
    const next = $('pause').checked ? [...new Set([...cur, site])] : cur.filter((d) => d !== site);
    await chrome.storage.local.set({ paused: next });
    chrome.tabs.reload(tab.id);
  };

  // Blocked requests on this tab. Opening the popup grants activeTab, which allows getMatchedRules.
  // Exception (allow) rules come first in each ruleset, ids 1..allowRules (see rules/sources.json).
  try {
    const meta = await (await fetch(chrome.runtime.getURL('rules/sources.json'))).json();
    const m = await chrome.declarativeNetRequest.getMatchedRules({ tabId: tab.id });
    $('blocked').textContent = m.rulesMatchedInfo.filter((r) => meta[r.rule.rulesetId] && r.rule.ruleId > meta[r.rule.rulesetId].allowRules).length;
  } catch (e) {
    $('blocked').textContent = '?';
  }

  // What the page script did, summed over all frames of the tab.
  const o = await chrome.storage.session.get('tab:' + tab.id);
  const frames = Object.values((o['tab:' + tab.id] || {}).frames || {});
  const sum = (k) => frames.reduce((n, f) => n + ((f.counts || {})[k] || 0), 0);
  const parts = [];
  if (sum('skipped')) parts.push(sum('skipped') + ' ad(s) skipped');
  if (sum('muted')) parts.push(sum('muted') + ' ad(s) muted');
  if (sum('cookie')) parts.push(sum('cookie') + ' cookie banner(s) handled');
  const closed = sum('overlay') + sum('interstitial');
  if (closed) parts.push(closed + ' pop-up(s) closed');
  $('page').textContent = parts.length ? parts.join(', ') + '.' : 'Nothing skipped or closed on this page yet.';
  const hints = [];
  if (frames.some((f) => f.needsClick)) hints.push('A Skip button is waiting: this site ignores automatic clicks, so press Skip yourself. The ad stays muted until then.');
  if (frames.some((f) => (f.protected || []).length)) hints.push('A paywall, consent-or-pay or ad-blocker wall is shown. Skip Ads leaves those to you.');
  if (hints.length) { $('hint').hidden = false; $('hint').textContent = hints.join(' '); }
})();
