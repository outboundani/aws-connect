import { App, Stack, Tags } from "aws-cdk-lib";
import { Annotations, Template, Match } from "aws-cdk-lib/assertions";
import { LambdasStack } from "../lib/stacks/lambdas-stack";
import {
  EnvironmentConfig,
  getEnvironmentConfig,
  resolveAlarmSnsEmail,
} from "../lib/config/environments";

function synthStack(overrides: Partial<EnvironmentConfig> = {}): Stack {
  const app = new App();
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = { ...getEnvironmentConfig("dev"), ...overrides };
  return new LambdasStack(app, "test-lambdas", { config, env: config.awsEnv });
}

function synth(overrides: Partial<EnvironmentConfig> = {}): Template {
  return Template.fromStack(synthStack(overrides));
}

/** Value of the stack's `AlarmSubscriptionStatus` output. */
function alarmStatus(template: Template): string {
  const outputs = template.findOutputs("AlarmSubscriptionStatus");
  return outputs.AlarmSubscriptionStatus.Value as string;
}

let template: Template;

beforeAll(() => {
  // Pin the alarm email off so an ALARM_SNS_EMAIL in the developer's shell cannot
  // change the shared template; the alarm-subscription cases synth their own.
  template = synth({ alarmSnsEmail: undefined, alarmSnsEmailRejected: undefined });
});

describe("LambdasStack", () => {
  it("creates four Node.js 24 Lambdas with X-Ray tracing", () => {
    template.resourceCountIs("AWS::Lambda::Function", 4);
    template.allResourcesProperties("AWS::Lambda::Function", {
      Runtime: "nodejs24.x",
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

  // The handler upserts sequentially and pays two round trips per existing
  // record, so the timeout is the Lambda maximum rather than a tight bound.
  it("gives the number-import Lambda the full 15 minutes to finish a re-import", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "dev-connect-poc-workflow-number-import",
      Timeout: 900,
    });
  });

  // EventBridge Scheduler, not an events.Rule: a UTC cron would drift an hour off
  // 2 AM Eastern twice a year. dryRun is explicit so the payload cannot be read
  // as "whatever the handler defaults to".
  it("runs the number-import Lambda nightly at 2 AM Eastern with retries", () => {
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      Name: "dev-connect-poc-number-import-nightly",
      ScheduleExpression: "cron(0 2 * * ? *)",
      ScheduleExpressionTimezone: "America/New_York",
      Target: Match.objectLike({
        Input: '{"dryRun":false}',
        RetryPolicy: { MaximumEventAgeInSeconds: 3600, MaximumRetryAttempts: 2 },
      }),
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

  it("lets ani-lookup resolve an assigned ANI to its phone-number ARN", () => {
    // Single action, so CDK renders Action as a string rather than a list --
    // which is also what keeps this distinct from number-import's grant.
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: "connect:ListPhoneNumbersV2", Effect: "Allow" }),
        ]),
      },
    });
  });

  it("configures ani-lookup with the Connect instance id, for invokes with no contact", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "dev-connect-poc-workflow-ani-lookup",
      Environment: {
        Variables: Match.objectLike({ CONNECT_INSTANCE_ID: Match.anyValue() }),
      },
    });
  });

  it("grants the campaign handlers contact-scoped Connect access for dial attribution", () => {
    for (const actions of [
      ["connect:DescribeContact", "connect:GetContactAttributes"],
      ["connect:UpdateContactAttributes"],
    ]) {
      template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: actions.length === 1 ? actions[0] : Match.arrayWith(actions),
              Effect: "Allow",
              Resource: Match.anyValue(),
            }),
          ]),
        },
      });
    }
  });

  // post-call reports the instance alias as the OutboundIQ campaign name, which
  // is what OutboundIQ matches a dial on, and resolves queue/agent ids to names.
  it("grants the post-call Lambda the Connect reads behind the reported names", () => {
    for (const actions of [
      ["connect:DescribeInstance"],
      ["connect:DescribeQueue", "connect:DescribeUser"],
    ]) {
      template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: actions.length === 1 ? actions[0] : Match.arrayWith(actions),
              Effect: "Allow",
              Resource: Match.anyValue(),
            }),
          ]),
        },
      });
    }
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
    // 4 error alarms + duration + post-call dlq depth + contact-event dlq depth
    //   + ani-lookup {ApiTimeout, AuthFailure, AttributeWriteFailed}
    //   + post-call {DispositionSkippedIncomplete, ContactLookupFailed}
    //   + reporting {AuthFailure, MalformedResponse}
    //   + number-import {AuthFailure} = 15
    template.resourceCountIs("AWS::CloudWatch::Alarm", 15);
  });

  it("alarms when ani-lookup cannot record the assigned ANI on the contact", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "OutboundIQ/Campaign",
      MetricName: "AttributeWriteFailed",
      Dimensions: Match.arrayWith([{ Name: "Handler", Value: "ani-lookup" }]),
    });
  });

  it("alarms on dispositions the post-call handler could not attribute or enrich", () => {
    for (const metricName of ["DispositionSkippedIncomplete", "ContactLookupFailed"]) {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        Namespace: "OutboundIQ/Campaign",
        MetricName: metricName,
        Dimensions: Match.arrayWith([{ Name: "Handler", Value: "post-call" }]),
      });
    }
  });

  it("alarms on the contact-event DLQ so failed enrichments are not lost silently", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "dev-connect-poc-contact-event-dlq-depth",
      MetricName: "ApproximateNumberOfMessagesVisible",
    });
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

describe("ALARM_SNS_EMAIL handling", () => {
  it.each([
    ["a valid address", "ops@example.com", "ops@example.com"],
    ["surrounding whitespace", "  ops@example.com\n", "ops@example.com"],
  ])("accepts %s", (_label, raw, expected) => {
    expect(resolveAlarmSnsEmail(raw)).toEqual({ alarmSnsEmail: expected });
  });

  it.each([
    ["no @", "ops.example.com"],
    ["no dot in the domain", "ops@example"],
    ["an internal space", "ops @example.com"],
    ["a comma-separated list", "ops@example.com,dev@example.com"],
    ["a name-and-address form", "Ops <ops@example.com>"],
  ])("rejects %s", (_label, raw) => {
    expect(resolveAlarmSnsEmail(raw)).toEqual({ alarmSnsEmailRejected: raw.trim() });
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace only", "   "],
  ])("treats %s as no subscriber", (_label, raw) => {
    expect(resolveAlarmSnsEmail(raw)).toEqual({});
  });

  it("subscribes a valid address and reports it", () => {
    const valid = synth({ alarmSnsEmail: "ops@example.com" });
    valid.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: "ops@example.com",
    });
    expect(alarmStatus(valid)).toContain("subscribed: ops@example.com");
  });

  it("drops an invalid address with a warning instead of failing the deploy", () => {
    // An AWS::SNS::Subscription with a malformed endpoint fails the stack, so a
    // typo in this optional repository variable must not block a deploy.
    const stack = synthStack({ alarmSnsEmailRejected: "not-an-email" });
    Template.fromStack(stack).resourceCountIs("AWS::SNS::Subscription", 0);
    Annotations.fromStack(stack).hasWarning(
      "*",
      Match.stringLikeRegexp("ALARM_SNS_EMAIL is not a single valid email address"),
    );
    expect(alarmStatus(Template.fromStack(stack))).toContain("ignored invalid");
  });

  it("creates no subscription when none is configured", () => {
    template.resourceCountIs("AWS::SNS::Subscription", 0);
    expect(alarmStatus(template)).toContain("none configured");
  });
});
