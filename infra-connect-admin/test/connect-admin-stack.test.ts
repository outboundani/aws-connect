import { App, Tags } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { ConnectAdminStack } from "../lib/stacks/connect-admin-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

function synth(context: Record<string, unknown> = {}): Template {
  const app = new App({ context });
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = getEnvironmentConfig("dev");
  const stack = new ConnectAdminStack(app, "test-admin", { config, env: config.awsEnv });
  return Template.fromStack(stack);
}

describe("ConnectAdminStack", () => {
  it("creates hours, queue, routing profile, and security profile", () => {
    const template = synth();
    template.resourceCountIs("AWS::Connect::HoursOfOperation", 1);
    template.resourceCountIs("AWS::Connect::Queue", 1);
    template.resourceCountIs("AWS::Connect::RoutingProfile", 1);
    template.resourceCountIs("AWS::Connect::SecurityProfile", 1);
  });

  it("publishes the queue ARN to SSM", () => {
    const template = synth();
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/connect/queue-arn",
    });
  });

  it("does not create a sample agent without a password", () => {
    const template = synth();
    template.resourceCountIs("AWS::Connect::User", 0);
  });

  it("creates the sample agent when a password is supplied", () => {
    const template = synth({ agentPassword: "S4mple-Passw0rd!" });
    template.resourceCountIs("AWS::Connect::User", 1);
  });
});
