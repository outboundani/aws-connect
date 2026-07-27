import { App, Tags } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { ConnectStack } from "../lib/stacks/connect-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

function synth(): Template {
  const app = new App();
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = getEnvironmentConfig("dev");
  const stack = new ConnectStack(app, "test-connect", { config, env: config.awsEnv });
  return Template.fromStack(stack);
}

let template: Template;
beforeAll(() => {
  template = synth();
});

describe("ConnectStack", () => {
  it("creates a Connect instance with inbound + outbound calls and flow logs", () => {
    template.hasResourceProperties("AWS::Connect::Instance", {
      IdentityManagementType: "CONNECT_MANAGED",
      Attributes: {
        InboundCalls: true,
        OutboundCalls: true,
        ContactflowLogs: true,
      },
    });
  });

  it("publishes the instance ARN and id to SSM", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/connect/instance-arn",
    });
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/connect/instance-id",
    });
  });

  it("onboards the instance to outbound campaigns", () => {
    // infra-campaign cannot create its flows or campaign without this, so it is
    // automated rather than left as a manual console step. The call payload is an
    // Fn::Join because it embeds the instance-id token.
    const resources = template.findResources("Custom::AWS");
    const onboarding = JSON.stringify(Object.values(resources)[0]?.Properties);
    expect(onboarding).toContain("connectcampaignsv2");
    expect(onboarding).toContain("StartInstanceOnboardingJob");
    expect(onboarding).toContain('\\"encryptionConfig\\":{\\"enabled\\":false}');
  });

  it("grants the onboarding custom resource the service-linked role permission", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "iam:CreateServiceLinkedRole",
            Condition: {
              StringEquals: { "iam:AWSServiceName": "connect-campaigns.amazonaws.com" },
            },
          }),
        ]),
      }),
    });
  });

  it("seeds manual-config placeholders for the source phone number and default ANI", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/connect/source-phone-number",
      Value: "TBD",
    });
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/connect/default-ani",
      Value: "TBD",
    });
  });
});
