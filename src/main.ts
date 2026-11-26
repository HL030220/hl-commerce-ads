import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createWorker } from "./capi.ts";
import { readConfig } from "./config.ts";
import { Store } from "./store.ts";

const config = readConfig();
const store = new Store(config.ADS_DB_PATH);
store.recoverProposals();
const app = createApp(store, config);
const tick = createWorker(store, config);
let active: Promise<void> | undefined;
let stopping = false;

const timer = setInterval(() => {
  if (active) return;
  active = (async () => {
    for (let count = 0; count < 25 && !stopping; count++) {
      if (!await tick()) break;
    }
  })().catch(() => console.error("Outbox worker tick failed")).finally(() => { active = undefined; });
}, config.OUTBOX_INTERVAL_MS);

const server = serve({ fetch: app.fetch, hostname: config.ADS_BIND_HOST, port: config.PORT },
  () => console.log(`Ads service listening on port ${config.PORT}`));
function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  server.close(() => { void Promise.resolve(active).finally(() => store.db.close()); });
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
