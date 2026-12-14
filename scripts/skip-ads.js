/*!
 * skip-ads.js - injectable helper for browser-driving agents.
 *
 * What it does (only by pressing the site's OWN controls):
 *   - presses "Skip ad" / "Skip ads" on video players once the button is really clickable
 *   - mutes (and optionally speeds up, max 2x) a running video ad, restoring the user's
 *     volume / speed when the ad ends
 *   - closes cookie banners (decline by default), newsletter pop-ups, ad modals and
 *     "continue to site" interstitials
 *
 * What it never does:
 *   - click an ad, an off-site link, or anything that looks like "Learn more / Visit site / Install"
 *   - remove, hide or restyle page elements, block requests, or touch paywalls / login walls /
 *     "please disable your ad blocker" walls (those are reported, not dismissed)
 *   - seek a video ad to its end or fire fake events to fake an impression or completion
 *
 * API (idempotent - injecting the file twice returns the same instance):
 *   window.__skipAds.start(options?)  -> status
 *   window.__skipAds.stop()           -> status (restores muted / playbackRate)
 *   window.__skipAds.status()         -> { running, video, overlays, counts, log, ... }
 *   window.__skipAds.scan()           -> what it would do right now, without acting
 *   window.__skipAds.tick()           -> run one pass now (honours dryRun)
 *
 * MIT licence.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  if (window.__skipAds && window.__skipAds.__version) return; // idempotent

  var VERSION = '1.0.0';

  var DEFAULTS = {
    skipVideoAds: true,        // press "Skip ad" when clickable
    muteVideoAds: true,        // mute while an ad plays, restore afterwards
    speedVideoAds: false,      // opt-in: raise playbackRate while an ad plays
    maxAdSpeed: 2,             // never above what a normal player UI offers
    closeOverlays: true,       // newsletter / ad modals / interstitials
    cookieChoice: 'reject',    // 'reject' | 'accept' | 'close' | 'none'
    dryRun: false,             // detect and log only
    clickMode: 'auto',         // 'auto': element.click(), and if the site ignores synthetic clicks, list the
                               //         target in status().needsClick for a real (trusted) click by the agent
                               // 'report': never click; list every target in status().needsClick
    intervalMs: 1000,          // fallback poll; MutationObserver does most of the work
    debounceMs: 150,
    maxActionsPerMinute: 20,   // safety valve against click loops
    verbose: false             // console.debug every action
  };

  // ---------- word lists --------------------------------------------------------------

  var SKIP_SELECTORS = [
    '.ytp-skip-ad-button', '.ytp-ad-skip-button', '.ytp-ad-skip-button-modern',
    '.ytp-ad-skip-button-slot button', 'button.videoAdUiSkipButton',
    '.vjs-ad-skip', '.jw-skip:not(.jw-skip-disabled)', '[data-testid="skip-ad-button"]'
  ];
  var SKIP_TEXT = /^\s*(skip\s*(this\s*)?ads?|skip\s*ad\s*[›>»]?|ignorer\s+(la\s+)?pub(licité)?s?|werbung\s+überspringen|omitir\s+anuncios?|saltar\s+anuncios?|salta\s+annunci)\s*[›>»▶]*\s*$/i;
  var COUNTDOWN_TEXT = /\d+\s*(s|sec|seconds?)?\s*$|skip\s+in\s+\d|you can skip/i;

  // Player states that mean "an ad is playing right now".
  var AD_PLAYING_SELECTORS = [
    '.html5-video-player.ad-showing', '.html5-video-player.ad-interrupting',
    '.vjs-ad-playing', '.jw-flag-ads', '.videoAdUi', '[data-ad-playing="true"]'
  ];

  var COOKIE_HINT = /cookie|consent|gdpr|ccpa|privacy (choices|settings|preferences)|cmp|onetrust|didomi|cookiebot|usercentrics|quantcast|trustarc|sourcepoint/i;
  var COOKIE_REJECT_SELECTORS = [
    '#onetrust-reject-all-handler', '#didomi-notice-disagree-button',
    '#CybotCookiebotDialogBodyButtonDecline', '.qc-cmp2-summary-buttons button[mode="secondary"]',
    '[data-testid="uc-deny-all-button"]', 'button[aria-label="Reject all"]', '#truste-consent-required'
  ];
  var COOKIE_ACCEPT_SELECTORS = [
    '#onetrust-accept-btn-handler', '#didomi-notice-agree-button',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '.qc-cmp2-summary-buttons button[mode="primary"]',
    '[data-testid="uc-accept-all-button"]', 'button[aria-label="Accept all"]', '#truste-consent-button'
  ];
  var COOKIE_REJECT_TEXT = /^\s*(reject( all)?( cookies)?|decline( all)?( cookies)?|no,? thanks?|no,? thank you|i do not accept|do not accept|disagree|deny( all)?|refuse( all)?|only (necessary|essential)( cookies)?|use necessary cookies only|necessary cookies only|continue without (accepting|agreeing)|tout refuser|alle ablehnen|ablehnen|rechazar todo|rifiuta tutto)\s*$/i;
  var COOKIE_ACCEPT_TEXT = /^\s*(accept( all)?( cookies)?|allow( all)?( cookies)?|agree|i agree|got it|ok(ay)?|tout accepter|alle akzeptieren|aceptar todo|accetta tutto)\s*$/i;

  var CLOSE_TEXT = /^\s*(×|✕|✖|╳|x|close|close (ad|this|window|dialog|popup|pop-up)|dismiss|no,? thanks?|no thank you|not now|maybe later|skip|continue to (site|content|article|page|website)|continue reading|go to (site|content)|proceed to (site|content)|skip this ad|close and continue)\s*[›>»→]*\s*$/i;
  var CLOSE_LABEL = /^\s*(close|dismiss|close (ad|dialog|modal|popup|pop-up|banner|overlay)|schließen|fermer|cerrar|chiudi)\b/i;
  var CLOSE_SELECTORS = [
    '#dismiss-button', '[aria-label="Close ad"]', '.close-button', '.modal-close', '.popup-close',
    '[data-dismiss="modal"]', '[data-testid="close-button"]', '[data-testid="modal-close"]'
  ];

  var OVERLAY_HINT = /modal|popup|pop-up|overlay|interstitial|newsletter|subscribe|signup|sign-up|lightbox|dialog|takeover|welcome|vignette|ad-?wall|exit-?intent/i;

  // Things we report but never dismiss.
  var PROTECTED_TEXT = /(subscribe|subscription|sign in|log in|login|register|create (a|your) (free )?account)\s+(now\s+)?to (continue|keep) (reading|watching|access)|you('ve| have) (reached|read|used) (your|all|the).{0,40}(free|limit|articles)|free articles? (left|remaining)|subscribers? only|already a subscriber|this (article|content) is (for|only for|available to) (subscribers|members)|unlock (this|full) (article|access)|disable your ad ?block|turn off your ad ?block|ad ?blocker (detected|enabled)|whitelist (us|our site)|allow ads on|support us by (disabling|turning off)/i;
  var PROTECTED_CLASS = /paywall|piano|tp-modal|tp-backdrop|regwall|meter(ed)?-?(wall|modal)|subscription-wall|adblock|ad-block-wall|anti-?adblock/i;

  var AD_LINK_HOST = /(^|\.)(doubleclick\.net|googleadservices\.com|googlesyndication\.com|adservice\.google\.[a-z.]+|taboola\.com|outbrain\.com|criteo\.(com|net)|amazon-adsystem\.com|adnxs\.com|adsrvr\.org|moatads\.com|teads\.tv|revcontent\.com|mgid\.com|zemanta\.com)$/i;
  var AD_CTA_TEXT = /^\s*(learn more|visit (site|website|advertiser)|shop now|buy now|install|download|sign up now|get (it|offer|started)|open|play now|order now|book now|apply now|watch now)\b/i;

  // ---------- state -------------------------------------------------------------------

  var opts = Object.assign({}, DEFAULTS);
  var running = false;
  var observer = null;
  var pollTimer = null;
  var debounceTimer = null;
  var clicked = typeof WeakMap !== 'undefined' ? new WeakMap() : null; // el -> last click time
  var actionTimes = [];
  var log = [];
  var counts = { needsClick: 0, skipped: 0, muted: 0, sped: 0, cookie: 0, overlay: 0, interstitial: 0, protectedSeen: 0, blockedUnsafe: 0 };
  var videoState = new Map(); // video -> { muted, volume, rate }
  var lastProtectedNote = 0;
  var lastInput = 0;              // last trusted click / key press (user or agent)
  var firstSeen = typeof WeakMap !== 'undefined' ? new WeakMap() : null; // overlay -> time first seen
  var USER_OPENED_MS = 2500;      // overlays that appear this soon after input were probably opened on purpose
  function onInput(e) { if (e.isTrusted) lastInput = Date.now(); }

  function now() { return Date.now(); }

  function note(type, action, detail) {
    var entry = { t: new Date().toISOString(), type: type, action: action, detail: detail || '' };
    if (window !== window.top) entry.frame = location.hostname;
    log.push(entry);
    if (log.length > 100) log.shift();
    if (opts.verbose && window.console) console.debug('[skip-ads]' + (entry.frame ? ' (frame ' + entry.frame + ')' : ''), type, action, detail || '');
    return entry;
  }

  function budgetOk() {
    var t = now();
    while (actionTimes.length && t - actionTimes[0] > 60000) actionTimes.shift();
    return actionTimes.length < opts.maxActionsPerMinute;
  }

  // ---------- DOM helpers -------------------------------------------------------------

  // querySelectorAll that also walks open shadow roots (Usercentrics and friends).
  function deepQueryAll(selector, root) {
    var out = [];
    var roots = [root || document];
    var seen = 0;
    while (roots.length && seen < 400) {
      var r = roots.shift();
      seen++;
      try { out.push.apply(out, r.querySelectorAll(selector)); } catch (e) { return out; }
      var all = r.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) if (all[i].shadowRoot) roots.push(all[i].shadowRoot);
    }
    return out;
  }

  function textOf(el) {
    var t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > 200 ? t.slice(0, 200) : t;
  }

  function labelOf(el) {
    return (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
  }

  function describe(el) {
    var s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    var c = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    if (c) s += '.' + c;
    var t = textOf(el) || labelOf(el);
    return t ? s + ' "' + t.slice(0, 40) + '"' : s;
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
    for (var n = el; n && n.nodeType === 1; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) {
      var cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.1) return false;
      if (n === document.documentElement) break;
    }
    return true;
  }

  // Really clickable: visible, enabled, and the topmost thing at its centre.
  function isClickable(el) {
    if (!isVisible(el)) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (getComputedStyle(el).pointerEvents === 'none') return false;
    var r = el.getBoundingClientRect();
    var x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
    var y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
    var rootNode = el.getRootNode ? el.getRootNode() : document;
    var hit = (rootNode.elementFromPoint ? rootNode : document).elementFromPoint(x, y);
    if (!hit) return false;
    return hit === el || el.contains(hit) || hit.contains(el);
  }

  function clickableAncestor(el) {
    var n = el;
    for (var i = 0; n && i < 4; i++, n = n.parentElement) {
      var tag = n.tagName;
      if (tag === 'BUTTON' || tag === 'A' || n.getAttribute('role') === 'button' || n.onclick) return n;
    }
    return el;
  }

  // Refuse anything that could be an ad click or a navigation away from the site.
  function unsafeReason(el) {
    var n = el;
    for (var i = 0; n && i < 6; i++, n = n.parentElement) {
      if (n.tagName === 'A' && n.getAttribute('href')) {
        var href = n.getAttribute('href');
        if (!/^(#|javascript:)/i.test(href)) {
          var u;
          try { u = new URL(href, location.href); } catch (e) { return 'bad link'; }
          if (AD_LINK_HOST.test(u.hostname)) return 'ad network link';
          if (u.hostname !== location.hostname && u.hostname.replace(/^www\./, '') !== location.hostname.replace(/^www\./, '')) return 'off-site link';
        }
      }
    }
    var t = textOf(el) || labelOf(el);
    if (AD_CTA_TEXT.test(t)) return 'ad call-to-action text';
    return null;
  }

  function protectedContainer(el) {
    for (var n = el, i = 0; n && n.nodeType === 1 && i < 12; i++, n = n.parentElement) {
      var cls = (typeof n.className === 'string' ? n.className : '') + ' ' + (n.id || '');
      if (PROTECTED_CLASS.test(cls)) return n;
    }
    return null;
  }

  // ---------- acting ------------------------------------------------------------------

  // Sites such as YouTube ignore synthetic (untrusted) clicks. After one failed try per kind of
  // target we stop sending them and hand the target to the agent for a real click instead.
  var syntheticIgnored = {};                     // type -> true once a synthetic click had no effect
  var needTrusted = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  var currentReport = null;

  function centre(el) {
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
  }

  function requestTrusted(el, type, why) {
    if (!currentReport) return;
    var c = centre(el);
    currentReport.needsClick.push({ type: type, why: why, el: describe(el), x: c.x, y: c.y, w: c.w, h: c.h });
  }

  function act(el, type, why, countKey) {
    var bad = unsafeReason(el);
    if (bad) {
      if (!clicked || !clicked.has(el)) { counts.blockedUnsafe++; note(type, 'refused', bad + ': ' + describe(el)); }
      if (clicked) clicked.set(el, now());
      return false;
    }
    if (opts.clickMode === 'report' || syntheticIgnored[type] || (needTrusted && needTrusted.has(el))) {
      requestTrusted(el, type, why);
      return false;
    }
    if (clicked && clicked.has(el) && now() - clicked.get(el) < 2500) return false;
    if (!budgetOk()) { note(type, 'rate-limited', describe(el)); return false; }
    if (opts.dryRun) { note(type, 'would-click', why + ': ' + describe(el)); if (clicked) clicked.set(el, now()); return true; }
    if (clicked) clicked.set(el, now());
    actionTimes.push(now());
    try { el.click(); } catch (e) { note(type, 'click-failed', String(e)); return false; }
    if (countKey) counts[countKey]++;
    note(type, 'clicked', why + ': ' + describe(el));
    // Did the site react? If the control is still there and clickable, it ignored us.
    setTimeout(function () {
      if (!el.isConnected || !isClickable(el)) return;
      syntheticIgnored[type] = true;
      if (needTrusted) needTrusted.add(el);
      if (countKey) counts[countKey]--;
      counts.needsClick++;
      note(type, 'needs-trusted-click', 'site ignored a synthetic click on ' + describe(el) + ' - click it for real (see status().needsClick)');
    }, 1200);
    return true;
  }

  // ---------- 1. video ads ------------------------------------------------------------

  function adPlayers() {
    var found = [];
    AD_PLAYING_SELECTORS.forEach(function (sel) {
      try { document.querySelectorAll(sel).forEach(function (p) { if (found.indexOf(p) < 0) found.push(p); }); } catch (e) {}
    });
    return found;
  }

  function videoFor(player) {
    if (!player) return null;
    var v = player.querySelector('video.html5-main-video') || player.querySelector('video');
    if (!v) { var c = player.closest('.html5-video-player, .video-js, .jwplayer, [class*="player"]'); if (c) v = c.querySelector('video'); }
    return v;
  }

  function findSkipButtons() {
    var out = [];
    SKIP_SELECTORS.forEach(function (sel) { deepQueryAll(sel).forEach(function (el) { if (out.indexOf(el) < 0) out.push(el); }); });
    // Text heuristic, limited to buttons and button-like elements.
    deepQueryAll('button, [role="button"], .ytp-ad-skip-button-container, div[class*="skip"], span[class*="skip"]').forEach(function (el) {
      var t = textOf(el) || labelOf(el);
      if (SKIP_TEXT.test(t) && out.indexOf(el) < 0) out.push(clickableAncestor(el));
    });
    return out.filter(function (el) {
      var t = textOf(el);
      // A countdown ("Skip in 5", "Ad will end in 3") is not clickable yet.
      if (t && !SKIP_TEXT.test(t) && COUNTDOWN_TEXT.test(t)) return false;
      return true;
    });
  }

  function handleVideoAds(report) {
    var players = adPlayers();
    var playing = players.length > 0;
    report.video.adPlaying = playing;

    if (opts.skipVideoAds) {
      findSkipButtons().forEach(function (btn) {
        var ok = isClickable(btn);
        report.video.skipButtons.push({ el: describe(btn), clickable: ok });
        if (ok && report.acting) act(btn, 'video-ad', 'skip button clickable', 'skipped');
      });
    }

    // Mute / speed only while an ad state is positively detected; restore afterwards.
    players.forEach(function (p) {
      var v = videoFor(p);
      if (!v) return;
      report.video.adVideos++;
      if (!report.acting || opts.dryRun) return;
      if (!videoState.has(v)) videoState.set(v, { muted: v.muted, rate: v.playbackRate, player: p });
      if (opts.muteVideoAds && !v.muted) { v.muted = true; counts.muted++; note('video-ad', 'muted', describe(p)); }
      if (opts.speedVideoAds) {
        var target = Math.min(Math.max(1, opts.maxAdSpeed), 2);
        if (v.playbackRate < target) { v.playbackRate = target; counts.sped++; note('video-ad', 'sped-up', target + 'x'); }
      }
    });
    restoreFinishedVideos(players);
  }

  function restoreFinishedVideos(activePlayers) {
    videoState.forEach(function (saved, v) {
      var stillAd = activePlayers.indexOf(saved.player) >= 0 && saved.player.isConnected;
      if (stillAd && running) return;
      try {
        if (v.muted !== saved.muted) v.muted = saved.muted;
        if (v.playbackRate !== saved.rate) v.playbackRate = saved.rate;
      } catch (e) {}
      videoState.delete(v);
      note('video-ad', 'restored', 'muted=' + saved.muted + ' rate=' + saved.rate);
    });
  }

  // ---------- 2. overlays -------------------------------------------------------------

  // A candidate overlay: dialog semantics, or fixed/sticky and big or high-z, or a hinting class.
  function overlayContainers() {
    var set = [];
    function add(el) { if (el && set.indexOf(el) < 0 && isVisible(el)) set.push(el); }
    deepQueryAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]').forEach(add);
    var all = document.body ? document.body.querySelectorAll('div, section, aside, iframe, ins') : [];
    for (var i = 0; i < all.length && i < 6000; i++) {
      var el = all[i];
      var idc = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
      var hinted = COOKIE_HINT.test(idc) || OVERLAY_HINT.test(idc);
      var cs = getComputedStyle(el);
      var r = el.getBoundingClientRect();
      if (hinted) {
        // A class name alone is not enough ("subscribe-button", "thumbnail-overlay"): it must float over the page.
        var floats = cs.position === 'fixed' || cs.position === 'sticky' || (cs.position === 'absolute' && (parseInt(cs.zIndex, 10) || 0) >= 100);
        if (!floats || r.width < 200 || r.height < 40) continue;
      } else {
        if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
        var big = r.width * r.height > innerWidth * innerHeight * 0.25;
        var high = (parseInt(cs.zIndex, 10) || 0) >= 100;
        // Sticky headers and nav bars are not overlays; small fixed bars only count when they talk about cookies.
        if (!(big || (high && r.height > 40 && /\bcookies?\b|consent/i.test((el.innerText || '').slice(0, 1500))))) continue;
      }
      add(el);
    }
    // Consent managers often live in their own iframe (Sourcepoint, TrustArc). Inside such a frame
    // the whole document is the banner.
    if (window !== window.top && document.body && isVisible(document.body) &&
        /\bcookies?\b|consent|personal data|partners/i.test((document.body.innerText || '').slice(0, 4000)) &&
        document.body.querySelector('button, [role="button"]')) add(document.body);
    // Keep outermost containers only.
    return set.filter(function (el) { return !set.some(function (o) { return o !== el && o.contains(el); }); });
  }

  function classify(container) {
    var idc = (container.id || '') + ' ' + (typeof container.className === 'string' ? container.className : '');
    var text = (container.innerText || '').slice(0, 3000);
    if (protectedContainer(container) || PROTECTED_TEXT.test(text) || PROTECTED_CLASS.test(idc)) return 'protected';
    if (COOKIE_HINT.test(idc) || /\bcookies?\b|consent|personal data|partners|legitimate interest/i.test(text)) {
      // "Pay or OK" walls: the only alternative to consenting is a paid subscription. That is the
      // user's decision, so only act when they asked for cookieChoice 'accept'.
      if (/subscribe|subscription|abonn|abo\b|ad-?free|without (ads|advertising)|per month|\/ ?month|€ ?\d|\$ ?\d|£ ?\d/i.test(text)) return 'consent-or-pay';
      return 'cookie';
    }
    if (/continue to (site|content|article|website)|skip this ad|advertisement.{0,40}continue|you will be redirected/i.test(text)) return 'interstitial';
    if (/newsletter|subscribe|sign up|e-?mail address|get (our|the) (latest|best)/i.test(text) || container.querySelector('input[type="email"]')) return 'newsletter';
    if (/\b(advertisement|sponsored|ad)\b/i.test(text) || /\bad(s|vert|-?slot|-?unit|-?modal)?\b|vignette/i.test(idc)) return 'ad-modal';
    return 'modal';
  }

  function candidatesIn(container) {
    return deepQueryAll('button, a, [role="button"], [aria-label], span, div, svg', container).filter(function (el) {
      if (el.tagName === 'DIV' || el.tagName === 'SPAN' || el.tagName === 'svg') {
        // Generic elements only count if they look like a close control.
        var cls = typeof el.className === 'string' ? el.className : '';
        if (!/close|dismiss/i.test(cls) && !CLOSE_LABEL.test(labelOf(el))) return false;
      }
      return true;
    });
  }

  function pickCookieButton(container) {
    if (opts.cookieChoice === 'none') return null;
    var selList = opts.cookieChoice === 'accept' ? COOKIE_ACCEPT_SELECTORS : COOKIE_REJECT_SELECTORS;
    var textRe = opts.cookieChoice === 'accept' ? COOKIE_ACCEPT_TEXT : COOKIE_REJECT_TEXT;
    var els;
    if (opts.cookieChoice !== 'close') {
      for (var i = 0; i < selList.length; i++) {
        els = deepQueryAll(selList[i], container);
        for (var j = 0; j < els.length; j++) if (isClickable(els[j])) return { el: els[j], why: 'cookie ' + opts.cookieChoice + ' (known CMP)' };
      }
      els = candidatesIn(container);
      for (var k = 0; k < els.length; k++) {
        var t = textOf(els[k]) || labelOf(els[k]);
        if (textRe.test(t) && isClickable(els[k])) return { el: els[k], why: 'cookie ' + opts.cookieChoice + ' (text)' };
      }
    }
    var c = pickCloseButton(container);
    if (c) c.why = 'cookie banner close';
    return c;
  }

  function pickCloseButton(container) {
    var els = [];
    CLOSE_SELECTORS.forEach(function (s) { deepQueryAll(s, container).forEach(function (e) { els.push(e); }); });
    els = els.concat(candidatesIn(container));
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var t = textOf(el), l = labelOf(el);
      var cls = typeof el.className === 'string' ? el.className : '';
      var looks = CLOSE_SELECTORS.some(function (s) { try { return el.matches(s); } catch (e) { return false; } }) ||
        (t && CLOSE_TEXT.test(t)) || (l && CLOSE_LABEL.test(l)) || (!t && /(^|[\s_-])(close|dismiss)([\s_-]|$)/i.test(cls));
      if (!looks) continue;
      var target = clickableAncestor(el);
      if (isClickable(target)) return { el: target, why: 'close control' };
    }
    return null;
  }

  // Full-page "welcome" ad interstitials (not an overlay, the whole page is the ad break).
  var CONTINUE_TEXT = /^\s*(continue to (site|content|article|website|page)|skip (this )?ad|go to (site|content|article)|proceed to (site|content))\s*[›>»→]*\s*$/i;
  function handleInterstitialPage(report) {
    if (!document.body) return;
    var els = document.body.querySelectorAll('a, button, [role="button"]');
    for (var i = 0; i < els.length && i < 3000; i++) {
      var el = els[i];
      if (!CONTINUE_TEXT.test(textOf(el) || labelOf(el))) continue;
      if (!isClickable(el) || protectedContainer(el)) continue;
      report.overlays.push({ kind: 'interstitial', el: describe(el), action: 'continue to site' });
      if (report.acting) act(el, 'overlay-interstitial', 'continue-to-site control', 'interstitial');
      return;
    }
  }

  function handleOverlays(report) {
    overlayContainers().forEach(function (c) {
      var kind = classify(c);
      var entry = { kind: kind, el: describe(c), action: 'none' };
      report.overlays.push(entry);
      if (firstSeen && !firstSeen.has(c)) firstSeen.set(c, { t: now(), afterInput: now() - lastInput < USER_OPENED_MS });
      var seen = firstSeen ? firstSeen.get(c) : null;
      if (kind === 'protected') {
        entry.action = 'left alone (paywall / login / anti-adblock wall)';
        if (now() - lastProtectedNote > 30000) { counts.protectedSeen++; note('overlay', 'protected', describe(c)); lastProtectedNote = now(); }
        return;
      }
      if (kind === 'modal') { entry.action = 'left alone (ordinary dialog, not an ad)'; return; }
      if (kind !== 'cookie' && kind !== 'consent-or-pay' && seen && seen.afterInput) { entry.action = 'left alone (opened right after a click / key press)'; return; }
      if (kind === 'consent-or-pay' && opts.cookieChoice !== 'accept') { entry.action = 'left alone (consent-or-pay wall: ask the user, or use cookieChoice "accept")'; return; }
      var pick = null;
      if (kind === 'cookie' || kind === 'consent-or-pay') pick = pickCookieButton(c);
      else if (opts.closeOverlays) pick = pickCloseButton(c);
      if (!pick) { entry.action = 'no safe close control found'; return; }
      entry.action = pick.why + ' -> ' + describe(pick.el);
      if (report.acting) act(pick.el, 'overlay-' + kind, pick.why, kind === 'cookie' ? 'cookie' : kind === 'interstitial' ? 'interstitial' : 'overlay');
    });
  }

  // ---------- 3. inside ad iframes (e.g. full-screen vignettes) -----------------------

  // Only runs when this frame itself is served by an ad network; presses its own close control.
  function handleAdFrame(report) {
    if (window === window.top || !AD_LINK_HOST.test(location.hostname)) return;
    var sels = ['#dismiss-button', '[aria-label="Close ad"]', '[aria-label="Close"]'];
    for (var i = 0; i < sels.length; i++) {
      var els = deepQueryAll(sels[i]);
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        if (!isClickable(el)) continue;
        report.overlays.push({ kind: 'ad-frame', el: describe(el), action: 'close ad frame' });
        // In an ad frame every link is an ad, so only a button-like close control without href is pressed.
        if (el.closest('a[href]')) continue;
        if (report.acting && !opts.dryRun && budgetOk()) {
          if (clicked && clicked.has(el) && now() - clicked.get(el) < 2500) return;
          if (clicked) clicked.set(el, now());
          actionTimes.push(now());
          el.click(); counts.overlay++; note('overlay-ad-frame', 'clicked', describe(el));
        }
        return;
      }
    }
  }

  // Targets waiting for a real click, without clicking anything.
  function pendingTrusted() {
    var saved = opts.dryRun; opts.dryRun = true;
    var savedLog = log.length, savedClicked = [];
    var r = { acting: true, video: { adPlaying: false, adVideos: 0, skipButtons: [] }, overlays: [], needsClick: [] };
    currentReport = r;
    var realAct = act;
    act = function (el, type, why) {
      if (unsafeReason(el)) return false;
      if (opts.clickMode === 'report' || syntheticIgnored[type] || (needTrusted && needTrusted.has(el))) requestTrusted(el, type, why);
      return false;
    };
    try { handleVideoAds(r); handleOverlays(r); handleInterstitialPage(r); } catch (e) {}
    act = realAct; opts.dryRun = saved; currentReport = null;
    log.length = savedLog;
    return r.needsClick;
  }

  // ---------- loop --------------------------------------------------------------------

  function pass(acting) {
    var report = { acting: acting, video: { adPlaying: false, adVideos: 0, skipButtons: [] }, overlays: [], needsClick: [] };
    if (!document.documentElement) return report;
    currentReport = report;
    try { handleVideoAds(report); } catch (e) { note('error', 'video', String(e)); }
    try { if (opts.closeOverlays || opts.cookieChoice !== 'none') handleOverlays(report); } catch (e) { note('error', 'overlay', String(e)); }
    try { if (opts.closeOverlays) handleInterstitialPage(report); } catch (e) { note('error', 'interstitial', String(e)); }
    try { if (opts.closeOverlays) handleAdFrame(report); } catch (e) { note('error', 'ad-frame', String(e)); }
    currentReport = null;
    delete report.acting;
    return report;
  }

  function schedule() {
    if (!running || debounceTimer) return;
    debounceTimer = setTimeout(function () { debounceTimer = null; if (running) pass(true); }, opts.debounceMs);
  }

  function start(options) {
    if (options && typeof options === 'object') Object.keys(options).forEach(function (k) { if (k in DEFAULTS) opts[k] = options[k]; });
    if (running) return status();
    running = true;
    window.addEventListener('pointerdown', onInput, true);
    window.addEventListener('keydown', onInput, true);
    observer = new MutationObserver(schedule);
    observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-hidden', 'open'] });
    pollTimer = setInterval(function () { if (running) pass(true); }, Math.max(250, opts.intervalMs));
    note('control', 'started', JSON.stringify(opts));
    schedule();
    return status();
  }

  function stop() {
    if (observer) observer.disconnect();
    if (pollTimer) clearInterval(pollTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    observer = pollTimer = debounceTimer = null;
    window.removeEventListener('pointerdown', onInput, true);
    window.removeEventListener('keydown', onInput, true);
    var was = running;
    running = false;
    restoreFinishedVideos([]);
    if (was) note('control', 'stopped');
    return status();
  }

  function status() {
    var snap = pass(false);
    snap.needsClick = pendingTrusted();
    return {
      version: VERSION,
      running: running,
      url: location.href,
      frame: window === window.top ? 'top' : 'iframe',
      options: Object.assign({}, opts),
      video: snap.video,
      needsClick: snap.needsClick,   // [{type, why, el, x, y}] viewport CSS px: click these for real
      overlays: snap.overlays,
      counts: Object.assign({}, counts),
      log: log.slice(-20)
    };
  }

  window.__skipAds = {
    __version: VERSION,
    start: start,
    stop: stop,
    status: status,
    scan: function () { return pass(false); },
    tick: function () { return pass(true); },
    defaults: Object.assign({}, DEFAULTS)
  };

  var cfg = window.__skipAdsConfig;
  if (cfg && cfg.autoStart) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { start(cfg); });
    else start(cfg);
  }
})();
