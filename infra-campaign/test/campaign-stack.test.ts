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

  it("whisper flow invokes the ANI Lambda and sets the caller id", () => {
    // Content renders as an Fn::Join because it embeds the ANI Lambda ARN token.
    template.hasResourceProperties("AWS::Connect::ContactFlow", {
      Type: "OUTBOUND_WHISPER",
      Content: {
        "Fn::Join": Match.arrayWith([
          Match.arrayWith([Match.stringLikeRegexp("InvokeLambdaFunction")]),
        ]),
      },
    });
    template.hasResourceProperties("AWS::Connect::ContactFlow", {
      Type: "OUTBOUND_WHISPER",
      Content: {
        "Fn::Join": Match.arrayWith([
          Match.arrayWith([Match.stringLikeRegexp("UpdateContactCallerId")]),
        ]),
      },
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

  it("allows deploying while the manual Connect config is still 'TBD'", () => {
    // Deploying before the outbound number is claimed is intentionally
    // permitted; operators update connect/source-phone-number and
    // connect/default-ani later (see docs/operators-manual.md) and redeploy.
    const rules = template.toJSON().Rules ?? {};
    expect(rules.ConnectManualConfigSet).toBeUndefined();
  });

  it("deploys the sample contact list", () => {
    template.resourceCountIs("Custom::CDKBucketDeployment", 1);
  });
});
