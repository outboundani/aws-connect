/**
 * Builds the Amazon Connect contact flow content (JSON string) the campaign
 * runs when a dial is answered.
 *
 * Flow: Logging → Disconnect
 *
 * The flow is deliberately a no-op. An agentless campaign has already placed
 * the call by the time this runs, so nothing here can affect the number the
 * prospect saw -- see docs/integration-findings.md.
 *
 * The type is CONTACT_FLOW, Connect's inbound type, which is the only type
 * `connectContactFlowId` accepts. A CAMPAIGN-type flow is a different thing
 * (dial orchestration, passed as `connectCampaignFlowArn`, left unset here) and
 * an OUTBOUND_WHISPER flow cannot run on this path at all.
 *
 * NOTE: see whisper-flow.ts for the flow-language schema caveat. The
 * terminator is DisconnectParticipant rather than the EndFlowExecution the
 * whisper flow uses, because this flow holds a live call that should be hung
 * up.
 */
const IDS = {
  logging: "10000000-0000-4000-8000-000000000001",
  disconnect: "10000000-0000-4000-8000-000000000002",
} as const;

export function buildCampaignContactFlowContent(): string {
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
        Transitions: { NextAction: IDS.disconnect },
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
