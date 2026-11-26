import { z } from "zod";

const optional = z.string().trim().default("");
const origin = z.url({ protocol: /^https?$/ }).transform((value) => new URL(value).origin);
const digits = z.string().regex(/^\d+$/).or(z.literal("")).default("");
const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  ADS_BIND_HOST: z.string().min(1).default("127.0.0.1"),
  ADS_DB_PATH: z.string().min(1).default("data/ads.sqlite"),
  ADS_WEBHOOK_SECRET: z.string().trim().min(16),
  ADS_ADMIN_USER: z.string().trim().regex(/^[^:\s]+$/),
  ADS_ADMIN_PASSWORD: z.string().min(16),
  ADS_MCP_TOKEN: optional.refine((value) => !value || value.length >= 16),
  STOREFRONT_ORIGIN: origin.default("http://localhost:3000"),
  CAPI_MODE: z.enum(["dry_run", "test", "live"]).default("dry_run"),
  ADS_DATA_SOURCE: z.enum(["mock", "meta"]).default("mock"),
  ACTION_MODE: z.enum(["proposal", "auto"]).default("proposal"),
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default("v26.0"),
  META_CAPI_DATASET_ID: digits,
  META_CAPI_TOKEN: optional,
  META_TEST_EVENT_CODE: optional,
  META_PAGE_ID: digits,
  META_AD_ACCOUNT_ID: digits,
  META_ADS_ACCESS_TOKEN: optional,
  META_ADS_WRITE_TOKEN: optional,
  OUTBOX_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1000),
});

export type Config = z.infer<typeof schema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = schema.parse(env);
  if (config.CAPI_MODE !== "dry_run" && (!config.META_CAPI_DATASET_ID || !config.META_CAPI_TOKEN)) {
    throw new Error("Test and live CAPI modes require a dataset ID and CAPI token");
  }
  if (config.CAPI_MODE === "test" && !config.META_TEST_EVENT_CODE) throw new Error("Test mode requires META_TEST_EVENT_CODE");
  if (config.ADS_DATA_SOURCE === "meta" && (!config.META_AD_ACCOUNT_ID || !config.META_ADS_ACCESS_TOKEN)) {
    throw new Error("The Meta data source requires an ad account ID and read token");
  }
  return config;
}
