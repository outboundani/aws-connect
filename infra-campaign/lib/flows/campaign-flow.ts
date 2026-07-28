/**
 * Builds the Amazon Connect campaign flow content (JSON string). Per the project
 * brief this flow simply transfers the connected outbound contact to the whisper
 * flow (which performs the ANI lookup, greeting, and disconnect).
 *
 * NOTE: see whisper-flow.ts for the flow-language schema caveat.
 */
export interface CampaignFlowTokens {
  /** ARN of the whisper flow to transfer to. */
  whisperFlowArn: string;
}

const IDS = {
  logging: "10000000-0000-4000-8000-000000000001",
  transfer: "10000000-0000-4000-8000-000000000002",
  disconnect: "10000000-0000-4000-8000-000000000003",
} as const;

export function buildCampaignFlowContent(tokens: CampaignFlowTokens): string {
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.logging,
    Metadata: {
      entryPointPosition: { x: 20, y: 20 },
      name: "OutboundIqCampaignFlow",
      description: "Outbound campaign flow: hand off to the whisper flow.",
      type: "campaign",
      status: "PUBLISHED",
      ActionMetadata: {},
    },
    Actions: [
      {
        Identifier: IDS.logging,
        Type: "UpdateFlowLoggingBehavior",
        Parameters: { FlowLoggingBehavior: "Enabled" },
        Transitions: { NextAction: IDS.transfer },
      },
      {
        Identifier: IDS.transfer,
        Type: "TransferToFlow",
        Parameters: { ContactFlowId: tokens.whisperFlowArn },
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
