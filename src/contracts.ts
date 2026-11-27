import { z } from "zod";

const text = z.string().trim().min(1).max(512).regex(/^[^\p{Cc}]+$/u);
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const httpUrl = z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
});

export const attributionSchema = z.object({
  utm_source: text, utm_medium: text, utm_campaign: text, utm_content: text,
  fbclid: text, gclid: text, ctwa_clid: z.string().regex(/^[A-Za-z0-9_./+=-]{1,512}$/),
  source_id: z.string().regex(/^\d{1,32}$/), fbclid_ts: z.string().regex(/^\d{13}$/),
}).partial().strict().refine((value) => !value.source_id || Boolean(value.ctwa_clid));

export const orderEventSchema = z.strictObject({
  schema_version: z.literal(1),
  event: z.literal("order.placed"),
  event_id: z.string().max(144),
  timestamp: z.iso.datetime({ offset: true }),
  order: z.strictObject({
    id,
    display_id: z.number().int().nonnegative(),
    currency_code: z.string().regex(/^[a-z]{3}$/i),
    total: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER / 100),
    items_count: z.number().int().nonnegative(),
    attribution: attributionSchema,
    client_user_agent: z.string().regex(/^[\x20-\x7e]{1,512}$/).refine((value) => value.trim() === value).optional(),
    ctwa_status: z.enum(["pending", "resolved"]).optional(),
  }),
  customer: z.strictObject({ phone_sha256: z.string().regex(/^[\da-f]{64}$/) }).optional(),
}).refine((data) => data.event_id === `order.placed:${data.order.id}`)
  .refine(({ order }) => order.ctwa_status !== "pending" || !order.attribution.ctwa_clid);
export type OrderEvent = z.infer<typeof orderEventSchema>;

export const bannerSchema = z.strictObject({
  slug, placement: slug, image_url: httpUrl, alt: text, link_url: httpUrl.optional(), enabled: z.boolean(),
});
export type Banner = z.infer<typeof bannerSchema>;

export const bannerChangeSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("save"), banner: bannerSchema }),
  z.strictObject({ operation: z.literal("delete"), slug }),
]);
export const proposalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("banner_change"), change: bannerChangeSchema }),
  z.strictObject({ kind: z.literal("pause_ad"), ad_id: id }),
  z.strictObject({ kind: z.literal("budget_change"), adset_id: id, daily_budget_minor: z.number().int().min(1).max(10_000_000) }),
]);
export type ProposalInput = z.infer<typeof proposalSchema>;

export function withBannerUtm(banner: Banner): Banner {
  if (!banner.link_url) return banner;
  const url = new URL(banner.link_url);
  for (const [key, value] of Object.entries({ utm_source: "storefront_banner", utm_medium: "banner", utm_campaign: banner.slug })) {
    if (!url.searchParams.has(key)) url.searchParams.set(key, value);
  }
  return { ...banner, link_url: url.href };
}
