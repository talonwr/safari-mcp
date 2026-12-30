// Ad and tracker blocking for the tabs a caller asks it for, and for nothing else.
//
// The daemon sets `blockTrackers` on a new_tab, navigate or navigate_and_read only when its gate asked for it (the
// x-safari-block-trackers header, transport.js). This file then blocks the hosts below on that page's site for as long
// as that tab is open and hasn't been sent somewhere else. No such tab: no rules at all.
//
// Why the rules go by the page's site and not by the tab: Safari has no tab scoping. Measured on WebKit
// 22626.1.17.11.6 (Safari 27.3, 2026-12-30), updateSessionRules ACCEPTS a condition with `tabIds` and ignores it, so
// such a rule blocks in every tab of the profile. Never use tabIds (or excludedTabIds, topDomains) here. `domains`
// matches the site in the address bar, its subdomains and everything inside its frames; `initiatorDomains` misses ad
// iframes. The cost: another tab of the same profile on the SAME site is blocked too while the asking tab is open.
//
// Session rules only: they are gone when Safari quits. Any failure means no blocking, never a failed navigation.
// Keep this file ASCII: Safari doesn't read extension scripts as UTF-8.
var trackerBlocking = (() => {
  // Ad exchanges, ad servers, trackers and analytics. Each covers its subdomains.
  const BLOCK = [
    // Google's ad side. Not googletagmanager.com: sites load their entry form (Digioh, Klaviyo) or consent dialog
    // through it, and what it loads besides is blocked by its own host.
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "googletagservices.com", "2mdn.net",
    "adservice.google.com", "google-analytics.com", "analytics.google.com",
    // exchanges and bidders
    "adsrvr.org", "adnxs.com", "criteo.com", "criteo.net", "amazon-adsystem.com", "casalemedia.com", "indexww.com",
    "3lift.com", "rubiconproject.com", "pubmatic.com", "openx.net", "smartadserver.com", "sharethrough.com",
    "media.net", "teads.tv", "taboola.com", "outbrain.com", "yieldmo.com", "gumgum.com", "sonobi.com", "33across.com",
    "lijit.com", "sovrn.com", "adform.net", "bidswitch.net", "contextweb.com", "kargo.com", "undertone.com",
    "unrulymedia.com", "inmobi.com", "ads.yahoo.com",
    // publishers' ad managers, ad delivery and ad checking
    "adthrive.com", "pub.network", "flashtalking.com", "innovid.com", "serving-sys.com", "moatads.com",
    "adsafeprotected.com", "doubleverify.com",
    // identity and data brokers
    "liadm.com", "rlcdn.com", "crwdcntrl.net", "bluekai.com", "demdex.net", "everesttech.net", "agkn.com", "tapad.com",
    "id5-sync.com", "intentiq.com", "pippio.com", "eyeota.net", "exelator.com", "krxd.net", "ml314.com",
    // audience measurement and analytics
    "scorecardresearch.com", "quantserve.com", "imrworldwide.com", "chartbeat.com", "chartbeat.net", "parsely.com",
    "permutive.com", "permutive.app", "hotjar.com", "hotjar.io", "clarity.ms", "fullstory.com", "mouseflow.com",
    "crazyegg.com", "luckyorange.com", "nr-data.net",
    // social and search pixels (their own hosts only, never the sites or their sign-ins)
    "bat.bing.com", "analytics.tiktok.com", "ct.pinterest.com", "tr.snapchat.com", "ads-twitter.com",
    "analytics.twitter.com", "ads.linkedin.com",
  ];
  // Trackers on a host that also serves something needed (Facebook's sign-in is connect.facebook.net/.../sdk.js).
  const BLOCK_URLS = ["||connect.facebook.net/*/fbevents.js", "||connect.facebook.net/signals/", "||facebook.com/tr?", "||facebook.com/tr/"];

  // Always let through, whatever is added above.
  const ALLOW = [
    // entry forms and their providers
    "gleam.io", "gleamjs.io", "viralsweep.com", "sweepwidget.com", "secondstreetapp.com", "secondstreet.com",
    "woobox.com", "dojomojo.com", "dojomojo.ninja", "klaviyo.com", "shopify.com", "shopifycdn.com", "shop.app",
    "digioh.com", "lightboxcdn.com",
    // captchas (Google's are in ALLOW_URLS and gstatic.com)
    "recaptcha.net", "gstatic.com", "hcaptcha.com", "challenges.cloudflare.com",
    // sign-ins
    "accounts.google.com", "apis.google.com", "appleid.apple.com", "appleid.cdn-apple.com", "login.live.com",
    "login.microsoftonline.com",
    // consent dialogs, which can cover the form until answered
    "cookielaw.org", "onetrust.com", "cookiebot.com", "trustarc.com", "cmp.quantcast.com", "privacy-mgmt.com",
    "sp-prod.net", "didomi.io", "privacy-center.org", "osano.com", "usercentrics.eu", "ketchcdn.com",
    "fundingchoicesmessages.google.com",
  ];
  const ALLOW_URLS = ["||google.com/recaptcha/", "||connect.facebook.net/*/sdk"];

  // Never blocked on, whoever asks: sites Talon and other agents work in, in the same profile.
  const NEVER_ON = [
    "facebook.com", "messenger.com", "instagram.com", "offerup.com", "ebay.com", "mercury.com", "craigslist.org",
    "nextdoor.com", "google.com", "gmail.com", "youtube.com", "apple.com", "icloud.com", "microsoft.com", "live.com",
    "bing.com", "paypal.com", "stripe.com", "amazon.com", "amazonaws.com", "x.com", "twitter.com", "linkedin.com",
    "reddit.com", "tiktok.com", "talonrandall.com", "generaldesigncompany.com",
  ];

  const TABS_KEY = "trackerBlockingTabsV1";
  const PREPARE_MS = 3000;
  const under = (host, site) => host === site || host.endsWith("." + site);

  // The site to block on for a page: its host without "www.", or "" when it's no public web page or a NEVER_ON one.
  function siteOf(rawUrl) {
    let url;
    try { url = new URL(String(rawUrl || "")); } catch { return ""; }
    if (!/^https?:$/.test(url.protocol)) return "";
    const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
    // A bare name, an IP address, or "com.au": too wide or not a site.
    if (!/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(host) || /^(?:com?|net|org|gov|edu|ac)\.[a-z]{2}$/.test(host)) return "";
    return NEVER_ON.some((site) => under(host, site)) ? "" : host;
  }

  // Every rule carries `domains`: one without it would reach every page of the profile.
  function rulesFor(sites) {
    const domains = [...new Set(sites)].sort();
    if (!domains.length) return [];
    let id = 0;
    const rule = (type, priority, condition) => ({ id: ++id, priority, action: { type }, condition: { ...condition, domains } });
    return [
      rule("block", 1, { requestDomains: BLOCK }),
      ...BLOCK_URLS.map((urlFilter) => rule("block", 1, { urlFilter })),
      rule("allow", 2, { requestDomains: ALLOW }),
      ...ALLOW_URLS.map((urlFilter) => rule("allow", 2, { urlFilter })),
    ];
  }

  // { tab id: site }. Kept in storage.session, so a worker Safari suspended still knows its tabs.
  let tabs = null;
  let applied = null; // the sites the rules in place are for, or null when not known (a fresh worker)
  let turn = Promise.resolve();
  const inTurn = (work) => {
    const run = turn.then(work);
    turn = run.catch(() => {});
    return run;
  };

  async function load() {
    if (!tabs) tabs = { ...(await browser.storage.session.get(TABS_KEY))[TABS_KEY] };
    return tabs;
  }

  async function apply() {
    const sites = [...new Set(Object.values(tabs))].sort();
    if (applied === sites.join(" ")) return;
    applied = null;
    const old = await browser.declarativeNetRequest.getSessionRules();
    const addRules = rulesFor(sites);
    if (old.length || addRules.length)
      await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id), addRules });
    applied = sites.join(" ");
  }

  async function setTab(tabId, site) {
    await load();
    if ((tabs[tabId] || "") !== site) {
      if (site) tabs[tabId] = site;
      else delete tabs[tabId];
      await browser.storage.session.set({ [TABS_KEY]: tabs });
    }
    await apply();
  }

  const supported = () => !!browser.declarativeNetRequest?.updateSessionRules && !!browser.storage?.session;
  const quietly = (work) => inTurn(work).catch((err) => console.warn("Safari MCP: tracker blocking:", err?.message || err));

  // Before a tab is sent to a page: block there if the command asks, else let go of the tab. Never throws. Only a
  // command that asks waits for it (PREPARE_MS at most); every other caller's navigation goes on at once.
  function prepare(tabId, payload) {
    if (!supported()) return Promise.resolve();
    const site = payload?.blockTrackers === true ? siteOf(payload.url) : "";
    const done = quietly(() => setTab(tabId, site));
    return site ? Promise.race([done, new Promise((resolve) => setTimeout(resolve, PREPARE_MS))]) : Promise.resolve();
  }

  // Lets go of tabs that are gone (closed while the worker slept, or before it started) and puts the rules right.
  function tidy() {
    if (!supported()) return Promise.resolve();
    return quietly(async () => {
      await load();
      if (Object.keys(tabs).length) {
        const open = new Set((await browser.tabs.query({})).map((t) => String(t.id)));
        const gone = Object.keys(tabs).filter((id) => !open.has(id));
        for (const id of gone) delete tabs[id];
        if (gone.length) await browser.storage.session.set({ [TABS_KEY]: tabs });
      }
      await apply();
    });
  }

  function start() {
    if (!supported()) return;
    browser.tabs.onRemoved.addListener((tabId) => { void quietly(() => setTab(tabId, "")); });
    browser.alarms.onAlarm.addListener((alarm) => { if (alarm.name === "keepalive") void tidy(); });
    void tidy();
  }

  return { BLOCK, BLOCK_URLS, ALLOW, ALLOW_URLS, NEVER_ON, siteOf, rulesFor, prepare, tidy, start };
})();
trackerBlocking.start();
