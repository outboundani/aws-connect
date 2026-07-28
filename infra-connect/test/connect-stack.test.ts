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

  it("grants every action the documented onboarding policy requires", () => {
    // A missing action fails the job asynchronously with IAM_ACCESS_DENIED or
    // EVENT_BRIDGE_ACCESS_DENIED, and that status is then replayed for 14 days, so
    // the list is asserted rather than left to drift.
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith([
              "connect-campaigns:StartInstanceOnboardingJob",
              "connect-campaigns:GetInstanceOnboardingJobStatus",
              "connect-campaigns:DeleteInstanceOnboardingJob",
              "connect-campaigns:GetConnectInstanceConfig",
              "connect:DescribeInstance",
              "connect:DescribeInstanceAttribute",
              "connect:UpdateInstanceAttribute",
              "connect:ListInstances",
              "ds:DescribeDirectories",
              "events:PutRule",
              "events:PutTargets",
              "iam:AttachRolePolicy",
              "iam:PutRolePolicy",
            ]),
          }),
        ]),
      }),
    });
  });

  it("reports the onboarding status as a stack output", () => {
    // StartInstanceOnboardingJob returns HTTP 200 with the outcome in the body, so
    // a failed onboarding leaves this stack green; the output is what makes it
    // visible here instead of as an infra-campaign error two stacks later.
    const outputs = template.findOutputs("CampaignsOnboardingStatus");
    expect(Object.keys(outputs)).toHaveLength(1);
    expect(JSON.stringify(outputs.CampaignsOnboardingStatus.Value)).toContain(
      "connectInstanceOnboardingJobStatus.status",
    );
  });

  it("does not request failureCode, which is absent unless the job failed", () => {
    // getResponseField on a missing attribute fails the stack operation, so asking
    // for failureCode would turn every successful deploy red.
    const resources = template.findResources("Custom::AWS");
    const onboarding = JSON.stringify(Object.values(resources)[0]?.Properties);
    expect(onboarding).toContain("connectInstanceOnboardingJobStatus.status");
    expect(onboarding).not.toContain("failureCode");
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
