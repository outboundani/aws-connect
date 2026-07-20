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
 * will not deploy until the instance is onboarded to outbound campaigns.
 */
export interface WhisperFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
  /** Default fallback ANI (E.164) applied when the lookup does not assign one. */
  defaultAni: string;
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
          Errors: [{ NextAction: IDS.setDefaultCallerId, ErrorType: "NoMatchingError" }],
        },
      },
      {
        Identifier: IDS.compareStatus,
        Type: "Compare",
        Parameters: { ComparisonValue: "$.External.status" },
        Transitions: {
          NextAction: IDS.setDefaultCallerId,
          Conditions: [
            {
              NextAction: IDS.setAssignedCallerId,
              Condition: { Operator: "Equals", Operands: ["assigned"] },
            },
          ],
          Errors: [{ NextAction: IDS.setDefaultCallerId, ErrorType: "NoMatchingCondition" }],
        },
      },
      {
        Identifier: IDS.setAssignedCallerId,
        Type: "UpdateContactCallerId",
        Parameters: { CallerId: { Number: "$.External.outbound_ani" } },
        Transitions: {
          NextAction: IDS.sayHello,
          Errors: [{ NextAction: IDS.setDefaultCallerId, ErrorType: "NoMatchingError" }],
        },
      },
      {
        Identifier: IDS.setDefaultCallerId,
        Type: "UpdateContactCallerId",
        Parameters: { CallerId: { Number: tokens.defaultAni } },
        Transitions: {
          NextAction: IDS.sayHello,
          Errors: [{ NextAction: IDS.sayHello, ErrorType: "NoMatchingError" }],
        },
      },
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
