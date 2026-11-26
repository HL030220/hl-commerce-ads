import type { AdsDataProvider, Dates } from "./ads-data.ts";
import type { OrderEvent } from "./contracts.ts";
import type { Store } from "./store.ts";

const day = 86_400_000;
const myOffset = 8 * 3600_000;

export function reportingDates(days = 30, now = Date.now()): Dates {
  return {
    since: new Date(now + myOffset - (days - 1) * day).toISOString().slice(0, 10),
    until: new Date(now + myOffset).toISOString().slice(0, 10),
  };
}

interface Sales { orders: number; revenue_rm: number; capi_status: Record<string, number> }

export async function report(store: Store, provider: AdsDataProvider, dates: Dates) {
  const begin = Date.parse(dates.since) - myOffset;
  const end = Date.parse(dates.until) - myOffset + day;
  const rows = store.db.prepare(`SELECT o.payload, q.status FROM orders o JOIN outbox q USING(event_id)
    WHERE o.ordered_at >= ? AND o.ordered_at < ?`).all(begin, end);
  const bySource = new Map<string, Sales & { source: string; campaign: string }>();
  const byCampaign = new Map<string, number>();
  const excludedCurrencies = new Set<string>();
  for (const row of rows) {
    const { order }: OrderEvent = JSON.parse(String(row.payload));
    if (order.currency_code.toUpperCase() !== "MYR") {
      excludedCurrencies.add(order.currency_code.toUpperCase());
      continue;
    }
    const { utm_source, utm_campaign, ctwa_clid, fbclid, gclid, utm_medium, utm_content } = order.attribution;
    const source = ctwa_clid ? "whatsapp_ctwa" : utm_source ?? (fbclid ? "meta" : gclid ? "google" :
      utm_campaign || utm_medium || utm_content ? "unclassified" : "direct");
    const campaign = utm_campaign ?? "";
    const key = JSON.stringify([source, campaign]);
    const totals = bySource.get(key) ?? { source, campaign, orders: 0, revenue_rm: 0, capi_status: {} };
    const minor = Math.round(order.total * 100);
    totals.orders += 1;
    totals.revenue_rm += minor;
    const status = String(row.status);
    totals.capi_status[status] = (totals.capi_status[status] ?? 0) + 1;
    bySource.set(key, totals);
    if (campaign) byCampaign.set(campaign, (byCampaign.get(campaign) ?? 0) + minor);
  }
  const spend = new Map<string, { spend_rm: number; reported: number; complete: boolean }>();
  let ads_error = false;
  try {
    for (const ad of await provider.campaigns(dates)) {
      const totals = spend.get(ad.campaign) ?? { spend_rm: 0, reported: 0, complete: true };
      totals.spend_rm += ad.spend_rm;
      totals.reported += ad.meta_purchase_value_rm ?? 0;
      totals.complete &&= ad.meta_purchase_value_rm !== null;
      spend.set(ad.campaign, totals);
    }
  } catch {
    ads_error = true;
  }
  return {
    dates,
    excluded_currencies: [...excludedCurrencies].sort(),
    ads_error,
    sources: [...bySource.values()].map((row) => ({ ...row, revenue_rm: row.revenue_rm / 100 }))
      .sort((a, b) => a.source.localeCompare(b.source) || a.campaign.localeCompare(b.campaign)),
    campaigns: [...new Set([...spend.keys(), ...byCampaign.keys()])].sort().map((campaign) => {
      const totals = spend.get(campaign);
      const revenue = (byCampaign.get(campaign) ?? 0) / 100;
      const cost = totals?.spend_rm ?? null;
      return {
        campaign, spend_rm: cost, store_revenue_rm: revenue,
        meta_roas: cost && totals?.complete ? totals.reported / cost : null,
        store_roas: cost ? revenue / cost : null,
      };
    }),
  };
}
