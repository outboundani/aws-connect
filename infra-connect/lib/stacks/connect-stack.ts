import { Construct } from "constructs";
import { Stack, StackProps } from "aws-cdk-lib";
import * as connect from "aws-cdk-lib/aws-connect";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { EnvironmentConfig } from "../config/environments";
import { resourceName, ssmParamPath } from "../config/naming";

export interface ConnectStackProps extends StackProps {
  config: EnvironmentConfig;
}

/**
 * Provisions the Amazon Connect instance with inbound + outbound calling and
 * contact-flow logging enabled (logs flow to CloudWatch automatically). Exposes
 * the instance identifiers plus manual-config placeholders via SSM.
 */
export class ConnectStack extends Stack {
  public readonly instance: connect.CfnInstance;

  constructor(scope: Construct, id: string, props: ConnectStackProps) {
    super(scope, id, props);
    const { config } = props;

    // instanceAlias must be globally unique and DNS-compatible (lowercase,
    // alphanumeric + hyphens, <= 62 chars).
    this.instance = new connect.CfnInstance(this, "Instance", {
      identityManagementType: "CONNECT_MANAGED",
      instanceAlias: resourceName(config, "instance"),
      attributes: {
        inboundCalls: true,
        outboundCalls: true,
        contactflowLogs: true,
      },
    });

    // --- Identifiers for downstream stacks ---
    new ssm.StringParameter(this, "InstanceArnParam", {
      parameterName: ssmParamPath(config, "connect/instance-arn"),
      stringValue: this.instance.attrArn,
    });
    new ssm.StringParameter(this, "InstanceIdParam", {
      parameterName: ssmParamPath(config, "connect/instance-id"),
      stringValue: this.instance.attrId,
    });

    // --- Manual-config placeholders (set out-of-band; see README) ---
    // Re-deploying this stack resets these to "TBD", so set them after the final
    // infra-connect deploy and before deploying infra-campaign.
    new ssm.StringParameter(this, "SourcePhoneNumberParam", {
      parameterName: ssmParamPath(config, "connect/source-phone-number"),
      stringValue: "TBD",
      description:
        "Claimed outbound source phone number (E.164). Set manually after claiming a number.",
    });
    new ssm.StringParameter(this, "DefaultAniParam", {
      parameterName: ssmParamPath(config, "connect/default-ani"),
      stringValue: "TBD",
      description:
        "Fallback outbound ANI (E.164) used when the OutboundIQ lookup fails. Set manually.",
    });
  }
}
