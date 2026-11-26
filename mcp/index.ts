import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { bannerChangeSchema, proposalSchema } from "../src/contracts.ts";

const source = z.enum(["mock", "meta"]).default("mock").parse(process.env.ADS_DATA_SOURCE);
const token = z.string().min(16).parse(process.env.ADS_MCP_TOKEN);
const base = z.url({ protocol: /^https?$/ }).parse(process.env.ADS_SERVICE_URL || "http://localhost:8787");
const readToken = process.env.META_ADS_ACCESS_TOKEN ?? "";
const accountId = process.env.META_AD_ACCOUNT_ID ?? "";
const server = new McpServer({ name: "wa-commerce-ads", version: "1.0.0" });

async function api(path: string, body?: unknown) {
  const response = await fetch(new URL(`/internal/mcp/${path}`, base), {
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Ads service returned ${response.status}`);
  }
  return await response.json();
}

function output(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

server.registerTool("get_true_store_roas", {
  description: "Compare Meta-reported and actual storefront ROAS by campaign for a Malaysia reporting window.",
  inputSchema: { days: z.number().int().min(1).max(90).default(30).describe("Number of reporting days, including today") },
}, async ({ days }) => output(await api(`roi?days=${days}`)));

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
server.registerTool("list_banners", {
  description: "List the current storefront banner configurations.",
  inputSchema: { placement: slug.optional().describe("Optional placement, such as home_top") },
}, async ({ placement }) => output(await api(placement ? `banners?placement=${encodeURIComponent(placement)}` : "banners")));

const objectId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const propose = async (input: unknown) => output(await api("proposals", proposalSchema.parse(input)));
server.registerTool("propose_banner_change", {
  description: "Propose saving or deleting a banner for human approval.",
  inputSchema: { change: bannerChangeSchema.describe("Banner upsert or delete operation") },
}, async ({ change }) => propose({ kind: "banner_change", change }));
server.registerTool("propose_pause_ad", {
  description: "Propose pausing one ad for human approval.",
  inputSchema: { ad_id: objectId.describe("Ad ID from list_ads") },
}, async ({ ad_id }) => propose({ kind: "pause_ad", ad_id }));
server.registerTool("propose_budget_change", {
  description: "Propose a new daily budget for one ad set for human approval.",
  inputSchema: { adset_id: objectId.describe("Ad set ID from list_adsets"),
    daily_budget_minor: z.number().int().min(1).max(10_000_000).describe("Daily budget in sen (100 sen = RM 1)") },
}, async (input) => propose({ kind: "budget_change", ...input }));

let upstream: Client | undefined;
let connecting: Promise<Client> | undefined;
async function upstreamClient() {
  if (!readToken || !/^\d+$/.test(accountId)) throw new Error("Meta read token and numeric ad account ID are required");
  if (!connecting) {
    const client = new Client({ name: "wa-commerce-ads-read-proxy", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(import.meta.resolve("@mikusnuz/meta-ads-mcp"))],
      env: { META_ADS_ACCESS_TOKEN: readToken, META_AD_ACCOUNT_ID: accountId },
      stderr: "ignore",
    });
    client.onclose = () => { upstream = undefined; connecting = undefined; };
    connecting = client.connect(transport, { timeout: 8000 }).then(() => { upstream = client; return client; });
    connecting.catch(() => { connecting = undefined; void client.close(); });
  }
  return await connecting;
}

type ReadInput = { campaign_id?: string; adset_id?: string; ad_id?: string; limit?: number; after?: string; date_preset?: string };
type MockAd = { campaign_id: string; adset_id: string; ad_id: string; spend_rm: number; meta_purchase_value_rm: number };
const dates = z.enum(["today", "yesterday", "last_7d", "last_30d", "this_month", "last_month"]).optional()
  .describe("Optional Meta reporting date preset");
const campaignId = objectId.describe("Campaign ID");
const adSetId = objectId.describe("Ad set ID");
const adId = objectId.describe("Ad ID");
const page = { limit: z.number().int().min(1).max(100).optional().describe("Maximum rows"),
  after: z.string().regex(/^[\w+\/=-]{1,1000}$/).optional().describe("Next-page cursor from the preceding call") };

async function query(name: string, input: ReadInput) {
  if (source === "mock") {
    const rows = await api("mock") as MockAd[];
    const selected = rows.filter((ad) => (!input.campaign_id || input.campaign_id === ad.campaign_id)
      && (!input.adset_id || input.adset_id === ad.adset_id) && (!input.ad_id || input.ad_id === ad.ad_id));
    if (name === "get_campaign" || name === "get_ad") return output(selected[0] ?? null);
    if (name === "get_account_insights") {
      return output({ currency: "MYR", spend_rm: selected.reduce((sum, ad) => sum + ad.spend_rm, 0), data: selected });
    }
    const offset = input.after && /^\d{1,2}$/.test(input.after) ? Number(input.after) : 0;
    const end = offset + (input.limit ?? 25);
    return output({ data: selected.slice(offset, end), ...(end < selected.length ? { paging: { cursors: { after: String(end) } } } : {}) });
  }
  if ([input.campaign_id, input.adset_id, input.ad_id].some((id) => id !== undefined && !/^\d+$/.test(id))) {
    throw new Error("Meta object IDs must be numeric");
  }
  const client = await upstreamClient();
  const result = await client.callTool({ name, arguments: { ...input } }, undefined, { timeout: 25_000 }) as CallToolResult;
  const first = result.content[0];
  if (result.isError || first?.type !== "text") throw new Error("Meta read tool failed");
  const redacted = first.text.replaceAll(readToken, "[redacted]").replaceAll(encodeURIComponent(readToken), "[redacted]");
  const resultData = JSON.parse(redacted);
  if (resultData?.paging) {
    delete resultData.paging.next;
    delete resultData.paging.previous;
  }
  return output(resultData);
}

// Forward only this fixed list of read calls to the pinned upstream executable.
server.registerTool("list_campaigns", { description: "List campaigns in the selected data source.", inputSchema: page },
  (input) => query("list_campaigns", input));
server.registerTool("get_campaign", { description: "Read a campaign by ID.", inputSchema: { campaign_id: campaignId } },
  (input) => query("get_campaign", input));
server.registerTool("list_adsets", { description: "List ad sets, optionally for one campaign.", inputSchema: { ...page, campaign_id: campaignId.optional() } },
  (input) => query("list_adsets", input));
server.registerTool("list_ads", { description: "List ads, optionally for a campaign or ad set.",
  inputSchema: { ...page, campaign_id: campaignId.optional(), adset_id: adSetId.optional() } }, (input) => query("list_ads", input));
server.registerTool("get_ad", { description: "Read an ad by ID.", inputSchema: { ad_id: adId } }, (input) => query("get_ad", input));
server.registerTool("get_account_insights", { description: "Read account-level ad performance.", inputSchema: { date_preset: dates } },
  (input) => query("get_account_insights", input));
server.registerTool("get_campaign_insights", { description: "Read campaign-level ad performance.",
  inputSchema: { campaign_id: campaignId, date_preset: dates } }, (input) => query("get_campaign_insights", input));
server.registerTool("get_ad_insights", { description: "Read ad-level performance.", inputSchema: { ad_id: adId, date_preset: dates } },
  (input) => query("get_ad_insights", input));

const transport = new StdioServerTransport();
await server.connect(transport);
server.server.onclose = () => { void upstream?.close(); };
