import * as path from "path";
import { Construct } from "constructs";
import {
  Annotations,
  CfnOutput,
  Duration,
  SecretValue,
  Stack,
  StackProps,
  TimeZone,
} from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as schedulerTargets from "aws-cdk-lib/aws-scheduler-targets";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { EnvironmentConfig } from "../config/environments";
import { resourceName, ssmParamPath, ssmParamPrefix } from "../config/naming";
import { CampaignLambda } from "../constructs/lambda-function";
import { QueueWithDlq } from "../constructs/sqs-queue";

const METRIC_NAMESPACE = "OutboundIQ/Campaign";
const COMPONENT = "workflow-outbound-campaign";
const NUMBER_IMPORT_METRIC_NAMESPACE = "OutboundIQ/NumberImport";

// Handlers live in the sibling workflow component; esbuild bundles src/common in.
// projectRoot is anchored at the workflow component so esbuild + deps resolve.
const WORKFLOW_ROOT = path.join(__dirname, "..", "..", "..", "workflow-outbound-campaign");
const HANDLER_ROOT = path.join(WORKFLOW_ROOT, "src", "handlers");
const WORKFLOW_LOCKFILE = path.join(WORKFLOW_ROOT, "package-lock.json");

// The number-import Lambda lives in its own sibling workflow component.
const NUMBER_IMPORT_COMPONENT = "workflow-outboundiq-number-import";
const NUMBER_IMPORT_ROOT = path.join(__dirname, "..", "..", "..", NUMBER_IMPORT_COMPONENT);
const NUMBER_IMPORT_HANDLER_ROOT = path.join(NUMBER_IMPORT_ROOT, "src", "handlers");
const NUMBER_IMPORT_LOCKFILE = path.join(NUMBER_IMPORT_ROOT, "package-lock.json");

export interface LambdasStackProps extends StackProps {
  config: EnvironmentConfig;
}

export class LambdasStack extends Stack {
  constructor(scope: Construct, id: string, props: LambdasStackProps) {
    super(scope, id, props);
    const { config } = props;
    const prefix = ssmParamPrefix(config);

    // --- OutboundIQ API key secret (seeded CHANGE_ME; populated out-of-band) ---
    const apiKeySecret = new secretsmanager.Secret(this, "OutboundIqApiKey", {
      secretName: resourceName(config, "outboundiq-api-key"),
      description: "OutboundIQ API bearer token. Replace the CHANGE_ME placeholder after deploy.",
      secretStringValue: SecretValue.unsafePlainText("CHANGE_ME"),
    });

    // --- Runtime SSM config (read by Lambdas at runtime; changeable, no redeploy) ---
    new ssm.StringParameter(this, "ApiBaseUrlParam", {
      parameterName: ssmParamPath(config, "outboundiq/api-base-url"),
      stringValue: "https://api.outboundiq.cloud",
      description:
        "OutboundIQ API base URL. Change to repoint Lambdas (e.g. dev endpoint) without redeploy.",
    });

    // --- Post-call SQS queue + DLQ (3 retries, 14-day DLQ retention) ---
    const postCall = new QueueWithDlq(this, "PostCall", {
      config,
      name: "post-call",
      maxReceiveCount: 3,
      dlqRetention: Duration.days(14),
    });

    const ssmReadPolicy = new iam.PolicyStatement({
      actions: ["ssm:GetParameter", "ssm:GetParameters"],
      resources: [
        this.formatArn({
          service: "ssm",
          resource: "parameter",
          resourceName: `${config.envName}/${config.projectName}/outboundiq/*`,
        }),
      ],
    });

    // Connect instance id (published by infra-connect), resolved at deploy time.
    // Both campaign handlers derive it from the ARN on their event at runtime, so
    // this scopes their IAM to this instance's contacts; ani-lookup also takes it
    // as an env var for invokes that arrive with no contact at all.
    const connectInstanceId = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/instance-id"),
    );
    const contactResourcePolicy = (actions: string[]): iam.PolicyStatement =>
      new iam.PolicyStatement({
        actions,
        resources: [
          this.formatArn({
            service: "connect",
            resource: "instance",
            resourceName: `${connectInstanceId}/contact/*`,
          }),
        ],
      });

    // --- ANI lookup Lambda (Connect flow-invoke; 8s hard limit) ---
    const aniLookup = new CampaignLambda(this, "AniLookup", {
      config,
      handlerName: "ani-lookup",
      entry: path.join(HANDLER_ROOT, "ani-lookup", "handler.ts"),
      projectRoot: WORKFLOW_ROOT,
      depsLockFilePath: WORKFLOW_LOCKFILE,
      timeout: Duration.seconds(8),
      environment: {
        SSM_PARAM_PREFIX: prefix,
        OUTBOUNDIQ_API_KEY_SECRET_ID: apiKeySecret.secretArn,
        // Fallback for invokes that carry no contact to read the instance ARN
        // from, i.e. a campaign flow choosing the number before the dial exists.
        CONNECT_INSTANCE_ID: connectInstanceId,
      },
    });
    apiKeySecret.grantRead(aniLookup.function);
    aniLookup.function.addToRolePolicy(ssmReadPolicy);
    // Records the assigned ANI on the contact so post-call can report the number
    // actually presented (the contact's SystemEndpoint is only the queue's
    // configured caller ID, which the whisper flow overrides per contact).
    aniLookup.function.addToRolePolicy(contactResourcePolicy(["connect:UpdateContactAttributes"]));
    // Resolves the assigned ANI to the phone-number ARN a campaign flow's dial
    // request needs. Scoped as number-import's grant is, and for the same
    // reason: the action authorizes against a phone-number resource rather than
    // the instance ARN.
    aniLookup.function.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["connect:ListPhoneNumbersV2"],
        resources: [this.formatArn({ service: "connect", resource: "*" })],
      }),
    );

    // --- Post-call Lambda (EventBridge Connect contact events -> SQS) ---
    const postCallFn = new CampaignLambda(this, "PostCallFn", {
      config,
      handlerName: "post-call",
      entry: path.join(HANDLER_ROOT, "post-call", "handler.ts"),
      projectRoot: WORKFLOW_ROOT,
      depsLockFilePath: WORKFLOW_LOCKFILE,
      timeout: Duration.seconds(30),
      environment: {
        SSM_PARAM_PREFIX: prefix,
        POST_CALL_QUEUE_URL: postCall.queue.queueUrl,
      },
    });
    postCall.queue.grantSendMessages(postCallFn.function);
    // Contact events carry no phone numbers, so the dial's from/to numbers and
    // answering-machine disposition come from the contact itself.
    postCallFn.function.addToRolePolicy(
      contactResourcePolicy(["connect:DescribeContact", "connect:GetContactAttributes"]),
    );
    // The instance alias is the base of the OutboundIQ campaign name, and
    // OutboundIQ matches dials on that name, so post-call must resolve it rather
    // than report an empty one. Read-only and scoped to this instance.
    postCallFn.function.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["connect:DescribeInstance"],
        resources: [
          this.formatArn({
            service: "connect",
            resource: "instance",
            resourceName: connectInstanceId,
          }),
        ],
      }),
    );
    // Queue and agent ids are reported as skill_name/agent_name; resolving them
    // to names is cosmetic, so these lookups degrade to the id if denied.
    postCallFn.function.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["connect:DescribeQueue", "connect:DescribeUser"],
        resources: [
          this.formatArn({
            service: "connect",
            resource: "instance",
            resourceName: `${connectInstanceId}/queue/*`,
          }),
          this.formatArn({
            service: "connect",
            resource: "instance",
            resourceName: `${connectInstanceId}/agent/*`,
          }),
        ],
      }),
    );

    // Amazon Connect publishes contact events to the account default event bus
    // automatically (no integration/enablement step needed); delivery is
    // "best effort" per AWS docs. Scope the rule to this instance's ARN so
    // other Connect instances in the region cannot invoke post-call, and give
    // the target a DLQ + capped retries so a delivered-but-failing event is not
    // silently lost.
    const connectInstanceArn = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/instance-arn"),
    );
    const contactEventDlq = new sqs.Queue(this, "ContactEventDlq", {
      queueName: resourceName(config, "connect-contact-event-dlq"),
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
    });

    new events.Rule(this, "ContactDisconnectedRule", {
      ruleName: resourceName(config, "connect-contact-disconnected"),
      description: "Route Amazon Connect DISCONNECTED contact events to the post-call Lambda.",
      eventPattern: {
        source: ["aws.connect"],
        detailType: ["Amazon Connect Contact Event"],
        detail: { eventType: ["DISCONNECTED"], instanceArn: [connectInstanceArn] },
      },
      targets: [
        new targets.LambdaFunction(postCallFn.function, {
          deadLetterQueue: contactEventDlq,
          retryAttempts: 2,
          maxEventAge: Duration.hours(2),
        }),
      ],
    });

    // --- Reporting Lambda (SQS consumer -> OutboundIQ /dials) ---
    const reporting = new CampaignLambda(this, "Reporting", {
      config,
      handlerName: "reporting",
      entry: path.join(HANDLER_ROOT, "reporting", "handler.ts"),
      projectRoot: WORKFLOW_ROOT,
      depsLockFilePath: WORKFLOW_LOCKFILE,
      timeout: Duration.seconds(30),
      environment: {
        SSM_PARAM_PREFIX: prefix,
        OUTBOUNDIQ_API_KEY_SECRET_ID: apiKeySecret.secretArn,
      },
    });
    apiKeySecret.grantRead(reporting.function);
    reporting.function.addToRolePolicy(ssmReadPolicy);
    reporting.function.addEventSource(
      new SqsEventSource(postCall.queue, { batchSize: 10, reportBatchItemFailures: true }),
    );

    // --- Number-import Lambda (nightly schedule + manual invoke; Connect
    //     ListPhoneNumbersV2 -> OutboundIQ ANIs) ---
    const numberImport = new CampaignLambda(this, "NumberImport", {
      config,
      componentName: NUMBER_IMPORT_COMPONENT,
      handlerName: "number-import",
      entry: path.join(NUMBER_IMPORT_HANDLER_ROOT, "number-import", "handler.ts"),
      projectRoot: NUMBER_IMPORT_ROOT,
      depsLockFilePath: NUMBER_IMPORT_LOCKFILE,
      // Every OutboundIQ call the handler makes is awaited in sequence, and a
      // re-import pays a POST-then-PUT pair for each record that already exists:
      // ~30 dispositions and a campaign per instance before it even reaches the
      // ANIs. Nobody is watching a 2 AM run, so this is set to the Lambda maximum
      // rather than a tight bound — billing follows time actually used, so an
      // unused ceiling is free, while a timeout costs a whole night's import.
      timeout: Duration.seconds(900),
      environment: {
        SSM_PARAM_PREFIX: prefix,
        OUTBOUNDIQ_API_KEY_SECRET_ID: apiKeySecret.secretArn,
        CONNECT_INSTANCE_ID: connectInstanceId,
      },
    });
    apiKeySecret.grantRead(numberImport.function);
    numberImport.function.addToRolePolicy(ssmReadPolicy);
    // connect:ListPhoneNumbersV2 authorizes against a phone-number wildcard
    // resource (not just the instance ARN), so grant it on all Connect resources
    // in this account/region. connect:DescribeInstance is used to resolve the
    // instance alias for OutboundIQ campaign names. Both are read-only.
    numberImport.function.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["connect:ListPhoneNumbersV2", "connect:DescribeInstance"],
        resources: [this.formatArn({ service: "connect", resource: "*" })],
      }),
    );

    // EventBridge Scheduler rather than the events.Rule cron used above: only
    // Scheduler takes a time zone, and a UTC rule would drift an hour off 2 AM
    // Eastern twice a year, walking the import into business hours. Retries are
    // safe because every write is an upsert. No DLQ: the payload is a two-field
    // constant, so a dead-lettered copy tells an operator nothing they cannot
    // read off the schedule itself, and failures already surface through the
    // number-import errors alarm below.
    new scheduler.Schedule(this, "NumberImportNightly", {
      scheduleName: resourceName(config, "number-import-nightly"),
      description: "Nightly re-import of claimed Connect phone numbers into OutboundIQ.",
      schedule: scheduler.ScheduleExpression.cron({
        minute: "0",
        hour: "2",
        timeZone: TimeZone.AMERICA_NEW_YORK,
      }),
      target: new schedulerTargets.LambdaInvoke(numberImport.function, {
        input: scheduler.ScheduleTargetInput.fromObject({ dryRun: false }),
        retryAttempts: 2,
        maxEventAge: Duration.hours(1),
      }),
    });

    // --- SSM outputs for downstream stacks ---
    new ssm.StringParameter(this, "AniLookupArnParam", {
      parameterName: ssmParamPath(config, "lambda/ani-lookup-arn"),
      stringValue: aniLookup.function.functionArn,
    });
    new ssm.StringParameter(this, "PostCallArnParam", {
      parameterName: ssmParamPath(config, "lambda/post-call-arn"),
      stringValue: postCallFn.function.functionArn,
    });
    new ssm.StringParameter(this, "PostCallQueueUrlParam", {
      parameterName: ssmParamPath(config, "sqs/post-call-url"),
      stringValue: postCall.queue.queueUrl,
    });
    new ssm.StringParameter(this, "NumberImportArnParam", {
      parameterName: ssmParamPath(config, "lambda/number-import-arn"),
      stringValue: numberImport.function.functionArn,
    });

    // --- Alarms ---
    const alarmTopic = new sns.Topic(this, "AlarmTopic", {
      topicName: resourceName(config, "lambda-alarms"),
    });
    if (config.alarmSnsEmail) {
      alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.alarmSnsEmail));
    }
    // A malformed endpoint fails AWS::SNS::Subscription, which would let a typo in
    // an optional repository variable break the whole deploy. Warn and report
    // instead; subscribe by hand with `aws sns subscribe` in the meantime.
    if (config.alarmSnsEmailRejected) {
      Annotations.of(this).addWarning(
        `ALARM_SNS_EMAIL is not a single valid email address (${config.alarmSnsEmailRejected}); ` +
          "no alarm subscription was created. Fix the repository variable and redeploy.",
      );
    }
    new CfnOutput(this, "AlarmSubscriptionStatus", {
      description: "Whether an email address is subscribed to the Lambda alarm topic.",
      value: config.alarmSnsEmail
        ? `subscribed: ${config.alarmSnsEmail} (confirm from the AWS email)`
        : config.alarmSnsEmailRejected
          ? `ignored invalid ALARM_SNS_EMAIL: ${config.alarmSnsEmailRejected}`
          : "none configured - set the ALARM_SNS_EMAIL repository variable and redeploy",
    });
    const alarmAction = new cwActions.SnsAction(alarmTopic);

    const lambdas = [
      { name: "ani-lookup", fn: aniLookup },
      { name: "post-call", fn: postCallFn },
      { name: "reporting", fn: reporting },
      { name: "number-import", fn: numberImport },
    ];
    for (const { name, fn } of lambdas) {
      const alarm = fn.function
        .metricErrors({ period: Duration.minutes(5), statistic: "Sum" })
        .createAlarm(this, `${name}-errors`, {
          alarmName: resourceName(config, `workflow-${name}-errors`),
          threshold: 0,
          evaluationPeriods: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
      alarm.addAlarmAction(alarmAction);
      alarm.addOkAction(alarmAction);
    }

    // ANI Lambda duration approaching the 8s Connect limit (80% = 6.4s).
    const durationAlarm = aniLookup.function
      .metricDuration({ period: Duration.minutes(5), statistic: "p99" })
      .createAlarm(this, "ani-lookup-duration", {
        alarmName: resourceName(config, "workflow-ani-lookup-duration"),
        threshold: 6400,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    durationAlarm.addAlarmAction(alarmAction);

    // DLQ depth > 0 means messages are failing all retries.
    const dlqAlarm = postCall.deadLetterQueue
      .metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
        statistic: "Maximum",
      })
      .createAlarm(this, "post-call-dlq-depth", {
        alarmName: resourceName(config, "post-call-dlq-depth"),
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    dlqAlarm.addAlarmAction(alarmAction);

    // Delivered-but-failed contact events (e.g. a contact the post-call Lambda
    // could not describe) end up here. Without an alarm the runbook's replay
    // procedure would never be triggered.
    const contactEventDlqAlarm = contactEventDlq
      .metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
        statistic: "Maximum",
      })
      .createAlarm(this, "contact-event-dlq-depth", {
        alarmName: resourceName(config, "contact-event-dlq-depth"),
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    contactEventDlqAlarm.addAlarmAction(alarmAction);

    // Custom EMF metric alarms. Each handler emits these via the shared metrics
    // helper; wire one alarm per handler/metric that the handler actually emits.
    const emfAlarm = (
      namespace: string,
      component: string,
      handler: string,
      metricName: string,
    ): void => {
      const alarm = new cloudwatch.Metric({
        namespace,
        metricName,
        dimensionsMap: { Environment: config.envName, Component: component, Handler: handler },
        period: Duration.minutes(5),
        statistic: "Sum",
      }).createAlarm(this, `${handler}-${metricName}`, {
        alarmName: resourceName(config, `workflow-${handler}-${metricName.toLowerCase()}`),
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(alarmAction);
    };

    // ani-lookup (real-time /assignment): API timeout + auth failures, plus a
    // failed attribute write — that one is best-effort per call, but a sustained
    // failure (IAM, throttling) makes post-call report the queue's default
    // caller ID for every dial instead of the ANI OutboundIQ assigned.
    for (const metricName of ["ApiTimeout", "AuthFailure", "AttributeWriteFailed"]) {
      emfAlarm(METRIC_NAMESPACE, COMPONENT, "ani-lookup", metricName);
    }
    // post-call: dials dropped for missing attribution, and contacts that could
    // not be enriched. Both mean dispositions are not reaching OutboundIQ.
    for (const metricName of ["DispositionSkippedIncomplete", "ContactLookupFailed"]) {
      emfAlarm(METRIC_NAMESPACE, COMPONENT, "post-call", metricName);
    }
    // reporting (post-call pipeline): auth failures + dropped poison messages.
    for (const metricName of ["AuthFailure", "MalformedResponse"]) {
      emfAlarm(METRIC_NAMESPACE, COMPONENT, "reporting", metricName);
    }
    // number-import (nightly batch; OutboundIQ/NumberImport namespace): auth
    // failures. Expect this to fire every night in an environment where the API
    // key secret is still the CHANGE_ME placeholder — the schedule runs whether
    // or not anyone has populated it, so a nightly AuthFailure here means "no key
    // yet", not a regression.
    emfAlarm(
      NUMBER_IMPORT_METRIC_NAMESPACE,
      NUMBER_IMPORT_COMPONENT,
      "number-import",
      "AuthFailure",
    );
  }
}
