import { App, Tags } from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import { LambdasStack } from "../lib/stacks/lambdas-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

function synth(): Template {
  const app = new App();
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = getEnvironmentConfig("dev");
  const stack = new LambdasStack(app, "test-lambdas", { config, env: config.awsEnv });
  return Template.fromStack(stack);
}

let template: Template;

beforeAll(() => {
  template = synth();
});

describe("LambdasStack", () => {
  it("creates four Node.js 20 Lambdas with X-Ray tracing", () => {
    template.resourceCountIs("AWS::Lambda::Function", 4);
    template.allResourcesProperties("AWS::Lambda::Function", {
      Runtime: "nodejs20.x",
      TracingConfig: { Mode: "Active" },
    });
  });

  it("configures the number-import Lambda with the Connect instance id env var", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "dev-connect-poc-workflow-number-import",
      Environment: {
        Variables: Match.objectLike({
          COMPONENT_NAME: "workflow-outboundiq-number-import",
          CONNECT_INSTANCE_ID: Match.anyValue(),
        }),
      },
    });
  });

  it("grants the number-import Lambda permission to list phone numbers and describe the instance", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith(["connect:ListPhoneNumbersV2", "connect:DescribeInstance"]),
            Effect: "Allow",
          }),
        ]),
      },
    });
  });

  it("creates a post-call queue with a DLQ after 3 receives and 14-day retention", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      MessageRetentionPeriod: 1209600, // 14 days
    });
    template.hasResourceProperties("AWS::SQS::Queue", {
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }),
    });
  });

  it("seeds the OutboundIQ API key secret with the CHANGE_ME placeholder", () => {
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "dev-connect-poc-outboundiq-api-key",
      SecretString: "CHANGE_ME",
    });
  });

  it("seeds the runtime SSM api-base-url parameter", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/outboundiq/api-base-url",
      Value: "https://api.outboundiq.cloud",
    });
  });

  it("creates an EventBridge rule for DISCONNECTED contact events scoped to the instance", () => {
    template.hasResourceProperties("AWS::Events::Rule", {
      EventPattern: {
        source: ["aws.connect"],
        "detail-type": ["Amazon Connect Contact Event"],
        detail: { eventType: ["DISCONNECTED"], instanceArn: Match.anyValue() },
      },
    });
  });

  it("gives the contact-event target a DLQ and capped retries", () => {
    template.hasResourceProperties("AWS::Events::Rule", {
      Targets: Match.arrayWith([
        Match.objectLike({
          DeadLetterConfig: { Arn: Match.anyValue() },
          RetryPolicy: { MaximumEventAgeInSeconds: 7200, MaximumRetryAttempts: 2 },
        }),
      ]),
    });
  });

  it("wires the reporting Lambda to SQS with partial batch failure reporting", () => {
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
  });

  it("creates alarms wired to an SNS topic", () => {
    template.resourceCountIs("AWS::SNS::Topic", 1);
    // 4 error alarms + duration + dlq depth
    //   + ani-lookup {ApiTimeout, AuthFailure}
    //   + reporting {AuthFailure, MalformedResponse}
    //   + number-import {AuthFailure} = 11
    template.resourceCountIs("AWS::CloudWatch::Alarm", 11);
  });

  it("alarms on the reporting handler's auth failures and dropped poison messages", () => {
    for (const metricName of ["AuthFailure", "MalformedResponse"]) {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        Namespace: "OutboundIQ/Campaign",
        MetricName: metricName,
        Dimensions: Match.arrayWith([{ Name: "Handler", Value: "reporting" }]),
      });
    }
  });

  it("alarms on the number-import handler's auth failures", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "OutboundIQ/NumberImport",
      MetricName: "AuthFailure",
      Dimensions: Match.arrayWith([{ Name: "Handler", Value: "number-import" }]),
    });
  });
});
