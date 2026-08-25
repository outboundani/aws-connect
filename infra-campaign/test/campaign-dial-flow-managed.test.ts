import {
  buildManagedCampaignDialFlowContent,
  VoiceSendAction,
} from "../lib/flows/campaign-dial-flow-managed";

const TOKENS = {
  aniLookupArn:
    "arn:aws:lambda:us-east-1:111122223333:function:dev-connect-poc-workflow-ani-lookup",
  segmentArn: "arn:aws:profile:us-east-1:111122223333:domains/dev-connect-poc/segments/prospects",
};

const SEND_ACTIONS: VoiceSendAction[] = ["PutDialRequest", "SendCommunication"];

interface Action {
  Identifier: string;
  Type: string;
  Parameters: Record<string, unknown>;
  Transitions?: {
    NextAction?: string;
    Errors?: { NextAction: string; ErrorType: string }[];
  };
}

interface Flow {
  Version: string;
  StartAction: string;
  Actions: Action[];
}

function flowFor(sendAction: VoiceSendAction): Flow {
  return JSON.parse(buildManagedCampaignDialFlowContent(TOKENS, sendAction)) as Flow;
}

function actionOfType(flow: Flow, type: string): Action {
  const action = flow.Actions.find((a) => a.Type === type);
  if (!action) {
    throw new Error(`no ${type} action in the flow`);
  }
  return action;
}

/**
 * The block that places the dial, found by its dial criteria rather than its
 * type -- the type is the thing under test and differs between variants.
 */
function dialAction(flow: Flow): Action {
  const action = flow.Actions.find((a) => "dialCriteriaRules" in a.Parameters);
  if (!action) {
    throw new Error("no action carrying dialCriteriaRules in the flow");
  }
  return action;
}

describe.each(SEND_ACTIONS)("managed campaign dial flow (%s)", (sendAction) => {
  const flow = flowFor(sendAction);

  it("reads the profile, looks up the ANI, then dials", () => {
    expect(flow.StartAction).toBe(actionOfType(flow, "CustomerProfiles").Identifier);
    const profile = actionOfType(flow, "CustomerProfiles");
    const lookup = actionOfType(flow, "InvokeLambda");
    expect(profile.Transitions?.NextAction).toBe(lookup.Identifier);
    expect(lookup.Transitions?.NextAction).toBe(dialAction(flow).Identifier);
    expect(dialAction(flow).Transitions?.NextAction).toBe(
      actionOfType(flow, "EndFlowExecution").Identifier,
    );
  });

  it("passes the prospect number on the invoke", () => {
    // Without this the handler has no contact to fall back to and logs
    // "no prospect phone number available on the invoke".
    expect(actionOfType(flow, "InvokeLambda").Parameters).toMatchObject({
      LambdaFunctionARN: TOKENS.aniLookupArn,
      InvocationType: "SYNCHRONOUS",
      ResponseValidation: { ResponseType: "STRING_MAP" },
      LambdaInvocationAttributes: { prospect_phone: "$.Customer.PhoneNumber" },
    });
  });

  it("names the segment in the dial criteria", () => {
    // AWS documents dialCriteriaRules as mandatory for MANAGED voice campaigns.
    expect(dialAction(flow).Parameters.dialCriteriaRules).toEqual([
      {
        type: "CheckSegmentMembershipForCustomerProfile",
        segmentArn: TOKENS.segmentArn,
      },
    ]);
  });

  it("takes the dial's source endpoint from the resolved phone-number ARN", () => {
    // The ARN form, not the E.164 the whisper flow uses: SourceEndpoint takes
    // CONNECT_PHONENUMBER_ARN.
    expect(dialAction(flow).Parameters.SourceEndpoint).toEqual({
      Address: "$.LambdaInvocation.ResultData.outbound_ani_arn",
      Type: "CONNECT_PHONENUMBER_ARN",
    });
  });

  it("still dials when the profile read or the Lambda errors", () => {
    // A lookup failure must place the call on the campaign's own number rather
    // than abandoning the prospect.
    const dial = dialAction(flow);
    for (const type of ["CustomerProfiles", "InvokeLambda"]) {
      expect(actionOfType(flow, type).Transitions?.Errors).toEqual([
        { NextAction: expect.any(String), ErrorType: "NoMatchingError" },
      ]);
    }
    expect(actionOfType(flow, "InvokeLambda").Transitions?.Errors?.[0].NextAction).toBe(
      dial.Identifier,
    );
    expect(JSON.stringify(flow)).not.toContain("DisconnectParticipant");
  });

  it("terminates without a Transitions key, as AWS's examples do", () => {
    expect(actionOfType(flow, "EndFlowExecution").Transitions).toBeUndefined();
  });
});

it("differs between the two send actions only in the send action", () => {
  // The variants come off one shared action list so they cannot drift apart
  // while both remain unverified.
  const normalize = (sendAction: VoiceSendAction): Flow => {
    const flow = flowFor(sendAction);
    dialAction(flow).Type = "<send>";
    return flow;
  };
  expect(normalize("PutDialRequest")).toEqual(normalize("SendCommunication"));
  expect(dialAction(flowFor("PutDialRequest")).Type).toBe("PutDialRequest");
  expect(dialAction(flowFor("SendCommunication")).Type).toBe("SendCommunication");
});
