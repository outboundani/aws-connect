/**
 * Builds the Amazon Connect `CAMPAIGN` flow content (JSON string) that chooses
 * the source number for each campaign dial.
 *
 * Flow: InvokeLambda (ani-lookup) → PutDialRequest → EndFlowExecution
 *
 * This is the campaign-path counterpart to whisper-flow.ts: the same Lambda and
 * the same fall-through-on-error shape, in a different block vocabulary. The
 * dial request needs the ANI as a phone-number ARN rather than E.164, which is
 * why the handler returns `outbound_ani_arn` alongside `outbound_ani`.
 *
 * CAMPAIGN flows cannot be authored in the Connect flow designer, so this is the
 * only definition of it, and campaigns are attached to it out of band with
 * `aws connectcampaignsv2 update-campaign-flow-association`.
 *
 * UNVERIFIED, unlike whisper-flow.ts whose actions were confirmed against a
 * console export. These are inferred from AWS's SMS campaign-flow examples and
 * the journey block documentation, and a wrong guess surfaces as
 * `InvalidContactFlowException` when CloudFormation creates the flow:
 *  - the `InvokeLambda` parameter names, and whether the block accepts
 *    caller-supplied `Parameters` at all (the handler falls back to reading the
 *    prospect number off the contact, which a campaign dial does not have yet)
 *  - whether `PutDialRequest` also requires `dialCriteriaRules`, which AWS
 *    documents as mandatory for `MANAGED` voice campaigns and which names a
 *    Customer Profiles segment this project does not have
 *  - whether `SourceEndpoint` accepts E.164, which would make the ARN lookup in
 *    the handler unnecessary
 * To settle them, create a campaign in the console and read its generated flow
 * with `describe-campaign` followed by `describe-contact-flow`.
 */
export interface CampaignDialFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
}

const IDS = {
  aniLookup: "20000000-0000-4000-8000-000000000001",
  dial: "20000000-0000-4000-8000-000000000002",
  endFlow: "20000000-0000-4000-8000-000000000003",
} as const;

export function buildCampaignDialFlowContent(tokens: CampaignDialFlowTokens): string {
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.aniLookup,
    Metadata: {
      entryPointPosition: { x: 40, y: 40 },
      ActionMetadata: {},
    },
    Actions: [
      {
        Identifier: IDS.aniLookup,
        Type: "InvokeLambda",
        Parameters: {
          LambdaFunctionARN: tokens.aniLookupArn,
          InvocationTimeLimitSeconds: "8",
          InvocationType: "SYNCHRONOUS",
          ResponseValidation: { ResponseType: "STRING_MAP" },
        },
        // A Lambda failure falls through to the dial rather than abandoning it:
        // the prospect is still called, on the campaign's configured number.
        Transitions: {
          NextAction: IDS.dial,
          Conditions: [],
          Errors: [{ NextAction: IDS.dial, ErrorType: "NoMatchingError" }],
        },
      },
      {
        // Places the dial with the ANI OutboundIQ assigned. An empty address is
        // the fallback: Connect uses the campaign's own source number, so a bad
        // lookup can never present a number that is not claimed.
        Identifier: IDS.dial,
        Type: "PutDialRequest",
        Parameters: {
          SourceEndpoint: {
            Address: "$.LambdaInvocation.ResultData.outbound_ani_arn",
            Type: "CONNECT_PHONENUMBER_ARN",
          },
        },
        Transitions: {
          NextAction: IDS.endFlow,
          Conditions: [],
          Errors: [{ NextAction: IDS.endFlow, ErrorType: "NoMatchingError" }],
        },
      },
      {
        // No Transitions key, matching AWS's documented campaign-flow examples;
        // the whisper flow's terminator carries an empty one.
        Identifier: IDS.endFlow,
        Type: "EndFlowExecution",
        Parameters: {},
      },
    ],
  };

  return JSON.stringify(flow);
}
