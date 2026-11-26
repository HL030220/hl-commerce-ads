# Commerce Ads

Commerce Ads is an optional companion service for wa-commerce-ai. It receives signed purchase events, keeps an attribution and delivery ledger, and lets operators approve ad and storefront changes. The default settings use mock ad data, dry-run conversion delivery, and proposal review.

```mermaid
flowchart LR
  Shop[Storefront] -->|GET banners| API[Hono service]
  Commerce[Medusa Commerce] -->|Signed order webhook| API
  API -->|Order and outbox transaction| DB[(SQLite)]
  DB --> Worker[CAPI worker]
  Worker -->|Test or live| Meta[Meta Graph API]
  Worker -->|Audit and dry-run payload| DB
  Operator[Dashboard operator] -->|Review and approve| API
  Host[MCP host] -->|stdio| MCP[Scoped MCP server]
  MCP -->|Read and propose| API
  MCP -->|Eight read tools in Meta mode| Upstream[Pinned upstream MCP]
```

## Quick start

Install Node.js 24 and run the service from the repository root. Copy `.env.example` to `.env` and set independent random values of at least 16 characters for `ADS_WEBHOOK_SECRET`, `ADS_ADMIN_PASSWORD`, and `ADS_MCP_TOKEN`. Set the storefront origin to the exact public browser origin. Native execution uses `npm ci` and `npm start`.

For Docker, run `docker compose up --build -d --wait`. The service binds host loopback port `8787` by default. The `ads_data` volume preserves SQLite across restarts. Run one application replica per volume. The operator dashboard is at `/admin` and uses HTTP Basic Auth.

For a managed HTTPS tunnel, configure the Cloudflare Tunnel public hostname to forward to `http://ads:8787`, set `TUNNEL_TOKEN`, and run `docker compose --profile tunnel up --build -d --wait`. Protect `/admin` and `/internal/mcp/*` with private access or an access policy when exposing the webhook. Use HTTPS for remote administrators and clients.

## Connect wa-commerce-ai

1. Set `ADS_WEBHOOK_URL` in Commerce and the storefront to the ads service's `/webhooks/orders` endpoint. Use a container-reachable hostname for Compose, such as a private DNS name or the tunnel hostname.
2. Set `ADS_WEBHOOK_SECRET` in Commerce to the same value as this service. It sends a shared-secret header and an HMAC-SHA256 signature over the timestamp and exact request body.
3. Inject `NEXT_PUBLIC_ADS_API_URL` into the storefront at runtime. Use the browser-reachable `/api/banners` URL, including the correct scheme. Leave this variable empty when building the storefront image. Recreate the Commerce and storefront processes to load the runtime settings.
4. Sign in at `/admin`, save an enabled `home_top` banner, then load the storefront in a browser. The Banner API can be cached for up to 30 seconds. Pause or remove the banner from the dashboard to clear the placement.

The receiver writes orders and outbox entries in one SQLite transaction. A new event returns `202` and an existing event ID returns `200`. Schema v1 is required. Requests with a signature must match the exact body and fall within a five-minute clock window. The shared secret remains required for legacy unsigned deliveries. The worker uses a stable Meta event ID and retries transient failures after 5, 10, 20, 40 and 80 seconds. A process interruption after Meta accepts a request can cause a resend with the same event ID. Orders older than seven days expire. Orders without a CTWA ID, Facebook click ID or phone hash stay in the local report.

CTWA takes precedence and requires a configured Page ID to send. Web conversions use `fbclid_ts` to construct `fbc`, with the order time as fallback. A supplied phone hash is included in all matched routes. Meta documents an event source URL and browser user agent for website events. The storefront origin supplies the URL. Commerce's v1 payload has no browser user-agent field. Before using the website route live, agree on a browser-context extension and verify the resulting events in Meta Test Events. [Meta event parameters](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/v25.0/)

## Configuration

| Variable | Default or purpose |
| --- | --- |
| `PORT`, `ADS_HOST_PORT` | Native listener and Compose host port. Both default to `8787`. |
| `ADS_BIND_HOST` | `127.0.0.1` natively and `0.0.0.0` inside the Compose container. |
| `ADS_DB_PATH` | `data/ads.sqlite` natively and `/app/data/ads.sqlite` in Compose. |
| `ADS_WEBHOOK_SECRET` | Required shared webhook credential. |
| `ADS_ADMIN_USER`, `ADS_ADMIN_PASSWORD` | Required dashboard credentials. |
| `ADS_MCP_TOKEN`, `ADS_SERVICE_URL` | Proposal and read API credential and base URL. An empty token disables the internal MCP HTTP endpoints. The MCP host defaults to `http://localhost:8787`. |
| `STOREFRONT_ORIGIN` | `http://localhost:3000`. Exact Banner CORS allowlist origin and base for the website event URL. |
| `OUTBOX_INTERVAL_MS` | `1000`. Interval between polling batches. |
| `CAPI_MODE` | `dry_run` stores the proposed payload. `test` sends with `META_TEST_EVENT_CODE`. `live` sends to the dataset without the test code. |
| `META_GRAPH_VERSION` | `v26.0` for this service's direct Graph requests. |
| `META_CAPI_DATASET_ID`, `META_CAPI_TOKEN` | Required for `test` and `live`. |
| `META_TEST_EVENT_CODE` | Required for `test`. |
| `META_PAGE_ID` | Required for outbound CTWA delivery. |
| `ADS_DATA_SOURCE` | `mock` or `meta`. Meta ROI expects a MYR account reporting in `Asia/Kuala_Lumpur`. |
| `META_AD_ACCOUNT_ID`, `META_ADS_ACCESS_TOKEN` | Account ID and account-scoped `ads_read` token. |
| `ACTION_MODE` | `proposal` records approval. `auto` permits execution after an authenticated operator approves. |
| `META_ADS_WRITE_TOKEN` | Separate account-scoped `ads_management` token for approved campaign actions in Meta mode. |
| `TUNNEL_TOKEN` | Managed Cloudflare Tunnel token for the optional `tunnel` profile. |

## ROI and operator controls

The dashboard groups MYR orders by last-click source and campaign, including `direct` and `whatsapp_ctwa`, and counts CAPI states. It matches spend and store revenue by exact `utm_campaign` and campaign name. Use unique campaign names in Meta. The two ROAS columns use Meta's reported purchase value and actual storefront order value respectively. Revenue is before cancellations and refunds. A dash means the inputs were unavailable or spend was zero. The mock fixture includes CTWA, catalogue retargeting and an RM 180 prospecting ad with zero purchases. Mock spend is a fixed snapshot for every reporting period.

The service accepts a hashed phone and whitelisted attribution fields. Commerce excludes raw customer phone, email and address from the webhook. Treat phone hashes, click IDs and the SQLite backup as sensitive. Only selected Meta status and error codes persist from CAPI responses. Signed request failures and authorization errors omit secrets and request contents.

MCP tools create pending proposals. The operator can approve or reject them in the dashboard. In `auto`, an approved mock action modifies only simulated ads. Approved Meta pause and ad set daily budget changes require the separate write token, a target owned by the configured ad account, and a daily budget already present for a budget change. Banner proposals follow the same review workflow. Dashboard operators can also manage banners directly and those changes are audited. Interrupted actions are marked failed for operator review.

## MCP setup

The [upstream implementation](https://github.com/mikusnuz/meta-ads-mcp) uses the MIT license and ships Node.js stdio tools. Its [published package and registry entry](https://www.npmjs.com/package/@mikusnuz/meta-ads-mcp/v/1.6.1) identify version `1.6.1`, Marketing API v26 and 134 tools. GitHub and npm showed a maintained public source and a recent release at review on November 27, 2026. The executable registers tool modules internally and reads `META_ADS_ACCESS_TOKEN` and `META_AD_ACCOUNT_ID` from its environment. This repository pins `1.6.1`, starts it as a child stdio server in Meta mode, and forwards eight read tools. The allowlist covers campaign, ad set and ad reads and insights. The wrapper strips upstream pagination URLs and accepts only scoped read arguments. The remaining five tools are local ROI, banner reads and three proposal tools. The child sees only the account-scoped read credential. [Upstream entrypoint](https://github.com/mikusnuz/meta-ads-mcp/blob/master/src/index.ts) · [MCP registry metadata](https://github.com/mikusnuz/meta-ads-mcp/blob/master/server.json)

After `npm ci`, add `docs/claude-desktop.example.json` to your host's MCP configuration and replace the path and environment values. Use an absolute Node.js 24 executable path if the host cannot locate `node`. In Meta mode, include the same `META_AD_ACCOUNT_ID` and `ads_read` token. The MCP process needs only its service token and, in Meta mode, the Marketing API read credentials.

## Demo and verification

Use a fresh SQLite database and an isolated storefront configured for the system test payment provider. Configure the service with `CAPI_MODE=dry_run`, `ADS_DATA_SOURCE=mock` and `ACTION_MODE=auto`. Run `npm run demo` in the ads repository with the service and storefront running locally. Keep the storefront URL, Banner API URL and `STOREFRONT_ORIGIN` consistent. The optional `DEMO_IMAGE_URL` overrides the coffee image URL with a browser-reachable image.

The script uses MCP stdio to find the RM 180 ad with zero purchases and create pause and banner proposals. It uses the authenticated dashboard form endpoints to simulate operator approval, verifies the banner response and follows its link into the actual storefront. It makes a test purchase through the real storefront BFF and checks that `storefront_banner` revenue rises by the order amount and the dry-run Purchase appears in the dashboard. To see the visual result, open the storefront in a browser and watch for the **Malaysian coffee offer** banner, then open **Recent CAPI deliveries** on the dashboard. Use a fresh database or reset the mock ad and banner fixtures for each script run.

Run `npm test` and `npm run typecheck` for the webhook, CAPI, banner, reporting, proposal and stdio MCP checks. For fault isolation, stop the ads service in a test deployment while keeping the main repo configured, then complete a test order and activate a test WhatsApp number against a mock gateway. Verify the same order number in the storefront and Commerce, one accepted/delivered confirmation, an isolated Commerce advertising warning, and a hidden banner. The main repo's `whatsapp/tests/commerce-e2e.ts` automates the analogous HTTP `500` and timeout cases for both WhatsApp providers.

External acceptance requires Meta Test Events delivery, live dataset delivery, true CTWA referral attribution and Meta Marketing API reads and writes against a test ad account. True CTWA capture requires the optional main-repo integration with Cloud API referral messages. The Evolution Baileys provider does not expose that field. Missed webhooks require manual recovery in this release. The optional Medusa reconciliation poller is a follow-up.

[Local validation evidence and external acceptance checklist](docs/validation.md)
