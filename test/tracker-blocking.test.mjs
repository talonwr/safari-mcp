/**
 * Ad and tracker blocking (extension/tracker-blocking.js): scoped to the site a caller asked for, for as long as its
 * tab is open; nothing for anyone else; the entry forms, captchas, sign-ins and consent dialogs always let through.
 * The rules' effect in WebKit itself can't be shown here: this checks what is asked of it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import vm from "node:vm";
import { sessionCtx, blockTrackersAsked } from "../session-context.js";

const source = readFileSync(new URL("../extension/tracker-blocking.js", import.meta.url), "utf8");
const background = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// A stand-in for Safari's extension APIs that keeps rules and storage, and counts what touches the rules.
function worker({ open = [], rules = [], stored = {}, fail = false, noApi = false } = {}) {
  const state = { rules: [...rules], stored: structuredClone(stored), updates: 0, open: new Set(open), removed: [], alarm: [] };
  const browser = {
    tabs: { query: async () => [...state.open].map((id) => ({ id })), onRemoved: { addListener: (f) => state.removed.push(f) } },
    alarms: { onAlarm: { addListener: (f) => state.alarm.push(f) } },
    storage: { session: {
      get: async (key) => (key in state.stored ? { [key]: structuredClone(state.stored[key]) } : {}),
      set: async (o) => { Object.assign(state.stored, structuredClone(o)); },
    } },
    declarativeNetRequest: noApi ? undefined : {
      getSessionRules: async () => structuredClone(state.rules),
      updateSessionRules: async ({ removeRuleIds, addRules }) => {
        if (fail) throw new Error("no");
        state.updates++;
        state.rules = state.rules.filter((r) => !removeRuleIds.includes(r.id)).concat(structuredClone(addRules));
      },
    },
  };
  const context = vm.createContext({ browser, URL, setTimeout, structuredClone, console: { warn() {} } });
  vm.runInContext(source, context);
  state.api = context.trackerBlocking;
  state.close = (id) => { state.open.delete(id); for (const f of state.removed) f(id); };
  state.sites = () => [...new Set(state.rules.flatMap((r) => [...r.condition.domains]))].sort();
  return state;
}
const ask = (url) => ({ url, blockTrackers: true });

// What a request is, by the rules' own meaning (a host covers its subdomains; the highest priority wins).
const under = (host, list) => list.some((d) => host === d || host.endsWith("." + d));
function verdict(rules, page, request) {
  const top = new URL(page).hostname;
  const { hostname, pathname, search } = new URL(request);
  const hits = rules.filter((r) => {
    if (!under(top, [...r.condition.domains])) return false;
    if (r.condition.requestDomains) return under(hostname, [...r.condition.requestDomains]);
    const [host, ...rest] = r.condition.urlFilter.slice(2).split("/");
    const path = new RegExp("^" + ("/" + rest.join("/")).replace(/[.?]/g, "\\$&").replace(/\*/g, ".*"));
    return under(hostname, [host]) && path.test(pathname + search);
  });
  return hits.sort((a, b) => b.priority - a.priority)[0]?.action.type ?? "none";
}

test("a caller that didn't ask gets no rules, on any page", async () => {
  const w = worker({ open: [1] });
  await settle();
  for (const payload of [{ url: "https://www.seriouseats.com/x" }, { url: "https://www.ebay.com/", blockTrackers: false }, { url: "https://a.com/", blockTrackers: "true" }, {}, undefined])
    await w.api.prepare(1, payload);
  await settle();
  assert.equal(w.updates, 0);
  assert.deepEqual(w.rules, []);
});

test("asked: rules for that page's site only, every one of them scoped, none by tab", async () => {
  const w = worker({ open: [1] });
  await w.api.prepare(1, ask("https://www.seriouseats.com/sweepstakes/entry"));
  assert.ok(w.rules.length > 0);
  for (const r of w.rules) {
    assert.deepEqual([...r.condition.domains], ["seriouseats.com"]);
    for (const ignored of ["tabIds", "excludedTabIds", "topDomains"]) assert.ok(!(ignored in r.condition), `Safari ignores ${ignored}`);
  }
  assert.equal(new Set(w.rules.map((r) => r.id)).size, w.rules.length);
  assert.equal(verdict(w.rules, "https://www.seriouseats.com/", "https://securepubads.g.doubleclick.net/tag.js"), "block");
  assert.equal(verdict(w.rules, "https://www.ebay.com/", "https://securepubads.g.doubleclick.net/tag.js"), "none");
  assert.equal(verdict(w.rules, "https://notseriouseats.com/", "https://securepubads.g.doubleclick.net/tag.js"), "none");
});

test("rulesFor with no site is no rule: one without domains would reach every page", () => {
  assert.equal(worker().api.rulesFor([]).length, 0);
});

test("the shared sites are never blocked on, even when asked", async () => {
  const w = worker({ open: [1] });
  await settle();
  for (const url of ["https://www.facebook.com/marketplace/", "https://offerup.com/", "https://www.ebay.com/itm/1", "https://app.mercury.com/", "https://ads.google.com/aw", "https://docs.google.com/forms/d/1", "https://www.icloud.com/icloudplus/", "https://s3.amazonaws.com/x", "about:blank", "http://127.0.0.1:9224/", "http://localhost/", "file:///x", "https://com.au/", "nonsense"]) {
    assert.equal(w.api.siteOf(url), "", url);
    await w.api.prepare(1, ask(url));
  }
  await settle();
  assert.deepEqual(w.rules, []);
  assert.equal(w.api.siteOf("https://WWW.Example.com./a"), "example.com");
  assert.equal(w.api.siteOf("https://notfacebook.com/"), "notfacebook.com");
});

test("the rules go when the tab closes, or is sent to another page without asking", async () => {
  const w = worker({ open: [1, 2] });
  await w.api.prepare(1, ask("https://a.com/"));
  await w.api.prepare(2, ask("https://b.com/"));
  assert.deepEqual(w.sites(), ["a.com", "b.com"]);
  w.close(1);
  await settle();
  assert.deepEqual(w.sites(), ["b.com"]);
  await w.api.prepare(2, { url: "https://www.icloud.com/" });
  await settle();
  assert.deepEqual(w.rules, []);
  await w.api.prepare(2, ask("https://a.com/"));
  await w.api.prepare(2, ask("https://c.com/"));
  assert.deepEqual(w.sites(), ["c.com"]);
});

test("two tabs on one site: it stays until the last closes, and nothing is rewritten in between", async () => {
  const w = worker({ open: [1, 2] });
  await w.api.prepare(1, ask("https://a.com/"));
  const { updates } = w;
  await w.api.prepare(2, ask("https://www.a.com/2"));
  w.close(1);
  await settle();
  assert.equal(w.updates, updates);
  w.close(2);
  await settle();
  assert.deepEqual(w.rules, []);
});

test("a fresh worker keeps its open tabs' rules, lets go of closed ones, and clears rules nobody holds", async () => {
  const key = "trackerBlockingTabsV1";
  const left = worker().api.rulesFor(["old.com"]);
  const kept = worker({ open: [1], stored: { [key]: { 1: "a.com", 9: "gone.com" } }, rules: left });
  await settle();
  assert.deepEqual(kept.sites(), ["a.com"]);
  const none = worker({ rules: left });
  await settle();
  assert.deepEqual(none.rules, []);
});

test("the minute alarm lets go of a tab whose closing the worker slept through", async () => {
  const w = worker({ open: [1] });
  await w.api.prepare(1, ask("https://a.com/"));
  w.open.delete(1);
  for (const f of w.alarm) f({ name: "keepalive" });
  await settle();
  assert.deepEqual(w.rules, []);
});

test("a failure, or a Safari without the API, never stops a navigation", async () => {
  await worker({ open: [1], fail: true }).api.prepare(1, ask("https://a.com/"));
  await worker({ open: [1], noApi: true }).api.prepare(1, ask("https://a.com/"));
});

test("ads and trackers are blocked; forms, captchas, sign-ins and consent dialogs are not", () => {
  const page = "https://www.sponsor.com/win";
  const rules = [...worker().api.rulesFor(["sponsor.com"])];
  const blocked = [
    "https://securepubads.g.doubleclick.net/tag/js/gpt.js", "https://pagead2.googlesyndication.com/x", "https://match.adsrvr.org/x",
    "https://gum.criteo.com/x", "https://i.liadm.com/x", "https://c.amazon-adsystem.com/aax2/apstag.js", "https://sb.scorecardresearch.com/b",
    "https://static.chartbeat.com/js/chartbeat.js", "https://ssum.casalemedia.com/x", "https://tlx.3lift.com/x", "https://ads.adthrive.com/x",
    "https://www.google-analytics.com/g/collect", "https://connect.facebook.net/en_US/fbevents.js", "https://www.facebook.com/tr?id=1", "https://www.facebook.com/tr/?id=1",
  ];
  const allowed = [
    "https://widget.gleam.io/e.js", "https://app.viralsweep.com/vsa-widget.js", "https://sweepwidget.com/view/1", "https://embed.secondstreetapp.com/x",
    "https://woobox.com/abc", "https://api.dojomojo.com/x", "https://static.klaviyo.com/onsite/js/klaviyo.js", "https://cdn.shopify.com/x.js",
    "https://www.lightboxcdn.com/vendor/x", "https://forms.digioh.com/x", "https://www.google.com/recaptcha/api.js", "https://www.gstatic.com/recaptcha/x.js",
    "https://www.recaptcha.net/recaptcha/api.js", "https://js.hcaptcha.com/1/api.js", "https://challenges.cloudflare.com/turnstile/v0/api.js",
    "https://accounts.google.com/gsi/client", "https://connect.facebook.net/en_US/sdk.js", "https://appleid.cdn-apple.com/x.js",
    "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", "https://cmp.quantcast.com/x",
  ];
  for (const url of blocked) assert.equal(verdict(rules, page, url), "block", url);
  for (const url of allowed) assert.equal(verdict(rules, page, url), "allow", url);
  // Not named at all, so left alone.
  for (const url of ["https://www.sponsor.com/app.js", "https://forms.sponsor.com/x", "https://www.googletagmanager.com/gtm.js", "https://www.facebook.com/dialog/oauth", "https://www.facebook.com/trending"])
    assert.equal(verdict(rules, page, url), "none", url);
});

test("no host is on both lists, and each is a plain lower-case host", () => {
  const { BLOCK, ALLOW, NEVER_ON } = worker().api;
  for (const list of [BLOCK, ALLOW, NEVER_ON]) {
    assert.equal(new Set(list).size, list.length);
    for (const d of list) assert.match(d, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
  }
  for (const d of BLOCK) assert.ok(!under(d, [...ALLOW]) && ![...ALLOW].some((a) => under(a, [d])), d);
});

test("the three ways to open a page prepare first; the daemon carries the ask per request", () => {
  assert.equal(background.match(/await trackerBlocking\.prepare\(tabId, payload\);\s+await browser\.tabs\.update\(tabId, \{ url: payload\.url \}\);/g)?.length, 2);
  assert.match(background, /await trackerBlocking\.prepare\(newTab\.id, payload\);\s+const acceptedTab = await browser\.tabs\.update/);
  assert.equal(background.match(/tabs\.update\([^\n]*url: (?:payload\.url|rawNavigationUrl)/g).length, 3);
  assert.equal(manifest.background.scripts[0], "tracker-blocking.js");
  assert.ok(manifest.permissions.includes("declarativeNetRequestWithHostAccess"));
  assert.equal(blockTrackersAsked(), false);
  sessionCtx.run({ sessionId: "s" }, () => assert.equal(blockTrackersAsked(), false));
  sessionCtx.run({ sessionId: "s", blockTrackers: true }, () => assert.equal(blockTrackersAsked(), true));
});

test("over HTTP, only a request carrying x-safari-block-trackers: 1 is asking, call by call in one session", async () => {
  const { startTransport } = await import("../transport.js");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { createServer } = await import("node:net");
  const port = await new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const make = () => {
    const server = new McpServer({ name: "t", version: "1" });
    // Asked after a wait, as sendToExtension is.
    server.tool("asked", "t", {}, async () => { await settle(); return { content: [{ type: "text", text: String(blockTrackersAsked()) }] }; });
    return server;
  };
  const http = await startTransport(make, { SAFARI_MCP_HTTP: "1", SAFARI_MCP_HTTP_PORT: String(port) });
  try {
    // A connection per request, or the daemon's close would wait for them.
    const post = (message, headers = {}) => new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }, async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve({ headers: res.headers, text });
      });
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", ...message }));
    });
    const opened = await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const session = { "mcp-session-id": opened.headers["mcp-session-id"], "mcp-protocol-version": "2025-06-18" };
    let id = 1;
    const asked = async (headers) => /"text":"(true|false)"/.exec((await post({ id: ++id, method: "tools/call", params: { name: "asked", arguments: {} } }, { ...session, ...headers })).text)?.[1];
    // At once, so a mix-up between calls of one session would show.
    assert.deepEqual(await Promise.all([asked({ "x-safari-block-trackers": "1" }), asked({}), asked({ "x-safari-block-trackers": "0" }), asked({ "x-safari-block-trackers": "1" })]), ["true", "false", "false", "true"]);
  } finally {
    await http.close();
  }
});
