/**
 * Builds the Amazon Connect "whisper" flow content (JSON string) for the
 * outbound campaign.
 *
 * Flow: Logging → InvokeLambda → CompleteOutboundCall (sets caller ID) → End
 *
 * The action type and CallerId parameter format were confirmed by exporting a
 * working outbound whisper flow directly from the Connect console. Key findings:
 *  - The block is "CompleteOutboundCall", not "CallPhoneNumber"
 *  - CallerId uses JSONPath syntax: { "Number": "$.External.outbound_ani" }
 */
export interface WhisperFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
}

const IDS = {
  logging: "00000000-0000-4000-8000-000000000001",
  invokeLambda: "00000000-0000-4000-8000-000000000002",
  completeCall: "00000000-0000-4000-8000-000000000003",
  disconnect: "00000000-0000-4000-8000-000000000004",
} as const;

export function buildWhisperFlowContent(tokens: WhisperFlowTokens): string {
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.logging,
    Metadata: {
      entryPointPosition: { x: 40, y: 40 },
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
          NextAction: IDS.completeCall,
          Errors: [{ NextAction: IDS.completeCall, ErrorType: "NoMatchingError" }],
        },
      },
      {
        // Sets the outbound caller ID to the ANI returned by the Lambda.
        // On fallback (empty outbound_ani) Connect uses the queue's default.
        Identifier: IDS.completeCall,
        Type: "CompleteOutboundCall",
        Parameters: {
          CallerId: {
            Number: "$.External.outbound_ani",
          },
        },
        Transitions: {
          NextAction: IDS.disconnect,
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
