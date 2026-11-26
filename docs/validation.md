# Local validation on November 27, 2026

Node.js 24.12.0, PostgreSQL 17.9, SQLite and Redis 8.10.3 ran locally on Windows. Storefront and Commerce used an isolated database, system test payment, and synthetic customer details. WhatsApp traffic went to the local Meta and Evolution gateway fixtures. Ad data used `mock` and CAPI used `dry_run`.

| Check | Command or operation | Observed result |
| --- | --- | --- |
| Ads service | `npm run typecheck` and `npm test` | Type check and 10 tests passed. The tests opened a real stdio session with the local server and verified the eight forwarded tool names on the pinned upstream process. |
| Main repo builds | `npm run build` in `commerce` and `storefront` | Both passed. `NEXT_PUBLIC_ADS_API_URL` was empty during the storefront build and injected at process startup. |
| Main repo regressions | In `commerce`, `node -r ts-node/register --test --test-concurrency=2 tests/*.test.cjs`. At the main repo root, `npm --prefix storefront test`, `npm --prefix whatsapp run typecheck`, `npm --prefix whatsapp test`, and `node --test n8n-workflows/order-lookup.test.cjs`. | Commerce 38, storefront 6, WhatsApp 46 and workflow 4 passed. No test skips. WhatsApp used the isolated PostgreSQL and Redis instances. |
| Orders with ads disabled | `node whatsapp/tests/commerce-e2e.ts` with the ad variables blank | Four orders completed with zero ads requests. The Meta and Evolution simulated deliveries reached `delivered`. The opt-out control made zero gateway calls. |
| Ads HTTP 500 and timeout | `node whatsapp/tests/commerce-e2e.ts` with its HTTP receiver fixture enabled | Orders 5 and 6 completed and their simulated confirmations reached `delivered`. The fixture checked the raw-body signatures, matching order IDs and totals, attribution timestamps and the absence of plaintext test numbers across four events. |
| Integrated demo | `node scripts/demo.ts` with an empty SQLite database and the actual Commerce and storefront processes | MCP found a simulated RM 180 ad with zero purchases and created two pending proposals. Approval executed both and the Banner API returned `200`. Test order 9 added RM 58 to `storefront_banner`. SQLite showed schema v1, two units, a 64-character phone hash and `dry_run`. Both approvals and executions were audited. |
| Browser | Headless Edge with a local image fixture and a fresh SQLite database | The real homepage rendered the approved banner. Clicking it reached a URL with `utm_source=storefront_banner` and set a root-scoped HttpOnly attribution cookie. This run placed test order 10 and again observed RM 58 and a dry-run `Purchase`. |
| Webhook receipt latency | 25 consecutive new signed POSTs over loopback after a warm-up, using a persistent SQLite file | Run one p95 4.24 ms and maximum 5.45 ms. Browser run p95 5.31 ms and maximum 5.43 ms. These times cover local receive and commit, excluding public network transit. |
| Compose parsing | Compose 2.40.3 `config --quiet` and `--profile tunnel config --quiet` with values from `.env.example` | Both passed. Linux image startup and a live tunnel remain pending. |

## Pending external checks

- Run the default Compose service on a Linux-capable Docker Engine with a new volume and confirm the seeded test purchase survives a container restart. A managed Tunnel token and hostname are needed for the public HTTPS check.
- In the Meta test environment, use a test dataset, CAPI credential and Test Events code to validate receipt for each outbound route. Website events need the browser user agent documented by Meta. The current v1 webhook supplies attribution and the phone hash. Agree on a browser-context contract and confirm website events in Test Events before accepting the live route. [Meta event parameters](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/v25.0/)
- For true CTWA attribution, add main-repo referral capture, then use an approved click-to-WhatsApp campaign, a configured Meta Page and an authorized test device. Validate inbound referral data and the matched `Purchase`. Evolution Baileys has no corresponding referral field.
- Verify read access against a scoped test ad account and use an authorized test ad and ad set for approved pause and daily budget changes. Confirm the independent audit trail and a controlled live dataset delivery before enabling production modes.
