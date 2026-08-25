/**
 * Builds the Amazon Connect `CAMPAIGN` flow content (JSON string) for a
 * `MANAGED` campaign that draws prospects from a Customer Profiles segment and
 * chooses each dial's source number from OutboundIQ.
 *
 * Flow: CustomerProfiles (GetProfile) → InvokeLambda (ani-lookup) → voice send
 * → EndFlowExecution
 *
 * This is the segment-sourced counterpart to campaign-dial-flow.ts. That file
 * targets the campaign this stack actually deploys, which takes contacts from
 * `PutOutboundRequestBatch` and so has no profile to read a prospect number
 * from -- the gap that makes its `InvokeLambda` reach the handler with nothing
 * to look up. A `MANAGED` campaign has a profile per recipient, which is where
 * `prospect_phone` comes from here.
 *
 * NOTHING CONSUMES THIS. It is not wired into campaign-stack.ts and no flow
 * resource is built from it, deliberately: the two send-action shapes below
 * cannot both be right, and picking one blind would risk the deploy for no
 * information. See docs/managed-campaign-ani.md for the design this belongs to
 * and the console-export procedure that settles it.
 *
 * UNVERIFIED, more so than campaign-dial-flow.ts, which at least mirrors AWS's
 * own SMS campaign-flow example field for field. Beyond the fields that file
 * already lists, these are inferred here:
 *  - `Type: "CustomerProfiles"` with a `GetProfile` action, and whether the
 *    block is needed at all. AWS documents `$.Customer.*` as available after a
 *    Customer Profiles block in a *contact* flow; whether a campaign flow
 *    already has it populated for the segment's profile is not documented.
 *  - `LambdaInvocationAttributes` as the carrier for function input parameters.
 *    That is the field name in the contact-flow vocabulary; the journey
 *    `InvokeLambda` block's equivalent is undocumented.
 *  - `$.Customer.PhoneNumber` as the prospect's number. A profile can also hold
 *    Mobile/Home/Business numbers, and engagement preference may dial one of
 *    those instead -- in which case the ANI would be optimized against a
 *    number the prospect was not called on.
 */
export interface ManagedCampaignDialFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
  /**
   * Customer Profiles segment the campaign draws from. AWS documents
   * `dialCriteriaRules` as mandatory for `MANAGED` voice campaigns, and it
   * names this segment.
   */
  segmentArn: string;
}

/**
 * The two candidate names for the block that places a `MANAGED` voice dial.
 * Both are documented by AWS, neither for this exact use, and they cannot both
 * be the action a campaign flow accepts:
 *
 *  - `PutDialRequest` is what AWS's "create a campaign using the API or CLI"
 *    page lists as the voice send in a retry flow, and the page that documents
 *    `dialCriteriaRules` as mandatory for `MANAGED` voice. It never shows the
 *    action carrying a source endpoint.
 *  - `SendCommunication` is what the journey **Send communication** block
 *    documents as its flow-language action, covering voice alongside SMS and
 *    email. It is the only place AWS documents choosing the "From" number from
 *    a Lambda result, but it does so as a console field rather than as JSON.
 */
export type VoiceSendAction = "PutDialRequest" | "SendCommunication";

const IDS = {
  getProfile: "30000000-0000-4000-8000-000000000001",
  aniLookup: "30000000-0000-4000-8000-000000000002",
  dial: "30000000-0000-4000-8000-000000000003",
  endFlow: "30000000-0000-4000-8000-000000000004",
} as const;

export function buildManagedCampaignDialFlowContent(
  tokens: ManagedCampaignDialFlowTokens,
  sendAction: VoiceSendAction,
): string {
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.getProfile,
    Metadata: {
      entryPointPosition: { x: 40, y: 40 },
      ActionMetadata: {},
    },
    Actions: [
      {
        // Populates the `$.Customer.*` namespace from the segment's profile so
        // the invoke below has a prospect number to send. A failure here falls
        // through rather than abandoning the prospect, same as every other
        // error edge in this flow: the dial still goes out, on the campaign's
        // own number.
        Identifier: IDS.getProfile,
        Type: "CustomerProfiles",
        Parameters: {
          ProfileRequest: {
            Action: "GetProfile",
            // The attribute Connect populates on contacts dialed from a
            // Customer Profiles segment.
            ProfileId: "$.Attributes.connect_customer-profile_profile-id",
          },
        },
        Transitions: {
          NextAction: IDS.aniLookup,
          Conditions: [],
          Errors: [{ NextAction: IDS.aniLookup, ErrorType: "NoMatchingError" }],
        },
      },
      {
        Identifier: IDS.aniLookup,
        Type: "InvokeLambda",
        Parameters: {
          LambdaFunctionARN: tokens.aniLookupArn,
          InvocationTimeLimitSeconds: "8",
          InvocationType: "SYNCHRONOUS",
          ResponseValidation: { ResponseType: "STRING_MAP" },
          // The handler reads `prospect_phone` off the invoke before it looks
          // for a contact, which is the whole reason a campaign dial can use
          // it: there is no contact yet when the number is chosen.
          LambdaInvocationAttributes: {
            prospect_phone: "$.Customer.PhoneNumber",
          },
        },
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
        Type: sendAction,
        Parameters: {
          // Casing is AWS's, not a typo on either key: the campaign-flow docs
          // spell the criteria rules lower-camel and the source endpoint upper.
          dialCriteriaRules: [
            {
              type: "CheckSegmentMembershipForCustomerProfile",
              segmentArn: tokens.segmentArn,
            },
          ],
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
        // No Transitions key, matching AWS's documented campaign-flow examples.
        Identifier: IDS.endFlow,
        Type: "EndFlowExecution",
        Parameters: {},
      },
    ],
  };

  return JSON.stringify(flow);
}
