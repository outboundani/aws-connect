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
    const whisper = Object.values(flows).find((r) => r.Properties.Type === "OUTBOUND_WHISPER");
    const content = JSON.stringify(whisper?.Properties.Content);
    expect(content).toContain("InvokeLambdaFunction");
    expect(content).toContain("SYNCHRONOUS");
    expect(content).toContain("STRING_MAP");
    expect(content).toContain("EndFlowExecution");
  });

  it("whisper flow sets caller ID via CompleteOutboundCall with JSONPath ANI", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find((r) => r.Properties.Type === "OUTBOUND_WHISPER");
    const content = JSON.stringify(whisper?.Properties.Content);
    expect(content).toContain("CompleteOutboundCall");
    expect(content).toContain("$.External.outbound_ani");
  });

  it("whisper flow does not contain invalid action types", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find((r) => r.Properties.Type === "OUTBOUND_WHISPER");
    const content = JSON.stringify(whisper?.Properties.Content);
    expect(content).not.toContain("DisconnectParticipant");
    expect(content).not.toContain("MessageParticipant");
  });

  it("exports the whisper flow ARN to SSM", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/campaign/whisper-flow-arn",
    });
  });

  it("creates an agentless connectcampaignsv2 campaign", () => {
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      Name: "dev-connect-poc-campaign",
      ChannelSubtypeConfig: {
        Telephony: Match.objectLike({ OutboundMode: { AgentlessConfig: {} } }),
      },
    });
  });

  it("tags the campaign with the instance ARN so the Connect UI can read it", () => {
    // The Connect admin website reads campaign state through the instance's
    // service-linked role, whose campaign permissions are scoped by this tag.
    // Dropping it does not fail a deploy -- it 403s the UI.
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      Tags: Match.arrayWith([Match.objectLike({ Key: "owner" })]),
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

  it("gates the campaign resource on the phone number being set", () => {
    // The campaign itself is skipped when the number is TBD, keeping deploys
    // green. Once the SSM parameter is updated, a redeploy creates the campaign.
    template.hasCondition("SourcePhoneNumberSet", {
      "Fn::Not": Match.arrayWith([{ "Fn::Equals": Match.arrayWith(["TBD"]) }]),
    });
    const campaigns = template.findResources("AWS::ConnectCampaignsV2::Campaign");
    const campaign = Object.values(campaigns)[0] as { Condition?: string };
    expect(campaign?.Condition).toBe("SourcePhoneNumberSet");
  });

  it("points the phone number status output at the parameter the stack reads", () => {
    const status = JSON.stringify(template.findOutputs("SourcePhoneNumberStatus"));
    expect(status).toContain("/dev/connect-poc/connect/source-phone-number");
  });

  it("deploys the sample contact list", () => {
    template.resourceCountIs("Custom::CDKBucketDeployment", 1);
  });
});
