import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { createAdsProvider, mockRows, type AdsDataProvider } from "./ads-data.ts";
import type { Config } from "./config.ts";
import { bannerChangeSchema, orderEventSchema, proposalSchema } from "./contracts.ts";
import { report, reportingDates } from "./report.ts";
import type { Store } from "./store.ts";
import { dashboard } from "./views.ts";

function equal(a: string, b: string) {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

function signatureValid(header: string, body: Buffer, secret: string, now: number) {
  const signature = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!signature || Math.abs(Math.floor(now / 1000) - Number(signature[1])) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${signature[1]}.`).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature[2], "hex"));
}

export function createApp(store: Store, config: Config, provider: AdsDataProvider = createAdsProvider(store, config), clock = Date.now) {
  const app = new Hono();
  const adminCredentials = `${config.ADS_ADMIN_USER}:${config.ADS_ADMIN_PASSWORD}`;
  const csrf = createHmac("sha256", config.ADS_ADMIN_PASSWORD).update(`dashboard-csrf:${config.ADS_ADMIN_USER}`).digest("hex");
  const actor = config.ADS_ADMIN_USER;
  const bodySize = bodyLimit({ maxSize: 16_384, onError: (c) => c.text("Request body too large", 413) });
  const daysSchema = z.coerce.number().int().min(1).max(90).default(30);

  app.onError((_error, c) => {
    console.error("Ads request failed");
    return c.json({ error: "Internal server error" }, 500);
  });
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.post("/webhooks/orders", async (c, next) => {
    if (!equal(c.req.header("X-Ads-Webhook-Secret") ?? "", config.ADS_WEBHOOK_SECRET)) return c.text("Unauthorized", 401);
    await next();
  }, bodySize, async (c) => {
    const body = Buffer.from(await c.req.arrayBuffer());
    const signature = c.req.header("X-Ads-Signature");
    if (signature !== undefined && !signatureValid(signature, body, config.ADS_WEBHOOK_SECRET, clock())) {
      return c.text("Invalid signature", 401);
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return c.text("Invalid JSON", 400);
    }
    const event = orderEventSchema.safeParse(value);
    if (!event.success) return c.text("Invalid order event or schema version", 400);
    const inserted = store.accept(event.data, clock());
    return c.json({ status: inserted ? "accepted" : "duplicate" }, inserted ? 202 : 200);
  });

  app.use("/api/banners", async (c, next) => {
    c.header("Vary", "Origin");
    const origin = c.req.header("Origin");
    if (origin && origin !== config.STOREFRONT_ORIGIN) return c.text("Origin not allowed", 403);
    if (origin) c.header("Access-Control-Allow-Origin", origin);
    c.header("Cache-Control", "public, max-age=30");
    await next();
  });
  app.options("/api/banners", (c) => {
    c.header("Access-Control-Allow-Methods", "GET, OPTIONS");
    return c.body(null, 204);
  });
  app.get("/api/banners", (c) => {
    const placement = c.req.query("placement") ?? "home_top";
    if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(placement)) return c.text("Invalid placement", 400);
    const banner = store.activeBanner(placement);
    if (!banner) return c.body(null, 204);
    const { image_url, alt, link_url } = banner;
    return c.json({ image_url, alt, ...(link_url ? { link_url } : {}) });
  });

  app.use("/admin/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    c.header("Referrer-Policy", "no-referrer");
    const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    if (!encoded || !equal(Buffer.from(encoded, "base64").toString("utf8"), adminCredentials)) {
      c.header("WWW-Authenticate", 'Basic realm="Ads dashboard", charset="UTF-8"');
      return c.text("Authentication required", 401);
    }
    await next();
  });
  app.get("/", (c) => c.redirect("/admin"));
  app.get("/admin", async (c) => {
    const days = daysSchema.safeParse(c.req.query("days"));
    if (!days.success) return c.text("Invalid reporting period", 400);
    const summary = await report(store, provider, reportingDates(days.data, clock()));
    return c.html(dashboard(store, config, csrf, summary, days.data));
  });
  app.post("/admin/banners", bodySize, async (c) => {
    const form = await c.req.parseBody();
    if (typeof form.csrf !== "string" || !equal(form.csrf, csrf)) return c.text("Invalid CSRF token", 403);
    const change = bannerChangeSchema.safeParse(form.operation === "delete" ? { operation: "delete", slug: form.slug }
      : { operation: form.operation, banner: { slug: form.slug, placement: form.placement, image_url: form.image_url,
        alt: form.alt, link_url: form.link_url || undefined, enabled: form.enabled === "on" } });
    if (!change.success) return c.text("Invalid banner fields", 400);
    store.transaction(() => {
      if (change.data.operation === "delete") store.deleteBanner(change.data.slug);
      else store.saveBanner(change.data.banner);
      store.audit(null, `admin_banner_${change.data.operation}:${change.data.operation === "delete" ? change.data.slug : change.data.banner.slug}`, actor);
    });
    return c.redirect("/admin#banners", 303);
  });

  app.post("/admin/proposals/:id", bodySize, async (c) => {
    const form = await c.req.parseBody();
    if (typeof form.csrf !== "string" || !equal(form.csrf, csrf)) return c.text("Invalid CSRF token", 403);
    const id = c.req.param("id");
    const proposal = store.proposal(id);
    if (!proposal) return c.text("Proposal not found", 404);
    if (form.decision === "reject") {
      if (!store.transition(id, "pending", "rejected", actor)) return c.text("Proposal already decided", 409);
      return c.redirect("/admin#proposals", 303);
    }
    if (form.decision !== "approve") return c.text("Invalid decision", 400);
    if (proposal.status === "pending") {
      if (!store.transition(id, "pending", "approved", actor)) return c.text("Proposal already decided", 409);
    } else if (proposal.status !== "approved" || config.ACTION_MODE !== "auto") {
      return c.text("Proposal already decided", 409);
    }
    const action = proposalSchema.parse(JSON.parse(proposal.input));
    const canExecute = config.ACTION_MODE === "auto" && (action.kind === "banner_change" || config.ADS_DATA_SOURCE === "mock" || config.META_ADS_WRITE_TOKEN);
    if (!canExecute) return c.redirect("/admin#proposals", 303);

    if (!store.transition(id, "approved", "executing", actor)) return c.text("Proposal already executing", 409);
    try {
      if (action.kind === "banner_change") {
        store.transaction(() => {
          if (action.change.operation === "delete") store.deleteBanner(action.change.slug);
          else store.saveBanner(action.change.banner);
          store.db.prepare("UPDATE proposals SET status = 'executed', updated_at = ? WHERE id = ?").run(clock(), id);
          store.audit(id, "executed", actor);
        });
      } else {
        if (action.kind === "pause_ad") await provider.pauseAd(action.ad_id);
        else await provider.changeDailyBudget(action.adset_id, action.daily_budget_minor);
        store.transition(id, "executing", "executed", actor);
      }
    } catch {
      store.transition(id, "executing", "failed", actor);
    }
    return c.redirect("/admin#proposals", 303);
  });

  app.use("/internal/mcp/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!config.ADS_MCP_TOKEN || !equal(c.req.header("Authorization") ?? "", `Bearer ${config.ADS_MCP_TOKEN}`)) {
      return c.text("Unauthorized", 401);
    }
    await next();
  });
  app.get("/internal/mcp/roi", async (c) => {
    const days = daysSchema.safeParse(c.req.query("days"));
    if (!days.success) return c.text("Invalid reporting period", 400);
    return c.json(await report(store, provider, reportingDates(days.data, clock())));
  });
  app.get("/internal/mcp/banners", (c) => c.json(store.listBanners(c.req.query("placement"))));
  app.get("/internal/mcp/mock", (c) => config.ADS_DATA_SOURCE === "mock" ? c.json(mockRows(store)) : c.text("Mock provider disabled", 404));
  app.post("/internal/mcp/proposals", bodySize, async (c) => {
    const candidate = proposalSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!candidate.success) return c.text("Invalid proposal", 400);
    return c.json({ id: store.propose(candidate.data), status: "pending" }, 201);
  });
  return app;
}
