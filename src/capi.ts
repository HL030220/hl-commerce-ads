import type { Config } from "./config.ts";
import type { OrderEvent } from "./contracts.ts";
import type { AttemptResult, Store } from "./store.ts";

const sevenDays = 7 * 24 * 60 * 60 * 1000;
const maxAttempts = 6;

export function purchase(event: OrderEvent, config: Config) {
  const { ctwa_clid, fbclid, fbclid_ts } = event.order.attribution;
  const phone = event.customer?.phone_sha256;
  if (!ctwa_clid && !fbclid && !phone) return;

  const orderedAt = Date.parse(event.timestamp);
  const clickTime = fbclid_ts && Number(fbclid_ts) <= orderedAt ? fbclid_ts : orderedAt;
  return {
    event_name: "Purchase",
    event_id: event.event_id,
    event_time: Math.floor(orderedAt / 1000),
    action_source: ctwa_clid ? "business_messaging" : "website",
    ...(ctwa_clid ? { messaging_channel: "whatsapp" } : { event_source_url: `${config.STOREFRONT_ORIGIN}/checkout` }),
    user_data: {
      ...(ctwa_clid ? { ctwa_clid, ...(config.META_PAGE_ID ? { page_id: config.META_PAGE_ID } : {}) }
        : fbclid ? { fbc: `fb.1.${clickTime}.${fbclid}` } : {}),
      ...(!ctwa_clid && event.order.client_user_agent ? { client_user_agent: event.order.client_user_agent } : {}),
      ...(phone ? { ph: [phone] } : {}),
    },
    custom_data: { value: event.order.total, currency: event.order.currency_code.toUpperCase() },
  };
}

function graphSummary(value: unknown) {
  const result = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const error = result.error && typeof result.error === "object" ? result.error as Record<string, unknown> : {};
  return {
    ...(typeof result.events_received === "number" ? { events_received: result.events_received } : {}),
    ...(typeof error.code === "number" ? { error_code: error.code } : {}),
    ...(typeof error.error_subcode === "number" ? { error_subcode: error.error_subcode } : {}),
    ...(error.is_transient === true ? { transient: true } : {}),
  };
}

export function createWorker(store: Store, config: Config, request: typeof fetch = fetch, clock = Date.now) {
  let running = false;
  return async function tick(): Promise<boolean> {
    if (running) return false;
    const job = store.due(clock());
    if (!job) return false;
    running = true;
    try {
      const event: OrderEvent = JSON.parse(job.payload);
      const mapped = purchase(event, config);
      const age = clock() - Date.parse(event.timestamp);
      if (age > sevenDays || age < -300_000) {
        store.finish(job, { state: age > sevenDays ? "expired" : "invalid_event_time" }, clock());
        return true;
      }
      if (!mapped) {
        store.finish(job, { state: "local_only" }, clock());
        return true;
      }

      const payload = {
        data: [mapped],
        ...(config.CAPI_MODE === "test" ? { test_event_code: config.META_TEST_EVENT_CODE } : {}),
      };
      const record = { payload: { data: [mapped] } };
      let result: AttemptResult = { ...record, state: "dry_run" };
      if (config.CAPI_MODE !== "dry_run") {
        let retryable = false;
        result = { ...record, state: "failed" };
        if (mapped.action_source === "business_messaging" && !config.META_PAGE_ID) {
          result.response = { error: "missing_page_id" };
        } else if (mapped.action_source === "website" && !event.order.client_user_agent) {
          result.response = { error: "missing_client_user_agent" };
        } else {
          try {
            const response = await request(`https://graph.facebook.com/${config.META_GRAPH_VERSION}/${config.META_CAPI_DATASET_ID}/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.META_CAPI_TOKEN}` },
              body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(5000),
            });
            result.httpCode = response.status;
            const summary = graphSummary(await response.json().catch(() => undefined));
            result.response = summary;
            if (response.ok && summary.events_received === 1) result.state = "delivered";
            retryable = response.status === 429 || response.status >= 500 || summary.transient === true;
          } catch {
            result.response = { error: "network_error" };
            retryable = true;
          }
        }
        if (retryable && job.attempts + 1 < maxAttempts) {
          result.state = "retry_wait";
          result.nextAt = clock() + 5000 * 2 ** job.attempts;
        }
      }
      store.finish(job, result, clock());
      return true;
    } finally {
      running = false;
    }
  };
}
