/**
 * Builds the Amazon Connect "whisper" flow content (JSON string) for the
 * outbound campaign. Enables logging, invokes the OutboundIQ ANI-lookup
 * Lambda, and ends the flow. The Lambda response is available at runtime
 * under the $.External namespace for future caller-ID integration.
 *
 * NOTE: Amazon Connect flow-language action `Type`/`Parameters` schemas evolve;
 * these are modeled on console exports and AWS devguide specs. The flow
 * requires the instance to be onboarded to outbound campaigns, which
 * `infra-connect` does at deploy time.
 */
export interface WhisperFlowTokens {
  /** ARN of the OutboundIQ ANI-lookup Lambda. */
  aniLookupArn: string;
}

const IDS = {
  logging: "00000000-0000-4000-8000-000000000001",
  invokeLambda: "00000000-0000-4000-8000-000000000002",
  disconnect: "00000000-0000-4000-8000-000000000003",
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
