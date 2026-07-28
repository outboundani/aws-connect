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

  it("whisper flow invokes the ANI Lambda with correct parameters", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find(
      (r) => r.Properties.Type === "OUTBOUND_WHISPER",
    );
    const content = whisper?.Properties.Content as string;
    expect(content).toContain("InvokeLambdaFunction");
    expect(content).toContain("SYNCHRONOUS");
    expect(content).toContain("STRING_MAP");
    expect(content).toContain("EndFlowExecution");
  });

  it("whisper flow does not contain invalid action types", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find(
      (r) => r.Properties.Type === "OUTBOUND_WHISPER",
    );
    const content = whisper?.Properties.Content as string;
    expect(content).not.toContain("DisconnectParticipant");
    expect(content).not.toContain("MessageParticipant");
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
    template.hasCondition("SourcePhoneNumberUnset", {
      "Fn::Equals": Match.arrayWith(["TBD"]),
    });
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      ChannelSubtypeConfig: {
        Telephony: Match.objectLike({
          DefaultOutboundConfig: Match.objectLike({
            ConnectSourcePhoneNumber: {
              "Fn::If": Match.arrayWith(["SourcePhoneNumberUnset", { Ref: "AWS::NoValue" }]),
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
