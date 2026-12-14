// Skip Ads - service worker. Applies the on/off switch and per-site pauses to the network rules,
// and keeps a small per-tab summary of what the page script did, for the popup.
const DEFAULTS = { enabled: true, paused: [], cookieChoice: 'reject' };
const RULESETS = ['easylist', 'easyprivacy'];
const PAUSE_PRIORITY = 1000000;   // beats every static rule

async function settings() {
  return Object.assign({}, DEFAULTS, await chrome.storage.local.get(Object.keys(DEFAULTS)));
}

async function apply() {
  const s = await settings();
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    s.enabled ? { enableRulesetIds: RULESETS } : { disableRulesetIds: RULESETS });
  // A paused site gets an allowAllRequests rule: nothing is blocked in its tabs (frames included).
  const old = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: old.map((r) => r.id),
    addRules: s.paused.map((site, i) => ({
      id: i + 1, priority: PAUSE_PRIORITY, action: { type: 'allowAllRequests' },
      condition: { requestDomains: [site], resourceTypes: ['main_frame', 'sub_frame'] },
    })),
  });
  await chrome.action.setBadgeBackgroundColor({ color: s.enabled ? '#3b3b3b' : '#9a9a9a' });
}

chrome.runtime.onInstalled.addListener(async () => {
  const s = await chrome.storage.local.get(Object.keys(DEFAULTS));
  await chrome.storage.local.set(Object.assign({}, DEFAULTS, s));
  // Show the number of blocked requests per tab on the toolbar icon (no extra permission needed).
  await chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true });
  await apply();
});
chrome.runtime.onStartup.addListener(apply);
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local') apply(); });

// Per-tab summary from every frame's content script, kept in session storage.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'skip-ads-stats' || !sender.tab) return;
  const key = 'tab:' + sender.tab.id;
  chrome.storage.session.get(key).then((o) => {
    const t = o[key] || { frames: {} };
    t.frames[sender.frameId] = msg.stats;
    return chrome.storage.session.set({ [key]: t });
  });
});
chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove('tab:' + tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.status === 'loading' && info.url) chrome.storage.session.remove('tab:' + tabId); });
