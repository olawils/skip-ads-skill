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

  var VERSION = '1.1.0';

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

  // Skip buttons. Vendor selectors first; the text heuristic below catches the rest.
  var SKIP_SELECTORS = [
    // YouTube
    '.ytp-skip-ad-button', '.ytp-ad-skip-button', '.ytp-ad-skip-button-modern', '.ytp-ad-skip-button-slot button',
    // Google IMA SDK (its ad UI usually lives in an imasdk.googleapis.com iframe)
    '.videoAdUiSkipButton', 'button.videoAdUiSkipButton', '.videoAdUiSkipContainer button', '.videoAdUiSkipWidgetV2 button',
    // video.js (contrib-ads / videojs-ima / Brightcove / Vimeo OTT)
    '.vjs-ad-skip', '.vjs-skip-button', '.vast-skip-button', '.bc-skip-ad',
    // JW Player: .jw-skip shows the countdown, .jw-skippable is set once it can be pressed
    '.jw-skip.jw-skippable', '.jw-skip:not(.jw-skip-disabled) .jw-skip-icon',
    // Kaltura playkit, Dailymotion, Facebook / X web players and others
    '.playkit-ad-skip-button', '.playkit-skip-ad', '[data-testid="skip-ad-button"]', '[data-testid="ad-skip-button"]',
    '[class*="skip-ad-button"]', '[class*="skipAdButton"]', '[class*="ad-skip-button"]', '[aria-label*="skip ad" i]'
  ];
  // "Skip ad(s)" in en, fr, de, es, pt (+ it).
  var SKIP_TEXT = /^\s*(skip(\s+this)?(\s+ads?)?|skip\s+ads?\s*now|ignorer(\s+la)?(\s+pub(licité)?s?|\s+l'annonce|\s+les\s+annonces)?|passer(\s+l'annonce|\s+la\s+pub(licité)?)?|werbung\s+überspringen|anzeigen?\s+überspringen|überspringen|omitir(\s+anuncios?)?|saltar(\s+anuncios?)?|pular(\s+anúncios?)?|ignorar\s+anúncios?|salta(\s+annunci)?)\s*[›>»▶⏭]*\s*$/i;
  // Countdowns: "Skip in 5", "Skip ad in 5", "You can skip this ad in 3", "Vous pouvez ignorer... dans 5", ...
  var COUNTDOWN_TEXT = /\b(skip(\s+ads?)?\s+in\s+\d|you can skip|ad will end in|ignorer dans|passer dans|vous pouvez ignorer|überspringen in|in \d+ (s|sek)|omitir en|saltar en|pular em|pode pular|puede omitir)|\d+\s*(s|sec|seconds?|secondes?|sekunden|segundos?)?\s*$/i;
  // "Close ad" controls on overlay / sticky / in-video ads.
  var CLOSE_AD_TEXT = /^\s*(close\s+(this\s+)?ad(vertisement)?|hide\s+ad|fermer(\s+la)?\s+(pub(licité)?|annonce)|anzeige\s+schließen|werbung\s+schließen|cerrar\s+(el\s+)?anuncio|fechar\s+(o\s+)?anúncio)\s*[×✕]?\s*$/i;
  // In-player ad labels: "Ad", "Ad · 0:12", "Ad 1 of 2", "Publicité", "Anzeige", "Anuncio", "Anúncio", ...
  var AD_LABEL_TEXT = /^\s*(ad|ads|advertisement|sponsored|publicité|pub|annonce|werbung|anzeige|anuncio|publicidad|anúncio|publicidade|patrocinado)\s*(([·•:|\-–]\s*)?\(?\d{1,2}:\d{2}\)?|\d+\s*(of|sur|von|de)\s*\d+(\s*[·•]\s*\d{1,2}:\d{2})?|[·•]\s*.{0,30})?\s*$/i;

  // Player states that mean "an ad is playing right now". Each entry: selector (+ optional site).
  var AD_PLAYING = [
    { sel: '.html5-video-player.ad-showing' }, { sel: '.html5-video-player.ad-interrupting' },  // YouTube
    { sel: '.vjs-ad-playing' }, { sel: '.vjs-ima-ad-playing' },                    // video.js, Brightcove, Vimeo OTT
    { sel: '.jw-flag-ads' }, { sel: '.jw-flag-ads-vpaid' },                        // JW Player
    { sel: '.ima-ad-container', needsVideo: true }, { sel: '[id$="ima-ad-container"]', needsVideo: true }, // IMA in-page
    { sel: '.videoAdUi' },                                                          // IMA iframe UI
    { sel: '.playkit-ad-break' }, { sel: '.playkit-player.playkit-ad-break' },     // Kaltura
    { sel: '[data-a-target="video-ad-label"]' }, { sel: '[data-a-target="video-ad-countdown"]' }, // Twitch
    { sel: '[data-testid="context-item-info-ad-subtitle"]', media: true },         // Spotify Web (audio)
    { sel: '[data-testid="now-playing-widget"][aria-label*="Advertisement" i]', media: true },
    { sel: '[data-ad-playing="true"]' }, { sel: '[data-adplaying="true"]' }
  ];

  var COOKIE_HINT = /cookie|consent|gdpr|ccpa|privacy (choices|settings|preferences)|\bcmp\b|onetrust|didomi|cookiebot|cybot|usercentrics|quantcast|qc-cmp|trustarc|truste|sourcepoint|sp_message|osano|fc-consent|iubenda|cmplz|\bcky-|cookieyes|klaro|ketch/i;
  var COOKIE_REJECT_SELECTORS = [
    '#onetrust-reject-all-handler', '.ot-pc-refuse-all-handler',                                    // OneTrust
    '#didomi-notice-disagree-button', '.didomi-continue-without-agreeing',                          // Didomi
    '#CybotCookiebotDialogBodyButtonDecline', '#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll', // Cookiebot
    '.qc-cmp2-summary-buttons button[mode="secondary"]', '.qc-cmp2-footer button[mode="secondary"]', // Quantcast
    '[data-testid="uc-deny-all-button"]', 'button[data-action-type="deny"]', '#deny',               // Usercentrics
    'button.sp_choice_type_REJECT_ALL', 'button.sp_choice_type_13', 'button[title="Reject All" i]', 'button[title="Reject" i]', // Sourcepoint
    '.osano-cm-denyAll', '.osano-cm-button--type_denyAll', '.osano-cm-deny',                       // Osano
    '#truste-consent-required', '.truste-button2',                                                  // TrustArc
    '.fc-cta-do-not-consent',                                                                       // Google Funding Choices
    '.iubenda-cs-reject-btn', '.cmplz-deny', '.cky-btn-reject', '.cm-btn-decline',                 // Iubenda, Complianz, CookieYes, Klaro
    'button[aria-label="Reject all" i]', 'button[aria-label="Decline all" i]'
  ];
  var COOKIE_ACCEPT_SELECTORS = [
    '#onetrust-accept-btn-handler', '#didomi-notice-agree-button',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#CybotCookiebotDialogBodyButtonAccept',
    '.qc-cmp2-summary-buttons button[mode="primary"]', '[data-testid="uc-accept-all-button"]', 'button[data-action-type="accept"]',
    'button.sp_choice_type_11', 'button[title="Accept All" i]', 'button[title="Accept" i]',
    '.osano-cm-accept-all', '.osano-cm-accept', '#truste-consent-button', '.fc-cta-consent',
    '.iubenda-cs-accept-btn', '.cmplz-accept', '.cky-btn-accept', '.cm-btn-accept-all',
    'button[aria-label="Accept all" i]'
  ];
  var COOKIE_REJECT_TEXT = /^\s*(reject( all)?( cookies)?|decline( all)?( cookies)?|no,? thanks?|no,? thank you|i do not accept|do not accept|disagree( and close)?|deny( all)?|refuse( all)?|only (necessary|essential|required)( cookies)?|(use )?(strictly )?necessary cookies only|required (cookies )?only|continue without (accepting|agreeing|consent)|tout refuser|refuser( tout| et fermer)?|continuer sans accepter|alle ablehnen|ablehnen|nur (notwendige|erforderliche|essenzielle)( cookies)?|rechazar( todo| todas)?( las cookies)?|continuar sin aceptar|rejeitar( tudo| todos)?|recusar( tudo| todos)?|rifiuta( tutto)?)\s*$/i;
  var COOKIE_ACCEPT_TEXT = /^\s*(accept( all)?( cookies)?|allow( all)?( cookies)?|agree|i agree|got it|ok(ay)?|tout accepter|accepter( et fermer)?|alle akzeptieren|akzeptieren|aceptar( todo| todas)?|aceitar( tudo| todos)?|accetta( tutto)?)\s*$/i;

  var CLOSE_TEXT = /^\s*(×|✕|✖|╳|x|close|close (ad|this|window|dialog|popup|pop-up)|dismiss|no,? thanks?|no thank you|not now|maybe later|skip|continue to (site|content|article|page|website)|continue reading|go to (site|content)|proceed to (site|content)|skip this ad|close and continue|fermer|schließen|cerrar|fechar|chiudi|non merci|nein danke|no gracias|não, obrigado)\s*[›>»→]*\s*$/i;
  var CLOSE_LABEL = /^\s*(close|dismiss|hide|close (ad|dialog|modal|popup|pop-up|banner|overlay)|schließen|fermer|cerrar|fechar|chiudi)\b/i;
  var CLOSE_SELECTORS = [
    '#dismiss-button', '[aria-label*="close ad" i]', '[aria-label="Close ad"]', '.close-button', '.modal-close', '.popup-close',
    '.adhesion-close', '[class*="adhesion"] [class*="close"]', '[class*="sticky-ad"] [class*="close"]', '[class*="anchor-ad"] [class*="close"]',
    '[data-dismiss="modal"]', '[data-testid="close-button"]', '[data-testid="modal-close"]'
  ];

  var OVERLAY_HINT = /modal|popup|pop-up|overlay|interstitial|newsletter|subscribe|signup|sign-up|lightbox|dialog|takeover|welcome|vignette|ad-?wall|exit-?intent/i;
  var STICKY_AD_HINT = /adhesion|anchor-?ad|ad-?anchor|sticky-?ad|ad-?sticky|stickyad|bottom-?ad\b|footer-?ad\b|ad-?footer|sticky-?footer-?ad|ad-?rail-?sticky|bottom_adhesion/i;
  var NOTIFY_HINT = /onesignal|pushengage|izooto|iz-optin|cleverpush|webpushr|pushcrew|push-?(notification|prompt|optin)|notification-?(prompt|optin|permission)|web-?push/i;
  var NOTIFY_TEXT = /(allow|enable|turn on|get|receive|subscribe to) (push |browser |breaking news )?(notifications|alerts)|notify me|never miss (a|an|the)|notifications? (push|web)|activer les notifications|benachrichtigungen (aktivieren|erhalten)|activar (las )?notificaciones|ativar (as )?notificações/i;
  var NOTIFY_DISMISS_TEXT = /^\s*(no,? thanks?|not now|later|maybe later|don'?t allow|block|no|never|non merci|plus tard|pas maintenant|nein danke|später|nicht jetzt|ahora no|más tarde|no gracias|agora não|mais tarde|não, obrigado)\s*$/i;
  var NOTIFY_DISMISS_SELECTORS = ['#onesignal-slidedown-cancel-button', '#onesignal-popover-cancel-button', '.cleverpush-confirm-btn-deny', '#webpushr-deny-button', '.iz-optin-btn-deny', '[class*="pushengage"] [class*="deny"]', '[class*="pushengage"] [class*="close"]'];
  var APP_HINT = /smart-?banner|app-?banner|app-?install|open-?in-?app|download-?app|get-?the-?app|app-?promo|branch-?banner|branch-journeys/i;
  var APP_TEXT = /(open|get|download|use|continue|read|watch) (in|on|the) (our )?app|install (our|the) app|(better|faster) (in|on|with) the app|app (is|works) better|téléchargez l'app|in der app (öffnen|lesen)|abrir en la app|abrir no app/i;
  var APP_DISMISS_TEXT = /^\s*(not now|continue (in|on|with|to) (the )?(browser|web|website|mobile site|mobile web|site)|stay on (the )?(web|browser|site|website)|use (the )?(web|website|browser|mobile site)|no thanks|close|×|✕|x|continuer (sur|dans) le (navigateur|site)|im browser (bleiben|fortfahren)|weiter im browser|continuar en el navegador|continuar no navegador)\s*$/i;

  // Things we report but never dismiss.
  var PROTECTED_TEXT = /(subscribe|subscription|sign in|log in|login|register|create (a|your) (free )?account)\s+(now\s+)?to (continue|keep) (reading|watching|access)|you('ve| have) (reached|read|used) (your|all|the).{0,40}(free|limit|articles)|free articles? (left|remaining)|subscribers? only|already a subscriber|this (article|content) is (for|only for|available to) (subscribers|members)|unlock (this|full) (article|access)|disable your ad ?block|turn off your ad ?block|ad ?blocker (detected|enabled)|whitelist (us|our site)|allow ads on|support us by (disabling|turning off)|désactivez votre bloqueur|adblocker (deaktivieren|ausschalten)|desactiva tu bloqueador|desative o bloqueador/i;
  var PROTECTED_CLASS = /paywall|piano|tp-modal|tp-backdrop|regwall|meter(ed)?-?(wall|modal)|subscription-wall|adblock|ad-block-wall|anti-?adblock|fc-ab-root|admiral/i;

  var AD_LINK_HOST = /(^|\.)(doubleclick\.net|googleadservices\.com|googlesyndication\.com|adservice\.google\.[a-z.]+|safeframe\.googlesyndication\.com|taboola\.com|outbrain\.com|criteo\.(com|net)|amazon-adsystem\.com|adnxs\.com|adsrvr\.org|moatads\.com|teads\.tv|revcontent\.com|mgid\.com|zemanta\.com|imasdk\.googleapis\.com)$/i;
  var AD_CTA_TEXT = /^\s*(learn more|visit (site|website|advertiser)|shop now|buy now|install|download|sign up now|get (it|offer|started|the app)|open( app| in app)?|play now|order now|book now|apply now|watch now|en savoir plus|mehr erfahren|más información|saiba mais|visiter le site|jetzt kaufen|comprar)\b/i;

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

  // Returns [{ player, videos[] , why }] for every ad that is playing now.
  function adPlayers() {
    var found = [];
    function push(player, why, media) {
      if (!player || found.some(function (f) { return f.player === player; })) return;
      found.push({ player: player, why: why, videos: mediaFor(player, media) });
    }
    AD_PLAYING.forEach(function (d) {
      var els;
      try { els = document.querySelectorAll(d.sel); } catch (e) { return; }
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (!isVisible(el)) continue;
        if (d.needsVideo && !el.querySelector('video')) continue;
        push(el, d.sel, d.media);
      }
    });
    genericAdLabels().forEach(function (g) { push(g.player, 'ad label "' + g.text + '"'); });
    // Raw IMA SDK: its ad UI is a cross-origin imasdk.googleapis.com iframe next to the <video> it plays the ad in.
    var imaFrames = document.querySelectorAll('iframe[src*="imasdk.googleapis.com"]');
    for (var f = 0; f < imaFrames.length; f++) {
      var fr = imaFrames[f];
      if (fr.getBoundingClientRect().width < 100 || !isVisible(fr) || !fr.parentElement) continue;
      var playing = Array.prototype.filter.call(fr.parentElement.querySelectorAll('video'), function (v) { return !v.paused && !v.ended && v.currentSrc; });
      if (!playing.length || found.some(function (x) { return x.player === fr.parentElement; })) continue;
      found.push({ player: fr.parentElement, why: 'IMA SDK ad', videos: playing });
    }
    return found;
  }

  function playerOf(el) {
    return el.closest('.html5-video-player, .video-js, .jwplayer, .playkit-player, .video-player, [data-a-target="video-player"], [class*="player" i], [class*="Player"]') || el.parentElement;
  }

  // The media elements that belong to an ad state. Twitch and IMA can use a second <video>, so all
  // videos in the player are included. Spotify has no player box: use the page's media elements.
  function mediaFor(el, pageMedia) {
    if (pageMedia) return Array.prototype.slice.call(document.querySelectorAll('video, audio'));
    if (el.tagName === 'VIDEO') return [el];
    var own = el.querySelectorAll('video');
    if (own.length) return Array.prototype.slice.call(own);
    var p = playerOf(el);
    for (var i = 0; p && i < 4; i++, p = p.parentElement) {
      var v = p.querySelectorAll('video');
      if (v.length) return Array.prototype.slice.call(v);
    }
    return [];
  }

  // Generic detector: a small visible label such as "Ad · 0:12", "Skip in 5" or "Anzeige" that sits on top of
  // a visible video. Requiring the overlap keeps "Ad" labels in article text from counting.
  function genericAdLabels() {
    var out = [];
    var vids = document.querySelectorAll('video');
    for (var i = 0; i < vids.length && i < 10; i++) {
      var v = vids[i];
      var vr = v.getBoundingClientRect();
      if (vr.width < 200 || vr.height < 100 || !isVisible(v)) continue;
      var box = v;
      for (var k = 0; k < 3 && box.parentElement && box.parentElement !== document.body; k++) box = box.parentElement;
      var cands = box.querySelectorAll('span, div, p, button, [aria-label]');
      for (var j = 0; j < cands.length && j < 600; j++) {
        var c = cands[j];
        if (c.children.length > 3) continue;
        var t = textOf(c), l = labelOf(c);
        var hit = (t && t.length < 40 && (AD_LABEL_TEXT.test(t) || (COUNTDOWN_TEXT.test(t) && /skip|ignorer|passer|überspringen|omitir|saltar|pular/i.test(t)))) ||
                  (l && l.length < 40 && AD_LABEL_TEXT.test(l));
        if (!hit) continue;
        var r = c.getBoundingClientRect();
        if (r.width < 4 || r.width * r.height > vr.width * vr.height * 0.25) continue;
        var overlaps = r.left < vr.right && r.right > vr.left && r.top < vr.bottom && r.bottom > vr.top;
        if (!overlaps || !isVisible(c)) continue;
        // When videos are stacked (an ad video over the content video), the label belongs to the top one.
        var stack = document.elementsFromPoint ? document.elementsFromPoint(Math.max(r.left + 1, vr.left + 1), Math.max(r.top + 1, vr.top + 1)) : [];
        var topVideo = null;
        for (var q = 0; q < stack.length; q++) if (stack[q].tagName === 'VIDEO') { topVideo = stack[q]; break; }
        if (topVideo && topVideo !== v) continue;
        out.push({ player: playerOf(v) || v, text: (t || l).slice(0, 30) });
        break;
      }
    }
    return out;
  }

  function findSkipButtons() {
    var out = [];
    function add(el) { if (el && out.indexOf(el) < 0) out.push(el); }
    SKIP_SELECTORS.forEach(function (sel) { deepQueryAll(sel).forEach(add); });
    // Text / aria-label heuristic, limited to buttons and button-like elements.
    deepQueryAll('button, [role="button"], .ytp-ad-skip-button-container, div[class*="skip" i], span[class*="skip" i], [aria-label]').forEach(function (el) {
      var t = textOf(el), l = labelOf(el);
      if ((t && t.length < 40 && SKIP_TEXT.test(t)) || (!t && l && SKIP_TEXT.test(l))) {
        // A bare "Skip" / "Überspringen" also appears in intros and onboarding; only take it near a video ad.
        if (/^\s*(skip|überspringen|omitir|saltar|pular|passer|ignorer|salta)\s*[›>»▶⏭]*\s*$/i.test(t || l) && !nearAdVideo(el)) return;
        add(clickableAncestor(el));
      }
    });
    return out.filter(function (el) {
      var t = textOf(el);
      // A countdown ("Skip in 5", "Ad will end in 3") is not clickable yet.
      if (t && !SKIP_TEXT.test(t) && COUNTDOWN_TEXT.test(t)) return false;
      return true;
    });
  }

  function nearAdVideo(el) {
    if (window !== window.top && AD_LINK_HOST.test(location.hostname)) return true;   // IMA iframe
    // On top of a visible video?
    var r = el.getBoundingClientRect();
    var vids = document.querySelectorAll('video');
    for (var k = 0; k < vids.length; k++) {
      var vr = vids[k].getBoundingClientRect();
      if (vr.width > 100 && r.left < vr.right && r.right > vr.left && r.top < vr.bottom && r.bottom > vr.top) return true;
    }
    var p = el;
    for (var i = 0; p && i < 5; i++, p = p.parentElement) {
      var idc = (p.id || '') + ' ' + (typeof p.className === 'string' ? p.className : '');
      if (/(^|[\s_-])(ad|ads|advert\w*|ima|vast|preroll|midroll)([\s_-]|$)/i.test(idc)) return true;
    }
    return false;
  }

  // "Close ad" controls (IMA overlay ads, in-video banners, sticky ads).
  function findCloseAdButtons() {
    var out = [];
    deepQueryAll('button, [role="button"], [aria-label], a, div[class*="close" i], span[class*="close" i]').forEach(function (el) {
      var t = textOf(el), l = labelOf(el);
      if ((t && t.length < 40 && CLOSE_AD_TEXT.test(t)) || (l && CLOSE_AD_TEXT.test(l))) {
        var c = clickableAncestor(el);
        if (out.indexOf(c) < 0) out.push(c);
      }
    });
    return out;
  }

  function handleVideoAds(report) {
    var players = adPlayers();
    report.video.adPlaying = players.length > 0;
    report.video.players = players.map(function (p) { return { el: describe(p.player), why: p.why, media: p.videos.length }; });

    if (opts.skipVideoAds) {
      var pressed = [];
      findSkipButtons().forEach(function (btn) {
        var ok = isClickable(btn);
        report.video.skipButtons.push({ el: describe(btn), clickable: ok });
        // One press per skip control: a button and its wrapper count as the same control.
        if (pressed.some(function (o) { return o.contains(btn) || btn.contains(o); })) return;
        if (ok && report.acting) { act(btn, 'video-ad', 'skip button clickable', 'skipped'); pressed.push(btn); }
      });
      findCloseAdButtons().forEach(function (btn) {
        if (report.video.skipButtons.some(function (b) { return b.el === describe(btn); })) return;
        var ok = isClickable(btn);
        report.video.skipButtons.push({ el: describe(btn), clickable: ok, closeAd: true });
        if (ok && report.acting) act(btn, 'close-ad', '"close ad" control', 'overlay');
      });
    }

    // Mute / speed only while an ad state is positively detected; restore afterwards.
    var activeMedia = [];
    players.forEach(function (p) {
      p.videos.forEach(function (v) {
        activeMedia.push(v);
        report.video.adVideos++;
        if (!report.acting || opts.dryRun) return;
        if (!videoState.has(v)) videoState.set(v, { muted: v.muted, rate: v.playbackRate });
        if (opts.muteVideoAds && !v.muted) { v.muted = true; counts.muted++; note('video-ad', 'muted', describe(p.player) + ' (' + p.why + ')'); }
        // Speed only video ads, never live streams (Twitch) or audio (Spotify): those players don't allow it.
        if (opts.speedVideoAds && v.tagName === 'VIDEO' && isFinite(v.duration) && v.duration > 0) {
          var target = Math.min(Math.max(1, opts.maxAdSpeed), 2);
          if (v.playbackRate < target) { try { v.playbackRate = target; counts.sped++; note('video-ad', 'sped-up', target + 'x'); } catch (e) {} }
        }
      });
    });
    report.video.mediaNotFound = players.filter(function (p) { return !p.videos.length; }).map(function (p) { return p.why; });
    restoreFinishedVideos(activeMedia);
  }

  function restoreFinishedVideos(activeMedia) {
    videoState.forEach(function (saved, v) {
      if (running && v.isConnected && activeMedia.indexOf(v) >= 0) return;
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
      var small = STICKY_AD_HINT.test(idc) || NOTIFY_HINT.test(idc) || APP_HINT.test(idc) || (el.tagName === 'INS' && el.hasAttribute('data-anchor-status'));
      var cs = getComputedStyle(el);
      var r = el.getBoundingClientRect();
      if (small) {
        // Sticky / anchor ads, push prompts and app banners are small strips: any floating size counts.
        if (!(cs.position === 'fixed' || cs.position === 'sticky' || el.tagName === 'INS') || r.width < 100 || r.height < 20) continue;
      } else if (hinted) {
        // A class name alone is not enough ("subscribe-button", "thumbnail-overlay"): it must float over the page.
        var floats = cs.position === 'fixed' || cs.position === 'sticky' || (cs.position === 'absolute' && (parseInt(cs.zIndex, 10) || 0) >= 100);
        if (!floats || r.width < 200 || r.height < 40) continue;
      } else {
        if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
        var big = r.width * r.height > innerWidth * innerHeight * 0.25;
        var high = (parseInt(cs.zIndex, 10) || 0) >= 100;
        // Sticky headers and nav bars are not overlays; small fixed bars only count when they talk about cookies.
        var txt = (el.innerText || '').slice(0, 1500);
        if (!(big || (high && r.height > 40 && (/\bcookies?\b|consent/i.test(txt) || NOTIFY_TEXT.test(txt) || APP_TEXT.test(txt))))) continue;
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
    if (STICKY_AD_HINT.test(idc) || (container.tagName === 'INS' && container.hasAttribute('data-anchor-status'))) return 'sticky-ad';
    if (NOTIFY_HINT.test(idc) || NOTIFY_TEXT.test(text)) return 'notification-prompt';
    if (APP_HINT.test(idc) || APP_TEXT.test(text)) return 'app-install';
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

  function pickByText(container, selectors, re, why) {
    for (var i = 0; i < selectors.length; i++) {
      var els = deepQueryAll(selectors[i], container);
      for (var j = 0; j < els.length; j++) if (isClickable(els[j])) return { el: els[j], why: why + ' (known widget)' };
    }
    var c = deepQueryAll('button, a, [role="button"]', container);
    for (var k = 0; k < c.length; k++) {
      var t = textOf(c[k]) || labelOf(c[k]);
      if (t && re.test(t) && isClickable(c[k])) return { el: c[k], why: why };
    }
    return null;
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
      else if (!opts.closeOverlays) pick = null;
      else if (kind === 'notification-prompt') pick = pickByText(c, NOTIFY_DISMISS_SELECTORS, NOTIFY_DISMISS_TEXT, 'decline notifications') || pickCloseButton(c);
      else if (kind === 'app-install') pick = pickByText(c, [], APP_DISMISS_TEXT, 'stay in the browser') || pickCloseButton(c);
      else pick = pickCloseButton(c);
      if (!pick) { entry.action = 'no safe close control found'; return; }
      entry.action = pick.why + ' -> ' + describe(pick.el);
      if (report.acting) act(pick.el, 'overlay-' + kind, pick.why, (kind === 'cookie' || kind === 'consent-or-pay') ? 'cookie' : kind === 'interstitial' ? 'interstitial' : 'overlay');
    });
  }

  // ---------- 3. inside ad iframes (e.g. full-screen vignettes) -----------------------

  // Only runs when this frame itself is an ad frame (ad-network host, or a same-origin frame Google
  // creates for an ad such as aswift_* / google_ads_iframe_*). Presses the ad's own close control.
  function isAdFrame() {
    if (window === window.top) return false;
    if (AD_LINK_HOST.test(location.hostname)) return true;
    try { var fe = window.frameElement; if (fe && /^(aswift_|google_ads_iframe|ad_iframe)/.test(fe.id || fe.name || '')) return true; } catch (e) {}
    return false;
  }

  function handleAdFrame(report) {
    if (!isAdFrame()) return;
    var sels = ['#dismiss-button', '[aria-label*="close ad" i]', '[aria-label="Close"]', '#close-button', '.close-button', '#abgc', '.abgc'];
    for (var i = 0; i < sels.length; i++) {
      var els = deepQueryAll(sels[i]);
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        if (!isClickable(el)) continue;
        // "AdChoices" (#abgc) opens Google's ad-settings page: never press it.
        if (/abgc/.test(el.id + ' ' + el.className)) continue;
        // In an ad frame every link is an ad, so only a button-like close control without href is pressed.
        if (el.closest('a[href]')) continue;
        report.overlays.push({ kind: 'ad-frame', el: describe(el), action: 'close ad (own close button)' });
        if (report.acting) act(el, 'overlay-ad-frame', 'ad frame close button', 'overlay');
        return;
      }
    }
  }

  // Google vignettes: the page URL gets #google_vignette and a full-screen ad iframe appears. Its
  // "Close" button is inside the cross-origin ad frame, so this only reports; the copy of this
  // script running in that frame (init scripts reach every frame) presses it.
  function handleVignette(report) {
    if (window !== window.top) return;
    var ins = document.querySelector('ins.adsbygoogle[data-vignette-loaded="true"], ins[data-vignette-loaded="true"]');
    if (location.hash !== '#google_vignette' && !(ins && isVisible(ins))) return;
    report.overlays.push({ kind: 'vignette', el: ins ? describe(ins) : 'location #google_vignette', action: 'closed from inside the ad frame (needs the script in all frames)' });
  }

  // Targets waiting for a real click, without clicking anything.
  function pendingTrusted() {
    var saved = opts.dryRun; opts.dryRun = true;
    var savedLog = log.slice();
    var r = { acting: true, video: { adPlaying: false, adVideos: 0, skipButtons: [] }, overlays: [], needsClick: [] };
    currentReport = r;
    var realAct = act;
    act = function (el, type, why) {
      if (unsafeReason(el)) return false;
      if (opts.clickMode === 'report' || syntheticIgnored[type] || (needTrusted && needTrusted.has(el))) requestTrusted(el, type, why);
      return false;
    };
    try { handleVideoAds(r); handleOverlays(r); handleInterstitialPage(r); handleAdFrame(r); } catch (e) {}
    act = realAct; opts.dryRun = saved; currentReport = null;
    log = savedLog;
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
    try { if (opts.closeOverlays) handleVignette(report); } catch (e) { note('error', 'vignette', String(e)); }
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
