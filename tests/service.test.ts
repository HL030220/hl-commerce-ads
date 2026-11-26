import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mockRows } from "../src/ads-data.ts";
import { createApp } from "../src/app.ts";
import { createWorker, purchase } from "../src/capi.ts";
import { readConfig } from "../src/config.ts";
import type { OrderEvent } from "../src/contracts.ts";
import { Store } from "../src/store.ts";

const now = Date.parse("2026-11-27T03:00:00Z");
const config = readConfig({ ADS_WEBHOOK_SECRET: "test-only-webhook-secret", ADS_MCP_TOKEN: "test-only-mcp-secret",
  ADS_ADMIN_USER: "operator", ADS_ADMIN_PASSWORD: "test-only-dashboard-secret", STOREFRONT_ORIGIN: "https://shop.example.test" });
const auth = `Basic ${Buffer.from(`${config.ADS_ADMIN_USER}:${config.ADS_ADMIN_PASSWORD}`).toString("base64")}`;
const bearer = `Bearer ${config.ADS_MCP_TOKEN}`;
const phone = "a".repeat(64);
const banner = { slug: "catalog-retargeting", placement: "home_top", image_url: "https://shop.example.test/coffee.jpg",
  alt: "Coffee offer", enabled: true, link_url: "https://shop.example.test/?utm_content=main&utm_medium=promotion" };

function order(id = "order_1", attribution: OrderEvent["order"]["attribution"] = {}, withPhone = false): OrderEvent {
  return { schema_version: 1, event: "order.placed", event_id: `order.placed:${id}`, timestamp: new Date(now).toISOString(),
    order: { id, display_id: 1024, currency_code: "myr", total: 33, items_count: 2, attribution },
    ...(withPhone ? { customer: { phone_sha256: phone } } : {}) };
}

function fixture(t: TestContext, options = config) {
  const store = new Store(":memory:");
  t.after(() => store.db.close());
  return { store, app: createApp(store, options, undefined, () => now) };
}

function signed(body: string, seconds = now / 1000) {
  const hmac = createHmac("sha256", config.ADS_WEBHOOK_SECRET).update(`${seconds}.${body}`).digest("hex");
  return `t=${seconds},v1=${hmac}`;
}

test("Webhook authenticates the exact raw body and rejects invalid secrets, signatures, timestamps and versions", async (t) => {
  const { app, store } = fixture(t);
  const body = JSON.stringify(order(), null, 2);
  const headers = { "X-Ads-Webhook-Secret": config.ADS_WEBHOOK_SECRET, "X-Ads-Signature": signed(body) };
  const send = (content = body, overrides = {}) => app.request("/webhooks/orders", { method: "POST", headers: { ...headers, ...overrides }, body: content });
  assert.equal((await send(body, { "X-Ads-Webhook-Secret": "different-long-secret" })).status, 401);
  assert.equal((await send(`${body}\n`)).status, 401);
  assert.equal((await send(body, { "X-Ads-Signature": signed(body, now / 1000 - 301) })).status, 401);
  assert.equal((await send(body, { "X-Ads-Signature": signed(body, now / 1000 + 301) })).status, 401);
  assert.equal((await send(body, { "X-Ads-Signature": "" })).status, 401);
  const badVersion = JSON.stringify({ ...order(), schema_version: 2 });
  assert.equal((await send(badVersion, { "X-Ads-Signature": signed(badVersion) })).status, 400);
  const withPii = JSON.stringify({ ...order(), customer: { phone: "+60123456789" } });
  assert.equal((await send(withPii, { "X-Ads-Signature": signed(withPii) })).status, 400);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM orders").get()?.n, 0);
  assert.equal((await send()).status, 202);
});

test("A duplicate webhook returns 200 and durably schedules a single delivery", async (t) => {
  const { app, store } = fixture(t);
  const webhook = { method: "POST", headers: { "X-Ads-Webhook-Secret": config.ADS_WEBHOOK_SECRET }, body: JSON.stringify(order("duplicate", {}, true)) };
  const [first, second] = await Promise.all([app.request("/webhooks/orders", webhook), app.request("/webhooks/orders", webhook)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 202]);
  const tick = createWorker(store, config, async () => assert.fail("Dry run should not call Meta"), () => now);
  assert.equal(await tick(), true);
  assert.equal(await tick(), false);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM deliveries").get()?.n, 1);
});

test("CAPI payload snapshots cover CTWA precedence, web click, phone match and local-only orders", () => {
  const v = { ...config, META_PAGE_ID: "1234" };
  const common = { event_name: "Purchase", event_id: "order.placed:order_1", event_time: now / 1000, custom_data: { value: 33, currency: "MYR" } };
  const web = { ...common, action_source: "website", event_source_url: "https://shop.example.test/checkout" };
  assert.deepEqual(purchase(order("order_1", { ctwa_clid: "wa123", fbclid: "fb123" }, true), v), { ...common,
    action_source: "business_messaging", messaging_channel: "whatsapp", user_data: { ctwa_clid: "wa123", page_id: "1234", ph: [phone] } });
  assert.deepEqual(purchase(order("order_1", { fbclid: "fb123", fbclid_ts: "1764172800000" }), v), { ...web,
    user_data: { fbc: "fb.1.1764172800000.fb123" } });
  assert.deepEqual(purchase(order("order_1", { fbclid: "fb123" }), v)?.user_data, { fbc: `fb.1.${now}.fb123` });
  assert.deepEqual(purchase(order("order_1", {}, true), v), { ...web, user_data: { ph: [phone] } });
  assert.equal(purchase(order("order_1", { utm_source: "storefront_banner" }), v), undefined);
});

test("Outbox records redacted attempts, doubles the retry delay and stops after six total attempts", async (t) => {
  const { store } = fixture(t);
  store.accept(order("retry", {}, true), now);
  let time = now;
  const v = { ...config, CAPI_MODE: "test" as const, META_CAPI_DATASET_ID: "123", META_CAPI_TOKEN: "private", META_TEST_EVENT_CODE: "TEST123" };
  const tick = createWorker(store, v, async (url, options) => {
    assert.match(String(url), /graph\.facebook\.com\/v26\.0\/123\/events$/);
    assert.equal(JSON.parse(String(options?.body)).test_event_code, "TEST123");
    return Response.json({ error: { code: 1, message: "Private customer text", is_transient: true } }, { status: 500 });
  }, () => time);
  for (let attempt = 0; attempt < 6; attempt++) {
    assert.equal(await tick(), true);
    const state = store.db.prepare("SELECT * FROM outbox").get();
    assert.equal(state?.status, attempt === 5 ? "failed" : "retry_wait");
    assert.equal(state?.attempts, attempt + 1);
    if (attempt < 5) {
      assert.equal(state?.next_at, time + 5000 * 2 ** attempt);
      time = Number(state?.next_at) - 1;
      assert.equal(await tick(), false);
      time += 1;
    }
  }
  assert.equal(await tick(), false);
  const attempts = store.db.prepare("SELECT state, payload, http_code, response FROM deliveries").all();
  assert.equal(attempts.length, 6);
  assert.equal(attempts[0].http_code, 500);
  assert.deepEqual(JSON.parse(String(attempts[0].response)), { error_code: 1, transient: true });
  assert.doesNotMatch(JSON.stringify(attempts), /Private customer text|TEST123/);
});

test("The seven-day boundary is inclusive and expired and local-only events make no network request", async (t) => {
  const { store } = fixture(t);
  const previousWeek = now - 7 * 86_400_000;
  store.accept({ ...order("expired", {}, true), timestamp: new Date(previousWeek - 1).toISOString() }, now);
  store.accept({ ...order("valid", {}, true), timestamp: new Date(previousWeek).toISOString() }, now);
  store.accept(order("local"), now);
  let calls = 0;
  const tick = createWorker(store, { ...config, CAPI_MODE: "live", META_CAPI_DATASET_ID: "123", META_CAPI_TOKEN: "test" }, async (_url, options) => {
    calls++;
    assert.equal(Object.hasOwn(JSON.parse(String(options?.body)), "test_event_code"), false);
    return Response.json({ events_received: 1 });
  }, () => now);
  while (await tick()) { /* Drain the due records. */ }
  assert.equal(calls, 1);
  assert.deepEqual(store.db.prepare("SELECT status FROM outbox ORDER BY event_id").all().map((row) => row.status), ["expired", "local_only", "delivered"]);
});

test("Banner public contract has exact fields, CORS, 204 and additive UTM parameters", async (t) => {
  const { app, store } = fixture(t);
  const origin = { headers: { Origin: config.STOREFRONT_ORIGIN } };
  const url = "/api/banners?placement=home_top";
  assert.equal((await app.request(url, origin)).status, 204);
  assert.equal((await app.request(url, { headers: { Origin: "https://another.example" } })).status, 403);
  assert.equal((await app.request(url, { ...origin, method: "OPTIONS" })).headers.get("access-control-allow-methods"), "GET, OPTIONS");
  store.saveBanner(banner);
  const active = await app.request(url, origin);
  assert.equal(active.headers.get("Cache-Control"), "public, max-age=30");
  assert.equal(active.headers.get("Access-Control-Allow-Origin"), config.STOREFRONT_ORIGIN);
  assert.equal(active.headers.get("Vary"), "Origin");
  assert.deepEqual(await active.json(), { image_url: banner.image_url, alt: banner.alt,
    link_url: `${banner.link_url}&utm_source=storefront_banner&utm_campaign=catalog-retargeting` });
  store.saveBanner({ ...banner, enabled: false });
  assert.equal((await app.request(url, origin)).status, 204);
});

test("ROI groups direct, CTWA and last-click sources and aligns their revenue with campaign spend", async (t) => {
  const { app, store } = fixture(t);
  store.accept(order("direct"), now);
  store.accept(order("ctwa", { ctwa_clid: "x", utm_source: "meta", utm_campaign: "ctwa-raya" }), now);
  store.accept(order("banner", { utm_source: "storefront_banner", utm_campaign: "ctwa-raya" }), now);
  const r = await app.request("/internal/mcp/roi?days=2", { headers: { Authorization: bearer } });
  const summary = await r.json();
  assert.deepEqual(summary.sources.map((row: { source: string }) => row.source), ["direct", "storefront_banner", "whatsapp_ctwa"]);
  assert.deepEqual(summary.campaigns.find((row: { campaign: string }) => row.campaign === "ctwa-raya"), {
    campaign: "ctwa-raya", spend_rm: 120, store_revenue_rm: 66, meta_roas: 6, store_roas: 0.55,
  });
});

test("Only an authenticated human can approve or reject, and action mode controls audited execution", async (t) => {
  const { app, store } = fixture(t, { ...config, ACTION_MODE: "auto" });
  const safeApp = createApp(store, config, undefined, () => now);
  assert.equal((await app.request("/admin")).status, 401);
  const html = await (await app.request("/admin", { headers: { Authorization: auth } })).text();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(html)?.[1] ?? assert.fail("Missing CSRF token");
  const propose = (input: unknown) => app.request("/internal/mcp/proposals", { method: "POST",
    headers: { Authorization: bearer, "Content-Type": "application/json" }, body: JSON.stringify(input) });
  const decide = (id: string, decision = "approve", target = app, credentials = auth, key = csrf) => target.request(`/admin/proposals/${id}`, {
    method: "POST", headers: { Authorization: credentials }, body: new URLSearchParams({ csrf: key, decision }),
  });
  const { id: pause } = await (await propose({ kind: "pause_ad", ad_id: "mock-a3" })).json();
  const { id: budget } = await (await propose({ kind: "budget_change", adset_id: "mock-s3", daily_budget_minor: 5000 })).json();
  const { id: save } = await (await propose({ kind: "banner_change", change: { operation: "save", banner } })).json();
  assert.equal(store.proposal(pause)?.status, "pending");
  assert.equal(mockRows(store)[2].status, "ACTIVE");
  assert.equal((await decide(pause, "approve", app, bearer)).status, 401);
  assert.equal((await decide(pause, "approve", app, auth, "wrong")).status, 403);
  assert.equal((await decide(pause, "approve", safeApp)).status, 303);
  assert.equal(store.proposal(pause)?.status, "approved");
  assert.equal(mockRows(store)[2].status, "ACTIVE");
  assert.equal((await decide(pause)).status, 303);
  assert.equal((await decide(pause)).status, 409);
  assert.equal(mockRows(store)[2].status, "PAUSED");
  assert.equal((await decide(budget, "reject")).status, 303);
  assert.equal(store.proposal(budget)?.status, "rejected");
  assert.equal((await decide(budget)).status, 409);
  assert.equal((await decide(save)).status, 303);
  assert.match(store.activeBanner("home_top")?.link_url ?? "", /utm_source=storefront_banner/);
  const actions = store.db.prepare("SELECT action FROM audit WHERE proposal_id = ? ORDER BY id").all(pause);
  assert.deepEqual(actions.map((row) => row.action), ["proposed", "approved", "executing", "executed"]);
});

test("Mock MCP serves thirteen scoped tools, data and proposal-only writes over stdio", async (t) => {
  const { app } = fixture(t);
  const http = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolve) => {
    http.close(() => resolve());
    if ("closeAllConnections" in http) http.closeAllConnections();
  }));
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const client = new Client({ name: "mock-mcp-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["mcp/index.ts"], stderr: "pipe",
    env: { ADS_MCP_TOKEN: config.ADS_MCP_TOKEN, ADS_SERVICE_URL: `http://127.0.0.1:${address.port}`, ADS_DATA_SOURCE: "mock" } }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 13);
  assert.ok(!tools.some((tool) => /^(update_|create_|delete_)/.test(tool.name)));
  async function call(name: string, args: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name, arguments: args }) as CallToolResult;
    assert.equal(reply.isError, undefined, JSON.stringify(reply));
    assert.equal(reply.content[0].type, "text");
    return JSON.parse(reply.content[0].text);
  }
  assert.equal((await call("list_ads")).data[2].spend_rm, 180);
  assert.equal((await call("get_true_store_roas")).campaigns.length, 3);
  assert.equal((await call("propose_pause_ad", { ad_id: "mock-a3" })).status, "pending");
  assert.deepEqual(await call("list_banners"), []);
});

test("The pinned upstream stdio package advertises the eight forwarded read tools", async (t) => {
  const client = new Client({ name: "upstream-contract-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(import.meta.resolve("@mikusnuz/meta-ads-mcp"))], stderr: "pipe",
    env: { META_AD_ACCOUNT_ID: "123", META_ADS_ACCESS_TOKEN: "fixture" } }));
  const { tools } = await client.listTools();
  const names = tools.map(({ name }) => name);
  for (const name of ["list_campaigns", "get_campaign", "list_adsets", "list_ads", "get_ad", "get_account_insights", "get_campaign_insights", "get_ad_insights"]) {
    assert.ok(names.includes(name), name);
  }
});
