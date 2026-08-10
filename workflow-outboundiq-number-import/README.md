# workflow-outboundiq-number-import

TypeScript (Node.js 24) Lambda runtime for the OutboundIQ x Amazon Connect phone number import. It contains a single handler plus shared code; the Lambda itself is provisioned by [`infra-lambdas`](../infra-lambdas/) (which bundles this code with esbuild via `NodejsFunction`).

The Lambda resolves the Connect instance, ensures the OutboundIQ campaigns for that instance exist, then calls the AWS Connect [`ListPhoneNumbersV2`](https://docs.aws.amazon.com/connect/latest/APIReference/API_ListPhoneNumbersV2.html) API for the claimed phone numbers on that instance, transforms each into the OutboundIQ [Create ANI](https://docs.outboundiq.cloud/reference/custom/) format, and upserts it (create, then update on conflict). It reuses the existing OutboundIQ API key secret.

## Handler

| Handler | Trigger | Purpose |
|---------|---------|---------|
| `src/handlers/number-import` | Manual invoke (AWS console / CLI) | Resolves the instance alias, upserts the OutboundIQ campaigns, lists claimed Connect phone numbers (paginated), and upserts each as an ANI via `POST`/`PUT /custom/anis`. Returns a summary `{ fetched, created, updated, skipped, errors, campaignsEnsured, dryRun }`. |

## Campaigns (derived from the Connect instance)

For instance id `I` and its alias `A` (from `DescribeInstance`, falling back to `I`), the handler upserts two OutboundIQ campaigns (`POST`/`PUT /custom/campaigns`) before importing numbers, and aborts the import if either fails:

| Campaign | id | name | type | inbound_pool_id |
|----------|----|------|------|-----------------|
| Inbound | `<I>-inbound` | `<A> Inbound` | `Inbound` | (none) |
| Outbound | `<I>-outbound` | `<A> Outbound` | `Outbound` | `<I>-inbound` |

## Field mapping (Connect `ListPhoneNumbersV2` -> OutboundIQ Create ANI)

The Connect `PhoneNumber` is in E.164 (`[+][country code][subscriber number]`) and is split into the OutboundIQ `country_code` + `number`.

| OutboundIQ ANI field | Source | Notes |
|----------------------|--------|-------|
| `country_code` | Connect `PhoneNumber` E.164 prefix | `"+1"` (US/CA) or `"+44"` (UK). Numbers in other regions are skipped (Create ANI only supports these two). |
| `number` | Connect `PhoneNumber` without the country code | e.g. `+15611234567` -> `5611234567`. |
| `inbound_group_id` | Inbound campaign id (`<instanceId>-inbound`) | The Connect instance id used for the `ListPhoneNumbersV2` query, suffixed `-inbound`. |
| `is_branded` | (omitted) | Connect provides no equivalent. |
| `brand_name` | (omitted) | Connect provides no equivalent. |
| `carrier_id` | (omitted) | Connect provides no equivalent. |

## Shared code (`src/common`)

- `outboundiqClient.ts` — typed OutboundIQ client using native `fetch` (10s timeout). `createAni`/`updateAni`/`upsertAni` call `/custom/anis`; `createCampaign`/`updateCampaign`/`upsertCampaign` call `/custom/campaigns`. The `upsert*` helpers try create and, on a non-auth 4xx, fall back to update. Maps failures to typed errors (`ApiTimeoutError`, `AuthenticationError`, `MalformedResponseError`, `ApiRequestError`).
- `config.ts` — resolves runtime config from SSM Parameter Store (~60s TTL cache): `outboundiq/api-base-url` (default `https://api.outboundiq.cloud`).
- `campaignIds.ts` — canonical `-inbound`/`-outbound` campaign-id derivation from a Connect instance id. Duplicated verbatim in `workflow-outbound-campaign` and guarded by a drift test so the two copies cannot diverge.
- `secrets.ts` — fetches and caches the OutboundIQ API key from Secrets Manager (raw string or `{ "apiKey": "..." }`); rejects the `CHANGE_ME` placeholder.
- `logger.ts` — structured JSON logger. `metrics.ts` — CloudWatch EMF metrics (namespace `OutboundIQ/NumberImport`). `errors.ts`, `types.ts` (Zod schemas for the ANI and Campaign payloads).

## Environment variables

Set by `infra-lambdas` on the function:

| Variable | Description |
|----------|-------------|
| `SSM_PARAM_PREFIX` | Prefix for runtime SSM params, e.g. `/dev/connect-poc` |
| `OUTBOUNDIQ_API_KEY_SECRET_ID` | Secrets Manager secret id/ARN for the API key |
| `CONNECT_INSTANCE_ID` | Amazon Connect instance id to list claimed numbers for |
| `COMPONENT_NAME`, `HANDLER_NAME`, `ENVIRONMENT`, `LOG_LEVEL` | Logging/metrics context |

## Manually triggering the Lambda in the AWS console

1. Open the **AWS Lambda** console and select the `dev-connect-poc-workflow-number-import` function.
2. Go to the **Test** tab and create a new test event.
3. Use one of the following event payloads:
   - `{}` — import all claimed numbers on the instance in `CONNECT_INSTANCE_ID`.
   - `{ "dryRun": true }` — fetch and map numbers and log the campaigns/ANIs that would be created, but make no OutboundIQ API calls (safe preview).
   - `{ "instanceId": "<connect-instance-id>" }` — override the target instance.
4. Click **Test**. On a fully successful run the response is the summary object; per-number progress and any errors are in the function's CloudWatch logs, and metrics are published to the `OutboundIQ/NumberImport` namespace.

Before the first real (non-dry-run) run, make sure the `dev-connect-poc-outboundiq-api-key` secret is populated; otherwise auth fails.

The invocation **fails** (throws, so the Lambda `Errors` alarm fires) when no instance id is available, when ensuring the OutboundIQ campaigns fails, when listing Connect numbers fails, or when any per-number upsert errors. The full summary is logged before the error is raised, so a partial run's counts are still visible in CloudWatch logs. A clean run (including `dryRun`) returns the summary object normally.

## Local development

```bash
npm install
npm run typecheck
npm run lint
npm test            # or: npm run test:coverage
npm run format
```

## Depends on

- AWS Connect `ListPhoneNumbersV2` and `DescribeInstance`, and the OutboundIQ Create ANI / Create Campaign APIs (`https://api.outboundiq.cloud/custom`)
- [`infra-lambdas`](../infra-lambdas/) provides the secret, SSM params, `CONNECT_INSTANCE_ID`, and IAM permissions (`connect:ListPhoneNumbersV2`, `connect:DescribeInstance`) this code relies on.
