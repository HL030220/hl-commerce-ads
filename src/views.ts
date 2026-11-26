import type { Config } from "./config.ts";
import type { Banner } from "./contracts.ts";
import type { report } from "./report.ts";
import type { Store } from "./store.ts";

function esc(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

const rm = new Intl.NumberFormat("en-MY", { style: "currency", currency: "MYR", currencyDisplay: "narrowSymbol" });
const amount = (value: number | null) => value === null ? "—" : rm.format(value);
const roas = (value: number | null) => value === null ? "—" : `${value.toFixed(2)}×`;
const nowText = (value: unknown) => new Date(Number(value)).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur" });

export function dashboard(store: Store, config: Config, csrf: string, summary: Awaited<ReturnType<typeof report>>, days: number) {
  const csrfInput = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const bannerForm = (banner?: Banner) => `<form method="post" action="/admin/banners" class="fields">
    ${csrfInput}
    <label>Slug<input name="slug" value="${esc(banner?.slug)}" pattern="[a-z0-9][a-z0-9_-]{0,79}" required ${banner ? "readonly" : ""}></label>
    <label>Placement<input name="placement" value="${esc(banner?.placement ?? "home_top")}" pattern="[a-z0-9][a-z0-9_-]{0,79}" required></label>
    <label>Image URL<input type="url" name="image_url" value="${esc(banner?.image_url)}" required></label>
    <label>Alt text<input name="alt" value="${esc(banner?.alt)}" maxlength="512" required></label>
    <label>Link URL<input type="url" name="link_url" value="${esc(banner?.link_url)}"></label>
    <label class="check"><input name="enabled" type="checkbox" ${banner?.enabled ? "checked" : ""}> Enabled</label>
    <div class="buttons"><button name="operation" value="save">${banner ? "Save changes" : "Add banner"}</button>
    ${banner ? '<button class="secondary" name="operation" value="delete" formnovalidate>Delete</button>' : ""}</div>
  </form>`;
  const deliveryRows = store.db.prepare(`SELECT event_id, attempt, state, payload, http_code, response, attempted_at
    FROM deliveries ORDER BY attempted_at DESC, event_id DESC, attempt DESC LIMIT 30`).all();
  const audit = store.db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 30").all();
  const sourceRows = summary.sources.map(({ source, campaign, orders, revenue_rm, capi_status }) => `<tr>
    <td>${esc(source)}</td><td>${esc(campaign || "—")}</td><td>${orders}</td><td>${amount(revenue_rm)}</td>
    <td>${Object.entries(capi_status).map(([status, count]) => `${esc(status)} ${count}`).join(", ")}</td></tr>`).join("");
  const campaignRows = summary.campaigns.map((row) => `<tr><td>${esc(row.campaign)}</td><td>${amount(row.spend_rm)}</td>
    <td>${amount(row.store_revenue_rm)}</td><td>${roas(row.meta_roas)}</td><td>${roas(row.store_roas)}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Commerce Ads</title>
  <style>
  :root{color-scheme:light;font:16px/1.5 system-ui,sans-serif;color:#1c2a27;background:#f3f6f2;--green:#195948;--line:#d8e1db}
  body{margin:0}header{background:#123b31;color:#fff;padding:24px max(20px,calc((100% - 1120px)/2));display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap}
  h1,h2{line-height:1.15;margin:0 0 14px}h1{font-size:1.55rem;margin:0}h2{font-size:1.3rem}p{margin:0 0 14px}nav{display:flex;gap:16px;flex-wrap:wrap}nav a{color:#fff}
  main{max-width:1120px;margin:auto;padding:24px 18px 48px}section{background:#fff;border:1px solid var(--line);border-radius:12px;padding:22px;margin-bottom:16px}
  .intro{display:flex;gap:16px;flex-wrap:wrap;justify-content:space-between;align-items:center}.intro p{color:#485c52}
  .scroll{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left}th,td{padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{background:#edf4ef;white-space:nowrap}tr:last-child td{border-bottom:0}
  .fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:12px;padding:14px 0;border-top:1px solid var(--line)}label{display:grid;gap:4px}.check{display:flex;align-items:center;gap:6px}
  input,button{box-sizing:border-box;font:inherit;border:1px solid #9eafa5;border-radius:6px;padding:6px 9px;min-width:0}input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #23835f;outline-offset:2px}button{background:var(--green);color:white;cursor:pointer}.secondary{background:white;color:#244c3d}.buttons{display:flex;align-items:end;gap:8px;flex-wrap:wrap}
  details{padding:7px 0}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.85rem;margin:10px 0}small{color:#485c52}
  </style></head><body><header><h1>Commerce Ads</h1><nav aria-label="Dashboard sections"><a href="#roi">ROI</a><a href="#banners">Banners</a><a href="#proposals">Proposals</a><a href="#deliveries">CAPI deliveries</a></nav></header>
  <main><section id="roi"><div class="intro"><div><h2>Campaign return</h2><p>Storefront last click. Revenue is before cancellations and refunds.</p>
  <p>${esc(summary.dates.since)} to ${esc(summary.dates.until)} · Malaysia time · ${config.ADS_DATA_SOURCE === "mock" ? "Simulated ad spend" : "Meta ad spend"}</p></div>
  <form action="/admin"><label>Reporting days<input type="number" name="days" min="1" max="90" value="${days}"></label><button>Apply</button></form></div>
  ${summary.ads_error ? "<p>Ad spend is unavailable. Store revenue is still shown.</p>" : ""}
  ${summary.excluded_currencies.length ? `<p>Orders in ${esc(summary.excluded_currencies.join(", "))} are outside the RM totals.</p>` : ""}
  <div class="scroll"><table><thead><tr><th>Campaign</th><th>Spend</th><th>Store revenue</th><th>Meta-reported ROAS</th><th>Actual storefront ROAS</th></tr></thead>
  <tbody>${campaignRows || '<tr><td colspan="5">No campaign data.</td></tr>'}</tbody></table></div></section>
  <section><h2>Orders by attribution</h2><div class="scroll"><table><thead><tr><th>UTM source</th><th>UTM campaign</th><th>Orders</th><th>Revenue</th><th>CAPI status</th></tr></thead>
  <tbody>${sourceRows || '<tr><td colspan="5">No orders in the selected period.</td></tr>'}</tbody></table></div></section>
  <section id="banners"><h2>Banners</h2>${store.listBanners().map(bannerForm).join("")}${bannerForm()}</section>
  <section id="proposals"><h2>Proposals</h2><p>Action mode <strong>${esc(config.ACTION_MODE)}</strong></p>
  ${store.listProposals().map((row) => `<details ${row.status === "pending" ? "open" : ""}><summary>${esc(JSON.parse(row.input).kind)} · ${esc(row.status)} · ${nowText(row.created_at)}</summary>
    <pre>${esc(JSON.stringify(JSON.parse(row.input), null, 2))}</pre>
    ${row.status === "pending" || (row.status === "approved" && config.ACTION_MODE === "auto") ? `<form class="buttons" action="/admin/proposals/${esc(row.id)}" method="post">${csrfInput}
    <button name="decision" value="approve">${row.status === "pending" ? "Approve" : "Execute approved"}</button>
    ${row.status === "pending" ? '<button class="secondary" name="decision" value="reject">Reject</button>' : ""}</form>` : ""}</details>`).join("") || "<p>No proposals.</p>"}
  </section><section id="deliveries"><h2>Recent CAPI deliveries</h2><p>Mode <strong>${esc(config.CAPI_MODE)}</strong></p>
  ${deliveryRows.map((row) => `<details><summary>${esc(row.event_id)} · attempt ${esc(row.attempt)} · ${esc(row.state)} · ${nowText(row.attempted_at)}</summary>
    ${row.http_code === null ? "" : `<p>HTTP ${esc(row.http_code)} · ${esc(row.response)}</p>`}
    ${row.payload ? `<pre>${esc(JSON.stringify(JSON.parse(String(row.payload)), null, 2))}</pre>` : ""}</details>`).join("") || "<p>No deliveries yet.</p>"}</section>
  <section><h2>Recent audit activity</h2><div class="scroll"><table><thead><tr><th>Time (MYT)</th><th>Action</th><th>Actor</th><th>Proposal</th></tr></thead><tbody>
  ${audit.map((row) => `<tr><td>${nowText(row.occurred_at)}</td><td>${esc(row.action)}</td><td>${esc(row.actor)}</td><td>${esc(row.proposal_id ?? "—")}</td></tr>`).join("") || '<tr><td colspan="4">No audit activity.</td></tr>'}</tbody></table></div></section></main></body></html>`;
}
