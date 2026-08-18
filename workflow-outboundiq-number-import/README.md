# workflow-outboundiq-number-import

TypeScript (Node.js 24) Lambda runtime for the OutboundIQ x Amazon Connect phone number import. It contains a single handler plus shared code; the Lambda itself is provisioned by [`infra-lambdas`](../infra-lambdas/) (which bundles this code with esbuild via `NodejsFunction`).

The Lambda resolves the Connect instance, ensures the OutboundIQ campaigns and dispositions for that instance exist, then calls the AWS Connect [`ListPhoneNumbersV2`](https://docs.aws.amazon.com/connect/latest/APIReference/API_ListPhoneNumbersV2.html) API for the claimed phone numbers on that instance, transforms each into the OutboundIQ [Create ANI](https://docs.outboundiq.cloud/reference/custom/) format, and upserts it (create, then update on conflict). It reuses the existing OutboundIQ API key secret.

## Handler

| Handler | Trigger | Purpose |
|---------|---------|---------|
| `src/handlers/number-import` | Nightly at 2 AM US Eastern (EventBridge Scheduler, `{ "dryRun": false }`), plus manual invoke (AWS console / CLI) | Resolves the instance alias, upserts the OutboundIQ campaigns and the disposition registry, lists claimed Connect phone numbers (paginated), and upserts each as an ANI via `POST`/`PUT /custom/anis`. Returns a summary `{ fetched, created, updated, skipped, errors, campaignsEnsured, dispositionsCreated, dispositionsUpdated, dryRun }`. |

The schedule is defined in [`infra-lambdas`](../infra-lambdas/) and uses a time zone (`America/New_York`), so the run stays at 2 AM local across daylight-saving changes.

## Known limitation: no removal

The import only ever creates or updates. A number released in Connect stays in OutboundIQ as an ANI, and the run does not report the drift. The OutboundIQ Custom API has no endpoint to enumerate a campaign's ANIs (only `GET /custom/anis?number=X` for one number at a time) and this component keeps no record of what it previously imported, so there is nothing to diff against the current Connect list. Removals have to be done by hand until the API can list ANIs for a campaign.

Because the run is nightly, this also means edits made in the OutboundIQ UI to an imported campaign, disposition, or ANI are overwritten the next night: Connect is the source of truth for every field the import writes.

## Field mapping

Before importing numbers the handler upserts an inbound and an outbound OutboundIQ campaign derived from the Connect instance (`<instanceId>-inbound` / `<instanceId>-outbound`, named from the instance alias), then splits each claimed E.164 `PhoneNumber` into the ANI `country_code` + `number` and attaches it to the inbound campaign.

It also registers the dispositions that `POST /dials` requires. OutboundIQ rejects a dial whose disposition does not already exist, so this run is a prerequisite for the post-call reporting pipeline in [`workflow-outbound-campaign`](../workflow-outbound-campaign/), not just for ANI assignment.

The field-by-field mapping, the disposition registry, the numbers that are skipped, and the known gaps are documented in [Phone Number Import Mapping](../docs/phone-import-mapping.md).

## Shared code (`src/common`)

- `outboundiqClient.ts` — typed OutboundIQ client using native `fetch` (10s timeout). `createAni`/`updateAni`/`upsertAni` call `/custom/anis`; `createCampaign`/`updateCampaign`/`upsertCampaign` call `/custom/campaigns`; `createDisposition`/`updateDisposition`/`upsertDisposition` call `/custom/dispos`. The `upsert*` helpers try create and, on a non-auth 4xx, fall back to update. Maps failures to typed errors (`ApiTimeoutError`, `AuthenticationError`, `MalformedResponseError`, `ApiRequestError`).
- `config.ts` — resolves runtime config from SSM Parameter Store (~60s TTL cache): `outboundiq/api-base-url` (default `https://api.outboundiq.cloud`).
- `campaignIds.ts` — canonical `-inbound`/`-outbound` campaign-id derivation from a Connect instance id. Duplicated verbatim in `workflow-outbound-campaign` and guarded by a drift test so the two copies cannot diverge.
- `dispositions.ts` — the static disposition registry, plus the answering-machine filter and fallback name the `post-call` handler resolves with. Amazon Connect has no API that enumerates dispositions, so the list is maintained here. Duplicated verbatim in `workflow-outbound-campaign` and drift-guarded, because the names registered here must be exactly the names that component reports.
- `secrets.ts` — fetches and caches the OutboundIQ API key from Secrets Manager (raw string or `{ "apiKey": "..." }`); rejects the `CHANGE_ME` placeholder.
- `logger.ts` — structured JSON logger. `metrics.ts` — CloudWatch EMF metrics (namespace `OutboundIQ/NumberImport`). `errors.ts`, `types.ts` (Zod schemas for the ANI, Campaign, and Disposition payloads).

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
   - `{ "dryRun": true }` — fetch and map numbers and log the campaigns/dispositions/ANIs that would be created, but make no OutboundIQ API calls (safe preview).
   - `{ "instanceId": "<connect-instance-id>" }` — override the target instance.
4. Click **Test**. On a fully successful run the response is the summary object; per-number progress and any errors are in the function's CloudWatch logs, and metrics are published to the `OutboundIQ/NumberImport` namespace.

Manual invocation is for previewing a run (`dryRun`), importing numbers ahead of the next nightly run, or targeting a different instance — the nightly schedule covers the routine case.

The `dev-connect-poc-outboundiq-api-key` secret must be populated before any real (non-dry-run) run, including the nightly one: until it is, the handler rejects the `CHANGE_ME` placeholder and the nightly run fails every night, firing the `AuthFailure` and `Errors` alarms each time. That is expected in a freshly deployed environment, not a regression.

The invocation **fails** (throws, so the Lambda `Errors` alarm fires) when no instance id is available, when ensuring the OutboundIQ campaigns fails, when listing Connect numbers fails, or when any per-disposition or per-number upsert errors. The full summary is logged before the error is raised, so a partial run's counts are still visible in CloudWatch logs. A clean run (including `dryRun`) returns the summary object normally.

Because dispositions gate dial reporting, treat a run with `errors > 0` as leaving the reporting pipeline partially broken: the dials resolving to whichever dispositions failed will be rejected by `/dials`. Re-run until the summary comes back clean.

## Local development

```bash
npm install
npm run typecheck
npm run lint
npm test            # or: npm run test:coverage
npm run format
```

## Depends on

- AWS Connect `ListPhoneNumbersV2` and `DescribeInstance`, and the OutboundIQ Create ANI / Create Campaign / Create Dispo APIs (`https://api.outboundiq.cloud/custom`)
- [`infra-lambdas`](../infra-lambdas/) provides the secret, SSM params, `CONNECT_INSTANCE_ID`, and IAM permissions (`connect:ListPhoneNumbersV2`, `connect:DescribeInstance`) this code relies on.
