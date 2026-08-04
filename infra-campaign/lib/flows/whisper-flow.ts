/**
 * Builds the Amazon Connect "whisper" flow content (JSON string) for the
 * outbound campaign. Enables logging, invokes the OutboundIQ ANI-lookup
 * Lambda, and — when the lookup succeeds — applies the returned ANI as the
 * outbound caller ID via a CallPhoneNumber block before the call connects.
 * On any failure the flow ends without changing the caller ID.
 *
 * The flow must be linked to the queue's outboundCallerConfig.outboundFlowId
 * (done in infra-connect-admin) for it to run on campaign calls.
 */
export interface WhisperFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
}

const IDS = {
  logging: "00000000-0000-4000-8000-000000000001",
  invokeLambda: "00000000-0000-4000-8000-000000000002",
  compareStatus: "00000000-0000-4000-8000-000000000003",
  callWithAni: "00000000-0000-4000-8000-000000000004",
  disconnect: "00000000-0000-4000-8000-000000000005",
} as const;

export function buildWhisperFlowContent(tokens: WhisperFlowTokens): string {
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.logging,
    Metadata: {
      EntryPointPosition: { X: 20, Y: 20 },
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
          InvocationType: "SYNCHRONOUS",
          ResponseValidation: { ResponseType: "STRING_MAP" },
        },
        Transitions: {
          NextAction: IDS.compareStatus,
          Errors: [{ NextAction: IDS.disconnect, ErrorType: "NoMatchingError" }],
        },
      },
      {
        // Branch on the `status` field returned by the Lambda.
        // "assigned" → set the caller ID. Anything else → end without changing it.
        Identifier: IDS.compareStatus,
        Type: "Compare",
        Parameters: { ComparisonValue: "$.External.status" },
        Transitions: {
          NextAction: IDS.disconnect,
          Conditions: [
            {
              NextAction: IDS.callWithAni,
              Condition: { Operator: "Equals", Operands: ["assigned"] },
            },
          ],
          Errors: [{ NextAction: IDS.disconnect, ErrorType: "NoMatchingCondition" }],
        },
      },
      {
        // Apply the ANI returned by OutboundIQ as the outbound caller ID.
        // Uses the CallPhoneNumber block per AWS documentation for dynamic
        // caller ID in outbound whisper flows (Namespace=External, Name=outbound_ani).
        Identifier: IDS.callWithAni,
        Type: "CallPhoneNumber",
        Parameters: {
          CallerId: {
            Namespace: "External",
            Name: "outbound_ani",
          },
        },
        Transitions: {
          NextAction: IDS.disconnect,
          Errors: [{ NextAction: IDS.disconnect, ErrorType: "NoMatchingError" }],
        },
      },
      {
        Identifier: IDS.disconnect,
        Type: "EndFlowExecution",
        Parameters: {},
        Transitions: {},
      },
    ],
  };

  return JSON.stringify(flow);
}
