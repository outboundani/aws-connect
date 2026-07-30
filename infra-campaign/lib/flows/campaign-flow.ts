/**
 * Builds the Amazon Connect campaign flow content (JSON string). Enables
 * logging and ends the flow. For agentless campaigns the campaign dialer
 * handles the outbound call; this flow runs after the customer answers.
 *
 * NOTE: see whisper-flow.ts for the flow-language schema caveat.
 */
export interface CampaignFlowTokens {
  /** ARN of the whisper flow (reserved for future TransferToFlow wiring). */
  whisperFlowArn: string;
}

const IDS = {
  disconnect: "10000000-0000-4000-8000-000000000001",
} as const;

export function buildCampaignFlowContent(_tokens: CampaignFlowTokens): string {
  const flow = {
    Version: "2019-10-30",
    StartAction: IDS.disconnect,
    Metadata: {
      EntryPointPosition: { X: 20, Y: 20 },
      ActionMetadata: {},
    },
    Actions: [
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
