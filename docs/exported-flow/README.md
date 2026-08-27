# Exported contact flows

Contact flow JSON exported from the Amazon Connect console, kept as the
human-readable record of what Connect actually accepted and published. The
authoritative definition remains the CDK builders in
[infra-campaign/lib/flows/](../../infra-campaign/lib/flows/) — these files are
evidence, not source.

| File | Flow | Type | Exported at status |
|------|------|------|--------------------|
| [dev-connect-poc-whisper-flow.json](dev-connect-poc-whisper-flow.json) | `dev-connect-poc-whisper-flow` | `outboundWhisper` | `PUBLISHED` |

The campaign contact flow (`dev-connect-poc-campaign-contact-flow`) has no export
yet; see **P2.1** in the [Production Roadmap](../production-roadmap.md). Those are
the only two flows the POC builds — the orchestrated dialer flow is designed but
not built, so it has nothing to export.

## Redaction

The AWS account ID has been replaced with `<account-id>` in both places it
appears — the `LambdaFunctionARN` parameter on the `InvokeLambdaFunction` action,
and the `displayName` mirror of it under `Metadata.ActionMetadata`. Substitute
the real account ID before importing the file into a Connect instance; the
console rejects a malformed ARN.

No other value in the file was altered.

## Comparing against the CDK builder

Only the `Actions` array is meaningful for this comparison. It matches
`buildWhisperFlowContent` in
[whisper-flow.ts](../../infra-campaign/lib/flows/whisper-flow.ts) — same four
action identifiers, the `CompleteOutboundCall` block carrying the JSONPath
`CallerId`, and the `NoMatchingError` transition that routes a failed Lambda
invoke to call placement.

Everything under `Metadata` is added by the console and is expected to differ:
`ActionMetadata` node positions (all zeroed here because the flow was built by
CloudFormation rather than dragged in the designer), `Annotations`, `name`,
`description`, `type`, `status`, and `hash`. Differences there are not drift.

The `claimedPhoneNumber` and `callerIdSource` entries under the
`CompleteOutboundCall` metadata are how the designer renders the JSONPath caller
ID as a form field. They carry no runtime meaning — the `Parameters` block on the
action itself is what executes.
