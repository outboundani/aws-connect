import { App, Tags } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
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
