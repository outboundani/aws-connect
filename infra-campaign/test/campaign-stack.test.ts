import { App, Tags } from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import { CampaignStack } from "../lib/stacks/campaign-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

function synth(): Template {
  const app = new App();
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = getEnvironmentConfig("dev");
  const stack = new CampaignStack(app, "test-campaign", { config, env: config.awsEnv });
  return Template.fromStack(stack);
}

let template: Template;
beforeAll(() => {
  template = synth();
});

/** Identifier of the whisper flow's fallback `UpdateContactCallerId` action. */
const DEFAULT_CALLER_ID_ACTION_ID = "00000000-0000-4000-8000-000000000005";

/**
 * The whisper flow's Content is an `Fn::If` over two pre-rendered variants, one
 * for the unclaimed placeholder and one for a real ANI. Returns both, serialized.
 */
function whisperFlowVariants(): { unset: string; set: string } {
  const flows = template.findResources("AWS::Connect::ContactFlow");
  const whisper = Object.values(flows).find(
    (resource) => resource.Properties.Type === "OUTBOUND_WHISPER",
  );
  const [condition, unset, set] = whisper?.Properties.Content["Fn::If"] as [
    string,
    unknown,
    unknown,
  ];
  expect(condition).toBe("ManualConnectConfigUnset");
  return { unset: JSON.stringify(unset), set: JSON.stringify(set) };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("CampaignStack", () => {
  it("creates an encrypted, versioned contact-list bucket", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: "dev-connect-poc-contact-list",
      VersioningConfiguration: { Status: "Enabled" },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: "aws:kms" } },
        ],
      },
    });
  });

  it("creates the whisper and campaign contact flows", () => {
    template.resourceCountIs("AWS::Connect::ContactFlow", 2);
    template.hasResourceProperties("AWS::Connect::ContactFlow", { Type: "OUTBOUND_WHISPER" });
    template.hasResourceProperties("AWS::Connect::ContactFlow", { Type: "CAMPAIGN" });
  });

  it("whisper flow invokes the ANI Lambda and sets the caller id", () => {
    const { unset, set } = whisperFlowVariants();
    expect(unset).toContain("InvokeLambdaFunction");
    expect(set).toContain("InvokeLambdaFunction");
    expect(set).toContain("UpdateContactCallerId");
  });

  it("omits the fallback caller-id action while the default ANI is unset", () => {
    // A non-E.164 placeholder must never reach a published flow, so the whole
    // action is dropped and lookup failures fall through to the greeting. Connect
    // then uses the outbound caller ID of the queue behind the flow.
    const { unset, set } = whisperFlowVariants();
    expect(unset).not.toContain(DEFAULT_CALLER_ID_ACTION_ID);
    expect(set).toContain(DEFAULT_CALLER_ID_ACTION_ID);
    expect(countOccurrences(unset, "UpdateContactCallerId")).toBe(1);
    expect(countOccurrences(set, "UpdateContactCallerId")).toBe(2);
  });

  it("creates an agentless connectcampaignsv2 campaign", () => {
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      Name: "dev-connect-poc-campaign",
      ChannelSubtypeConfig: {
        Telephony: Match.objectLike({ OutboundMode: { AgentlessConfig: {} } }),
      },
    });
  });

  it("grants Amazon Connect permission to invoke the ANI Lambda", () => {
    template.hasResourceProperties("AWS::Lambda::Permission", {
      Action: "lambda:InvokeFunction",
      Principal: "connect.amazonaws.com",
    });
  });

  it("associates the ANI Lambda with the Connect instance", () => {
    template.resourceCountIs("AWS::Connect::IntegrationAssociation", 1);
    template.hasResourceProperties("AWS::Connect::IntegrationAssociation", {
      IntegrationType: "LAMBDA_FUNCTION",
    });
  });

  it("omits the campaign source phone number while it is still 'TBD'", () => {
    // Claiming the number is a manual console step, so the deploy must stay green
    // without it. ConnectSourcePhoneNumber is optional and ConnectQueueId supplies
    // the caller ID instead, so the placeholder is dropped rather than published.
    template.hasCondition("ManualConnectConfigUnset", {
      "Fn::Equals": Match.arrayWith(["TBD"]),
    });
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      ChannelSubtypeConfig: {
        Telephony: Match.objectLike({
          DefaultOutboundConfig: Match.objectLike({
            ConnectSourcePhoneNumber: {
              "Fn::If": Match.arrayWith(["ManualConnectConfigUnset", { Ref: "AWS::NoValue" }]),
            },
          }),
        }),
      },
    });
  });

  it("deploys the sample contact list", () => {
    template.resourceCountIs("Custom::CDKBucketDeployment", 1);
  });
});
