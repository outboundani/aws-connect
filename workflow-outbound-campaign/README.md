# workflow-outbound-campaign

TypeScript (Node.js 20) Lambda runtime for the OutboundIQ x Amazon Connect outbound campaign. It contains three handlers plus shared code; the Lambdas themselves are provisioned by [`infra-lambdas`](../infra-lambdas/) (which bundles this code with esbuild via `NodejsFunction`).

## Handlers

| Handler | Trigger | Purpose |
|---------|---------|---------|
| `src/handlers/ani-lookup` | Amazon Connect flow invoke (whisper flow) | Reads `prospect_phone`/`prospect_zip` from the contact, calls OutboundIQ `POST /assignment` (`real_time: true`, `e164: true`), returns `{ outbound_ani, status }`. On any API failure returns `status: "fallback"` so the flow applies the default ANI. |
| `src/handlers/post-call` | EventBridge — Amazon Connect Contact Event (`DISCONNECTED`) | Maps the contact event to the OutboundIQ Dials schema and enqueues it on the post-call SQS queue. |
| `src/handlers/reporting` | SQS (post-call queue) | Posts queued dial records to OutboundIQ `POST /dials`, with partial-batch-failure reporting so only failures are retried (and eventually DLQ'd). |

## Shared code (`src/common`)

- `outboundiqClient.ts` — typed OutboundIQ client using native `fetch` with a hard **3s timeout**; maps failures to typed errors (`ApiTimeoutError`, `AuthenticationError`, `MalformedResponseError`, `ApiRequestError`).
- `config.ts` — resolves runtime config from **SSM Parameter Store** with a ~60s TTL cache: `outboundiq/api-base-url` (default `https://api.outboundiq.cloud`). Because this is read at runtime, the API endpoint can be repointed (e.g. to a dev endpoint) by editing the SSM parameter **without a redeploy**.
- `campaignIds.ts` — canonical `-inbound`/`-outbound` campaign-id derivation from a Connect instance id. Duplicated verbatim in `workflow-outboundiq-number-import` and guarded by a drift test so the two copies cannot diverge. `ani-lookup` uses `outboundCampaignId(<instance-id>)` (from the contact's `InstanceARN`) as the `/assignment` `dialer_campaign`.
- `secrets.ts` — fetches and caches the OutboundIQ API key from Secrets Manager (raw string or `{ "apiKey": "..." }`); rejects the unpopulated `CHANGE_ME` placeholder.
- `logger.ts` — structured JSON logger with correlation fields. `metrics.ts` — CloudWatch EMF metric emitter. `errors.ts`, `types.ts` (Zod schemas).

## Environment variables

Set by `infra-lambdas` on each function:

| Variable | Used by | Description |
|----------|---------|-------------|
| `SSM_PARAM_PREFIX` | all | Prefix for runtime SSM params, e.g. `/dev/connect-poc` |
| `OUTBOUNDIQ_API_KEY_SECRET_ID` | ani-lookup, reporting | Secrets Manager secret id/ARN for the API key |
| `POST_CALL_QUEUE_URL` | post-call | URL of the post-call SQS queue |
| `COMPONENT_NAME`, `HANDLER_NAME`, `ENVIRONMENT`, `LOG_LEVEL` | all | Logging/metrics context |

## Local development

```bash
npm install
npm run typecheck
npm run lint
npm test            # or: npm run test:coverage
npm run format
```

## Depends on

- OutboundIQ Assignment & Dials APIs (`https://api.outboundiq.cloud`)
- [`infra-lambdas`](../infra-lambdas/) provides the SQS queue, secret, SSM params, and IAM permissions this code relies on.
