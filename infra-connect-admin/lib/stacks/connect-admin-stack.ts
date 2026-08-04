import { Construct } from "constructs";
import { Annotations, Stack, StackProps } from "aws-cdk-lib";
import * as connect from "aws-cdk-lib/aws-connect";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { EnvironmentConfig } from "../config/environments";
import { resourceName, ssmParamPath } from "../config/naming";

export interface ConnectAdminStackProps extends StackProps {
  config: EnvironmentConfig;
}

const WEEKDAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"];

/**
 * Amazon Connect administration objects: hours of operation, a single queue,
 * routing profile, security profile, and an optional sample agent. These exist
 * per the project brief; the outbound campaign itself is agentless, so the
 * queue/agent are not used for live routing.
 *
 * The queue's outbound whisper flow is linked by infra-campaign (after the
 * whisper flow is created) via UpdateQueueOutboundCallerConfig. This avoids a
 * cross-stack timing issue where the flow doesn't exist yet when this stack
 * first deploys.
 */
export class ConnectAdminStack extends Stack {
  constructor(scope: Construct, id: string, props: ConnectAdminStackProps) {
    super(scope, id, props);
    const { config } = props;

    const instanceArn = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/instance-arn"),
    );

    const hours = new connect.CfnHoursOfOperation(this, "Hours", {
      instanceArn,
      name: resourceName(config, "hours"),
      description: "Business hours (Mon-Fri 09:00-17:00 ET).",
      timeZone: "America/New_York",
      config: WEEKDAYS.map((day) => ({
        day,
        startTime: { hours: 9, minutes: 0 },
        endTime: { hours: 17, minutes: 0 },
      })),
    });

    const queue = new connect.CfnQueue(this, "Queue", {
      instanceArn,
      name: resourceName(config, "queue"),
      description: "Outbound campaign queue.",
      hoursOfOperationArn: hours.attrHoursOfOperationArn,
    });

    const routingProfile = new connect.CfnRoutingProfile(this, "RoutingProfile", {
      instanceArn,
      name: resourceName(config, "routing"),
      description: "Default routing profile for the outbound campaign.",
      defaultOutboundQueueArn: queue.attrQueueArn,
      mediaConcurrencies: [{ channel: "VOICE", concurrency: 1 }],
    });

    const securityProfile = new connect.CfnSecurityProfile(this, "SecurityProfile", {
      instanceArn,
      securityProfileName: resourceName(config, "security"),
      description: "Sample agent security profile.",
      permissions: ["BasicAgentAccess", "OutboundCallAccess"],
    });

    // Sample agent. CONNECT_MANAGED users require a password, so we take it from
    // context/env and skip user creation when not supplied (no hardcoded creds).
    const agentPassword =
      (this.node.tryGetContext("agentPassword") as string | undefined) ??
      process.env.SAMPLE_AGENT_PASSWORD;
    if (agentPassword) {
      new connect.CfnUser(this, "SampleAgent", {
        instanceArn,
        username: "sample.agent",
        password: agentPassword,
        identityInfo: { firstName: "Sample", lastName: "Agent" },
        phoneConfig: { phoneType: "SOFT_PHONE", autoAccept: false, afterContactWorkTimeLimit: 0 },
        routingProfileArn: routingProfile.attrRoutingProfileArn,
        securityProfileArns: [securityProfile.attrSecurityProfileArn],
      });
    } else {
      Annotations.of(this).addInfo(
        "Sample agent not created: set -c agentPassword=<pwd> or SAMPLE_AGENT_PASSWORD to create it.",
      );
    }

    new ssm.StringParameter(this, "QueueArnParam", {
      parameterName: ssmParamPath(config, "connect/queue-arn"),
      stringValue: queue.attrQueueArn,
    });
  }
}
