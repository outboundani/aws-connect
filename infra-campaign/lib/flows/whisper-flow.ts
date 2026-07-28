/**
 * Builds the Amazon Connect "whisper" flow content (JSON string) for the
 * outbound campaign. It invokes the OutboundIQ ANI-lookup Lambda, sets the
 * outbound caller ID to the returned ANI (falling back to the default ANI when
 * the lookup returns `status != "assigned"` or errors), greets the customer,
 * and disconnects.
 *
 * NOTE: Amazon Connect flow-language action `Type`/`Parameters` schemas evolve;
 * these are modeled on console exports. Before a production deploy, validate by
 * exporting an equivalent flow from the Connect console and diffing. The flow
 * requires the instance to be onboarded to outbound campaigns, which
 * `infra-connect` does at deploy time.
 */
export interface WhisperFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
  /**
   * Default fallback ANI (E.164) applied when the lookup does not assign one.
   * Omit while the operator has not claimed a number yet: the fallback
   * `UpdateContactCallerId` action is then left out of the flow entirely rather
   * than published with a non-E.164 placeholder, so the flow always deploys.
   * Connect then uses the outbound caller ID of the queue behind the flow.
   */
  defaultAni?: string;
}

const IDS = {
  logging: "00000000-0000-4000-8000-000000000001",
  invokeLambda: "00000000-0000-4000-8000-000000000002",
  compareStatus: "00000000-0000-4000-8000-000000000003",
  setAssignedCallerId: "00000000-0000-4000-8000-000000000004",
  setDefaultCallerId: "00000000-0000-4000-8000-000000000005",
  sayHello: "00000000-0000-4000-8000-000000000006",
  disconnect: "00000000-0000-4000-8000-000000000007",
} as const;

export function buildWhisperFlowContent(tokens: WhisperFlowTokens): string {
  // Where the "lookup did not assign an ANI" paths go. With no default ANI
  // configured there is nothing to set, so they skip straight to the greeting.
  const fallback = tokens.defaultAni === undefined ? IDS.sayHello : IDS.setDefaultCallerId;
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.logging,
    Metadata: {
      entryPointPosition: { x: 20, y: 20 },
      name: "OutboundIqWhisperFlow",
      description: "Set outbound ANI from OutboundIQ, greet, and disconnect.",
      type: "outboundWhisper",
      status: "PUBLISHED",
      ActionMetadata: {},
    },
    Actions: [
      {
        Identifier: IDS.logging,
        Type: "UpdateFlowLoggingBehavior",
        Parameters: { FlowLoggingBehavior: "Enabled" },
        Transitions: { NextAction: IDS.invokeLambda },
      },
      {
        Identifier: IDS.invokeLambda,
        Type: "InvokeLambdaFunction",
        Parameters: {
          LambdaFunctionARN: tokens.aniLookupArn,
          InvocationTimeLimitSeconds: "8",
        },
        Transitions: {
          NextAction: IDS.compareStatus,
          Errors: [{ NextAction: fallback, ErrorType: "NoMatchingError" }],
        },
      },
      {
        Identifier: IDS.compareStatus,
        Type: "Compare",
        Parameters: { ComparisonValue: "$.External.status" },
        Transitions: {
          NextAction: fallback,
          Conditions: [
            {
              NextAction: IDS.setAssignedCallerId,
              Condition: { Operator: "Equals", Operands: ["assigned"] },
            },
          ],
          Errors: [{ NextAction: fallback, ErrorType: "NoMatchingCondition" }],
        },
      },
      {
        Identifier: IDS.setAssignedCallerId,
        Type: "UpdateContactCallerId",
        Parameters: { CallerId: { Number: "$.External.outbound_ani" } },
        Transitions: {
          NextAction: IDS.sayHello,
          Errors: [{ NextAction: fallback, ErrorType: "NoMatchingError" }],
        },
      },
      ...(tokens.defaultAni === undefined
        ? []
        : [
            {
              Identifier: IDS.setDefaultCallerId,
              Type: "UpdateContactCallerId",
              Parameters: { CallerId: { Number: tokens.defaultAni } },
              Transitions: {
                NextAction: IDS.sayHello,
                Errors: [{ NextAction: IDS.sayHello, ErrorType: "NoMatchingError" }],
              },
            },
          ]),
      {
        Identifier: IDS.sayHello,
        Type: "MessageParticipant",
        Parameters: { Text: "Hello, this is a test call from the OutboundIQ campaign. Goodbye." },
        Transitions: {
          NextAction: IDS.disconnect,
          Errors: [{ NextAction: IDS.disconnect, ErrorType: "NoMatchingError" }],
        },
      },
      {
        Identifier: IDS.disconnect,
        Type: "DisconnectParticipant",
        Parameters: {},
        Transitions: {},
      },
    ],
  };

  return JSON.stringify(flow);
}
