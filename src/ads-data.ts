import type { Config } from "./config.ts";
import type { Store } from "./store.ts";

export interface Dates { since: string; until: string }
export interface AdReport {
  campaign: string;
  campaign_id: string;
  spend_rm: number;
  meta_purchase_value_rm: number | null;
}
export interface AdsDataProvider {
  campaigns(dates: Dates): Promise<AdReport[]>;
  pauseAd(adId: string): Promise<void>;
  changeDailyBudget(adSetId: string, budgetMinor: number): Promise<void>;
}

export const mockAds = [
  { campaign: "ctwa-raya", campaign_id: "mock-c1", adset_id: "mock-s1", ad_id: "mock-a1", spend_rm: 120, meta_purchase_value_rm: 720, daily_budget_minor: 3000, status: "ACTIVE" },
  { campaign: "catalog-retargeting", campaign_id: "mock-c2", adset_id: "mock-s2", ad_id: "mock-a2", spend_rm: 150, meta_purchase_value_rm: 390, daily_budget_minor: 2500, status: "ACTIVE" },
  { campaign: "prospecting-zero", campaign_id: "mock-c3", adset_id: "mock-s3", ad_id: "mock-a3", spend_rm: 180, meta_purchase_value_rm: 0, daily_budget_minor: 4000, status: "ACTIVE" },
];

export function mockRows(store: Store) {
  return mockAds.map((ad) => {
    const adChange = store.db.prepare("SELECT status FROM mock_ad_changes WHERE id = ?").get(ad.ad_id);
    const setChange = store.db.prepare("SELECT daily_budget_minor FROM mock_ad_changes WHERE id = ?").get(ad.adset_id);
    return { ...ad, status: adChange?.status ?? ad.status, daily_budget_minor: setChange?.daily_budget_minor ?? ad.daily_budget_minor };
  });
}

type GraphRow = Record<string, unknown>;

export function createAdsProvider(store: Store, config: Config, request: typeof fetch = fetch): AdsDataProvider {
  if (config.ADS_DATA_SOURCE === "mock") {
    return {
      async campaigns() { return mockRows(store); },
      async pauseAd(adId) {
        if (!mockAds.some((ad) => ad.ad_id === adId)) throw new Error("Unknown mock ad");
        store.db.prepare(`INSERT INTO mock_ad_changes (id, status) VALUES (?, 'PAUSED')
          ON CONFLICT(id) DO UPDATE SET status = excluded.status`).run(adId);
      },
      async changeDailyBudget(adSetId, budgetMinor) {
        if (!mockAds.some((ad) => ad.adset_id === adSetId)) throw new Error("Unknown mock ad set");
        store.db.prepare(`INSERT INTO mock_ad_changes (id, daily_budget_minor) VALUES (?, ?)
          ON CONFLICT(id) DO UPDATE SET daily_budget_minor = excluded.daily_budget_minor`).run(adSetId, budgetMinor);
      },
    };
  }

  const base = `https://graph.facebook.com/${config.META_GRAPH_VERSION}/`;
  const accountPath = `act_${config.META_AD_ACCOUNT_ID}`;
  async function graph(path: string, query?: Record<string, string>, body?: Record<string, string>) {
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const token = body ? config.META_ADS_WRITE_TOKEN : config.META_ADS_ACCESS_TOKEN;
    if (!token) throw new Error("Meta action token missing");
    const response = await request(url, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(8000),
      ...(body ? { method: "POST", body: new URLSearchParams(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Meta Marketing API returned ${response.status}`);
    }
    return await response.json() as GraphRow;
  }

  async function configuredTarget(id: string, field: "status" | "daily_budget") {
    if (!/^\d+$/.test(id)) throw new Error("Invalid Meta ID");
    const target = await graph(id, { fields: `id,account_id,${field}` });
    if (target.account_id !== config.META_AD_ACCOUNT_ID) throw new Error("Target is outside the configured ad account");
    return target;
  }

  return {
    async campaigns(dates) {
      const account = await graph(accountPath, { fields: "currency,timezone_name" });
      if (account.currency !== "MYR" || account.timezone_name !== "Asia/Kuala_Lumpur") {
        throw new Error("ROI requires a MYR account with the Asia/Kuala_Lumpur reporting time zone");
      }
      const rows: AdReport[] = [];
      let after: string | undefined;
      const seen = new Set<string>();
      do {
        const reply = await graph(`${accountPath}/insights`, {
          level: "campaign", fields: "campaign_id,campaign_name,spend,purchase_roas",
          time_range: JSON.stringify(dates), limit: "100", ...(after ? { after } : {}),
        });
        if (!Array.isArray(reply.data)) throw new Error("Invalid Meta insights response");
        for (const row of reply.data) {
          const spend = Number(row.spend);
          const ratios = Array.isArray(row.purchase_roas) ? row.purchase_roas as { action_type?: string; value?: string }[] : [];
          const ratio = Number(ratios.find((item) => item.action_type === "omni_purchase" || item.action_type === "purchase")?.value);
          if (!Number.isFinite(spend) || typeof row.campaign_name !== "string") continue;
          rows.push({ campaign: row.campaign_name, campaign_id: String(row.campaign_id), spend_rm: spend,
            meta_purchase_value_rm: Number.isFinite(ratio) ? ratio * spend : null });
        }
        const paging = reply.paging as { next?: string; cursors?: { after?: string } } | undefined;
        after = paging?.next ? paging.cursors?.after : undefined;
        if (paging?.next && (!after || seen.has(after))) throw new Error("Invalid Meta insights pagination");
        if (after) seen.add(after);
      } while (after);
      return rows;
    },
    async pauseAd(adId) {
      await configuredTarget(adId, "status");
      if ((await graph(adId, undefined, { status: "PAUSED" })).success !== true) throw new Error("Meta did not confirm the pause");
    },
    async changeDailyBudget(adSetId, budgetMinor) {
      const account = await graph(accountPath, { fields: "currency" });
      if (account.currency !== "MYR") throw new Error("Budget changes require a MYR account");
      const target = await configuredTarget(adSetId, "daily_budget");
      if (!(Number(target.daily_budget) > 0)) throw new Error("Target does not use an ad set daily budget");
      if ((await graph(adSetId, undefined, { daily_budget: String(budgetMinor) })).success !== true) throw new Error("Meta did not confirm the budget change");
    },
  };
}
