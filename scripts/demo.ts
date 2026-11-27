import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readConfig } from "../src/config.ts";

const config = readConfig();
assert.equal(config.ADS_DATA_SOURCE, "mock", "The demo requires mock ads data");
assert.equal(config.CAPI_MODE, "dry_run", "The demo requires dry_run delivery");
assert.equal(config.ACTION_MODE, "auto", "The demo requires mock actions after human approval");
const ads = new URL(process.env.ADS_SERVICE_URL || "http://localhost:8787").origin;
const shop = config.STOREFRONT_ORIGIN;
assert.ok([ads, shop].every((url) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)),
  "Use an isolated loopback storefront and ads service for this demo");
const image = process.env.DEMO_IMAGE_URL || "https://images.unsplash.com/photo-1447933601403-0c6688de566e?auto=format&fit=crop&w=1200&h=320&q=80";
const admin = `Basic ${Buffer.from(`${config.ADS_ADMIN_USER}:${config.ADS_ADMIN_PASSWORD}`).toString("base64")}`;
const bannerApi = `${ads}/api/banners?placement=home_top`;
const campaign = "catalog-retargeting";
const alt = "Malaysian coffee offer";
const browserAgent = "Commerce Ads demonstration browser/1.0";
const client = new Client({ name: "commerce-ads-demo", version: "1.0.0" });

async function tool(name: string, args: Record<string, unknown> = {}) {
  const reply = await client.callTool({ name, arguments: args }) as CallToolResult;
  assert.ok(!reply.isError && reply.content[0]?.type === "text", `${name} failed`);
  return JSON.parse(reply.content[0].text);
}

async function page() {
  const response = await fetch(`${ads}/admin`, { headers: { Authorization: admin } });
  assert.equal(response.status, 200);
  return await response.text();
}

async function approve(id: string, csrf: string) {
  const response = await fetch(`${ads}/admin/proposals/${id}`, {
    method: "POST", redirect: "manual", headers: { Authorization: admin },
    body: new URLSearchParams({ csrf, decision: "approve" }),
  });
  assert.equal(response.status, 303);
  await response.body?.cancel();
}

class Session {
  cookies = new Map<string, string>();

  async request(url: string, body?: unknown) {
    const cookie = [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
    const response = await fetch(url, {
      headers: { cookie, "User-Agent": browserAgent, ...(body === undefined ? {} : { Origin: shop, "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      redirect: "error",
    });
    for (const header of response.headers.getSetCookie()) {
      if (/;\s*Path=\/api\/checkout\/details(?:\s*;|$)/i.test(header)) continue;
      const [pair] = header.split(";");
      const [name, value] = pair.split("=", 2);
      if (!value || /;\s*Max-Age=0(?:\s*;|$)/i.test(header)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    assert.equal(response.status, 200, `${new URL(url).pathname} did not return 200`);
    return response;
  }

  async json(path: string, body?: unknown) {
    return await (await this.request(`${shop}/api/${path}`, body)).json();
  }
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["mcp/index.ts"], stderr: "pipe",
    env: { ADS_DATA_SOURCE: "mock", ADS_SERVICE_URL: ads, ADS_MCP_TOKEN: config.ADS_MCP_TOKEN } }));
  const getBanner = () => fetch(bannerApi, { headers: { Origin: shop }, cache: "no-store" });
  assert.equal((await getBanner()).status, 204, "Start with an empty home_top placement");
  const before = await tool("get_true_store_roas");
  const { data: adsList } = await tool("list_ads");
  const weakAd = adsList.find((row: { status: string; spend_rm: number; meta_purchase_value_rm: number }) =>
    row.status === "ACTIVE" && row.spend_rm >= 180 && row.meta_purchase_value_rm === 0);
  assert.ok(weakAd, "The zero-purchase ad must be active on a fresh demo database");
  const pause = await tool("propose_pause_ad", { ad_id: weakAd.ad_id });
  const show = await tool("propose_banner_change", { change: { operation: "save", banner: {
    slug: campaign, placement: "home_top", image_url: image, alt, link_url: shop, enabled: true,
  } } });
  assert.equal(pause.status, "pending");
  assert.equal(show.status, "pending");
  assert.equal((await getBanner()).status, 204);
  console.log(JSON.stringify({ mcp: "two pending proposals", mock_spend_rm: weakAd.spend_rm, attributed_purchases: 0 }));

  const html = await page();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(html)?.[1];
  assert.ok(csrf && html.includes(pause.id) && html.includes(show.id));
  // This fixture acts as the dashboard operator through the same authenticated form endpoints.
  await approve(pause.id, csrf);
  await approve(show.id, csrf);
  assert.equal((await tool("get_ad", { ad_id: weakAd.ad_id })).status, "PAUSED");

  const publicBanner = await getBanner();
  assert.equal(publicBanner.status, 200);
  assert.equal(publicBanner.headers.get("access-control-allow-origin"), shop);
  const { link_url } = await publicBanner.json();
  assert.equal(new URL(link_url).searchParams.get("utm_source"), "storefront_banner");
  const storefront = new Session();
  const home = await (await storefront.request(shop)).text();
  assert.ok(home.includes(`${ads}/api/banners`), "Storefront must receive the Banner API URL at runtime");
  await (await storefront.request(link_url)).text();
  assert.ok(storefront.cookies.get("sf_ads_attribution"));
  console.log(JSON.stringify({ dashboard: "two approvals executed", banner_api: publicBanner.status, placement: "home_top" }));

  const { products } = await storefront.json("catalog");
  const variant = products.find((entry: { title: string }) => entry.title === "Malaysian Coffee")?.variants?.[0] ?? products[0]?.variants?.[0];
  assert.ok(variant?.id, "The isolated storefront must have seeded products");
  await storefront.json("cart/items", { variantId: variant.id, quantity: 2 });
  const details = await storefront.json("checkout/details", {
    email: "ads-demo@example.test", whatsapp_opt_in: false,
    shipping_address: { first_name: "Demo", last_name: "Buyer", address_1: "12 Demo Street",
      city: "Kuala Lumpur", province: "Kuala Lumpur", postal_code: "50000", country_code: "my", phone: "+60123456789" },
  });
  const payment = await storefront.json("checkout/payment-session", { shippingOptionId: details.shippingOptions[0].id });
  assert.equal(payment.mode, "demo", "The storefront must use the system test payment provider");
  const { order } = await storefront.json("checkout/complete", {});
  assert.ok(order?.display_id && order?.total > 0);

  const revenue = (report: { sources: { source: string; campaign: string; revenue_rm: number }[] }) =>
    report.sources.find((row) => row.source === "storefront_banner" && row.campaign === campaign)?.revenue_rm ?? 0;
  const deadline = Date.now() + 20_000;
  do {
    const after = await tool("get_true_store_roas");
    const current = after.sources.find((row: { source: string; campaign: string }) => row.source === "storefront_banner" && row.campaign === campaign);
    if (current?.capi_status?.dry_run && Math.abs(revenue(after) - revenue(before) - order.total) < 0.001) {
      const dashboard = await page();
      assert.ok(dashboard.includes("&quot;event_name&quot;: &quot;Purchase&quot;"));
      assert.ok(dashboard.includes("&quot;ph&quot;"));
      assert.ok(dashboard.includes(`&quot;client_user_agent&quot;: &quot;${browserAgent}&quot;`));
      console.log(JSON.stringify({ demo_order_number: order.display_id, attribution: current.source,
        increase_rm: order.total, capi: "dry_run", evidence: "Purchase and hashed phone visible to the operator" }));
      break;
    }
    assert.ok(Date.now() < deadline, "The order did not reach the ads dashboard and CAPI dry run");
    await delay(250);
  } while (true);
} finally {
  await client.close();
}
