# workflow-outbound-campaign

TypeScript (Node.js 24) Lambda runtime for the OutboundIQ x Amazon Connect outbound campaign. It contains three handlers plus shared code; the Lambdas themselves are provisioned by [`infra-lambdas`](../infra-lambdas/) (which bundles this code with esbuild via `NodejsFunction`).

## Handlers

| Handler | Trigger | Purpose |
|---------|---------|---------|
| `src/handlers/ani-lookup` | Amazon Connect flow invoke (whisper flow, or a campaign flow) | Reads `prospect_phone`/`prospect_zip` from the invoke's parameters or the contact, calls OutboundIQ `POST /assignment` (`real_time: true`, `e164: true`), returns `{ outbound_ani, outbound_ani_arn, status }`. On any API failure it returns empty values with `status: "fallback"`, which makes Connect place the call with the number configured on the queue or campaign. Also records the assigned ANI on the contact (see [Dial attribution](#dial-attribution)). |
| `src/handlers/post-call` | EventBridge — Amazon Connect Contact Event (`DISCONNECTED`) | Enriches the contact via the Connect API, maps it to the OutboundIQ Dials schema, and enqueues it on the post-call SQS queue. |
| `src/handlers/reporting` | SQS (post-call queue) | Posts queued dial records to OutboundIQ `POST /dials`, with partial-batch-failure reporting so only failures are retried (and eventually DLQ'd). |

## Dial attribution

`POST /dials` needs `campaign_id`, `from_number` and `to_number`; records missing any of them are skipped (`DispositionSkippedIncomplete`) rather than reported with empty strings. None of the three are available on the Amazon Connect contact event, so they are resolved as follows.

| Field | Source |
|-------|--------|
| `to_number` | `CustomerEndpoint` on the contact (`DescribeContact`). Contact events carry no phone numbers. |
| `from_number` | The `outbound_ani` contact attribute recorded by `ani-lookup`, falling back to the contact's `SystemEndpoint`. |
| `campaign_id` | Derived as `<instance-id>-outbound`, matching the campaign `number-import` creates and `ani-lookup` assigns against. |

The whisper flow uses `outbound_ani` directly; `outbound_ani_arn` is the same number as a phone-number ARN, the only form a campaign flow's `PutDialRequest` accepts. It costs one cached `ListPhoneNumbersV2` call per number per execution environment and is empty whenever the number is not claimed on the instance, which the campaign flow reads as "dial on the configured number". A campaign flow invoke also carries no contact — it runs before the dial exists — so the handler takes the instance id from `CONNECT_INSTANCE_ID` and skips the attribute write on that path.

`from_number` prefers the recorded attribute because `SystemEndpoint` is only the **queue's configured outbound caller ID**, while the whisper flow sets caller ID per contact from the ANI OutboundIQ assigned. Whenever the number comes from anywhere else the handler emits `FromNumberFallback` and logs it, so an approximate number is never reported silently. The write in `ani-lookup` is best-effort and bounded well under Connect's 8s flow-invoke limit: if it fails the call still completes with the assigned ANI, and post-call simply falls back.

The fallback log line is self-contained. `from_number_source` is one of `assigned-ani`, `contact-tag`, `system-endpoint` or `none`, and `assigned_ani` and `ani_status` carry the `outbound_ani` and `outbound_ani_status` attributes (or `absent`). Together they separate the four causes:

| Cause | Evidence |
|-------|----------|
| Agentless campaign dial — expected, not a fault | `system-endpoint`, both attributes `absent`. Connect fixes campaign caller ID at campaign-creation time and no flow can change it, so `SystemEndpoint` is the authoritative number. |
| The contact never ran the whisper flow, e.g. an agent whose routing profile uses a different queue | `system-endpoint`, both attributes `absent` |
| OutboundIQ assigned no ANI | `system-endpoint`, both `absent` — `ani-lookup` only writes on success. Confirm with its `NoAniAvailable` metric. |
| The attribute write failed or timed out | `system-endpoint`, both `absent`, plus `AttributeWriteFailed` on `ani-lookup`, which alarms |

A `could not read contact attributes` warning means the `GetContactAttributes` read failed rather than the ANI being missing. It is logged at warning precisely because the two are otherwise indistinguishable.

Only outbound voice contacts are reported — `OUTBOUND`, `API` and `EXTERNAL_OUTBOUND` initiation methods, which covers campaign dials and agent-initiated console test calls. Inbound, transferred, callback and monitoring contacts reach the same EventBridge rule and are dropped at debug level. Enrichment failures are rethrown so EventBridge retries and then dead-letters the event, rather than dropping a dial.

`disposition_name` prefers an explicit `disposition` attribute, then `AnsweringMachineDetectionStatus` when it is more specific than a human answer (voicemail, fax, SIT tones), then the contact event's `disconnectReason`, and finally `COMPLETED`.

OutboundIQ will only accept a `disposition_name` it already knows, and the Dials API matches on the **name** (unlike `campaign_id`, which matches on the id). So the names this handler emits have to be exactly the ones registered by `number-import`, which is why the answering-machine filter and the fallback name live in the shared, drift-guarded `common/dispositions.ts` rather than here. `tests/dispositions.reachability.test.ts` asserts the two sets are identical in both directions. The registry itself is documented in [Phone Number Import Mapping](../docs/phone-import-mapping.md#disposition-mapping).

The one branch that registry cannot cover is the explicit `disposition` contact attribute, which is free-form and outranks everything else. Nothing sets it today; anything that starts to must have its values registered first, or those dials will be rejected.

## Shared code (`src/common`)

- `outboundiqClient.ts` — typed OutboundIQ client using native `fetch` with a hard **3s timeout**; maps failures to typed errors (`ApiTimeoutError`, `AuthenticationError`, `MalformedResponseError`, `ApiRequestError`).
- `config.ts` — resolves runtime config from **SSM Parameter Store** with a ~60s TTL cache: `outboundiq/api-base-url` (default `https://api.outboundiq.cloud`). Because this is read at runtime, the API endpoint can be repointed (e.g. to a dev endpoint) by editing the SSM parameter **without a redeploy**.
- `campaignIds.ts` — canonical `-inbound`/`-outbound` campaign-id derivation from a Connect instance id. Duplicated verbatim in `workflow-outboundiq-number-import` and guarded by a drift test so the two copies cannot diverge. `ani-lookup` uses `outboundCampaignId(<instance-id>)` (from the contact's `InstanceARN`) as the `/assignment` `dialer_campaign`, and `post-call` reports the same id.
- `dispositions.ts` — the disposition registry `number-import` upserts into OutboundIQ, plus the `UNINFORMATIVE_AMD_STATUSES` filter and `FALLBACK_DISPOSITION_NAME` that `post-call` resolves with. Duplicated verbatim in `workflow-outboundiq-number-import` and drift-guarded, because a name this component reports but that component never registers is a dial OutboundIQ rejects.
- `connectContact.ts` — Amazon Connect contact access: `fetchContactDetails` (`DescribeContact` + `GetContactAttributes`) for post-call enrichment, and `recordAssignedAni` (`UpdateContactAttributes`) for `ani-lookup`. Attributes are keyed on the **initial** contact id, so both sides must agree.
- `arns.ts` — `instanceIdFromArn`, used by both handlers to derive the instance id from the ARN on their event (no env var needed).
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
