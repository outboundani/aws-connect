import { Construct } from "constructs";
import { CfnOutput, Stack, StackProps } from "aws-cdk-lib";
import * as connect from "aws-cdk-lib/aws-connect";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as cr from "aws-cdk-lib/custom-resources";
import { EnvironmentConfig } from "../config/environments";
import { resourceName, ssmParamPath } from "../config/naming";

export interface ConnectStackProps extends StackProps {
  config: EnvironmentConfig;
}

/**
 * Provisions the Amazon Connect instance with inbound + outbound calling and
 * contact-flow logging enabled (logs flow to CloudWatch automatically), onboards
 * it to outbound campaigns, and exposes the instance identifiers plus
 * manual-config placeholders via SSM.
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

    // --- Onboard the instance to outbound campaigns ---
    // Equivalent to the console's "enable outbound campaigns" toggle. This is not
    // optional configuration: without it infra-campaign cannot create either
    // contact flow or the campaign itself, so it cannot be left to an operator.
    // The call is idempotent -- on an already-onboarded instance it returns the
    // existing SUCCEEDED status. `enabled: false` uses the service-owned
    // encryption key (sensitive data is still encrypted) and avoids KMS setup.
    //
    // Onboarding is asynchronous (IN_PROGRESS -> SUCCEEDED) and AwsCustomResource
    // cannot poll for completion. That is fine here because infra-connect-admin
    // and infra-lambdas deploy in between this stack and infra-campaign, which
    // supplies the wait. If that buffer ever proves insufficient, replace this
    // with a custom_resources.Provider whose isCompleteHandler polls
    // GetInstanceOnboardingJobStatus.
    const onboarding = new cr.AwsCustomResource(this, "CampaignsOnboarding", {
      // connectcampaignsv2 is recent and niche, so it is not safe to assume the
      // Lambda runtime's bundled AWS SDK includes its client. Installing the
      // latest SDK at runtime costs startup time but guarantees the call resolves.
      installLatestAwsSdk: true,
      onUpdate: {
        service: "connectcampaignsv2",
        action: "StartInstanceOnboardingJob",
        parameters: {
          connectInstanceId: this.instance.attrId,
          encryptionConfig: { enabled: false },
        },
        physicalResourceId: cr.PhysicalResourceId.of(
          `campaigns-onboarding-${this.instance.attrId}`,
        ),
        // The API returns HTTP 200 with the outcome in the body, so a failed
        // onboarding does not fail this resource. Capture the status to report it
        // (below) instead of leaving the failure to surface as an unrelated-looking
        // infra-campaign error. `failureCode` is deliberately not requested: it is
        // absent from the response unless the job failed, and getResponseField on a
        // missing attribute would fail the stack on the happy path.
        outputPaths: ["connectInstanceOnboardingJobStatus.status"],
      },
      // Permissions per the outbound-campaigns onboarding policy documented in
      // the Amazon Connect admin guide. The job creates the
      // AWSServiceRoleForConnectCampaigns service-linked role and EventBridge
      // managed rules on our behalf, hence the iam:* and events:* actions.
      //
      // Keep this list matching that policy. A missing action surfaces as an
      // asynchronous IAM_ACCESS_DENIED / EVENT_BRIDGE_ACCESS_DENIED failure code
      // rather than an SDK error, and a failed job's status is then replayed for
      // 14 days (see the deployment runbook). The KMS actions in the documented
      // policy are omitted deliberately: they apply only to a customer-managed
      // key, and `encryptionConfig.enabled` is false above.
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: [
            "connect-campaigns:StartInstanceOnboardingJob",
            "connect-campaigns:GetInstanceOnboardingJobStatus",
            "connect-campaigns:DeleteInstanceOnboardingJob",
            "connect-campaigns:GetConnectInstanceConfig",
            "connect:DescribeInstance",
            "connect:DescribeInstanceAttribute",
            // Onboarding sets an instance attribute, so without this the job
            // fails with IAM_ACCESS_DENIED.
            "connect:UpdateInstanceAttribute",
            "connect:ListInstances",
            "ds:DescribeDirectories",
            "events:PutRule",
            "events:PutTargets",
            "iam:AttachRolePolicy",
            "iam:PutRolePolicy",
          ],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          actions: ["iam:CreateServiceLinkedRole"],
          resources: ["*"],
          conditions: {
            StringEquals: { "iam:AWSServiceName": "connect-campaigns.amazonaws.com" },
          },
        }),
      ]),
    });

    // Onboarding is asynchronous, so this is the status as of the deploy that ran
    // it: usually IN_PROGRESS on a first deploy and SUCCEEDED thereafter. FAILED
    // here is the signal to act -- read the failureCode with
    // `aws connectcampaignsv2 get-instance-onboarding-job-status` and follow the
    // recovery steps in docs/deployment-runbook.md, because the failed status is
    // replayed for 14 days until the job is deleted.
    new CfnOutput(this, "CampaignsOnboardingStatus", {
      description:
        "Outbound-campaigns onboarding status as of the last deploy (IN_PROGRESS, SUCCEEDED, or FAILED).",
      value: onboarding.getResponseField("connectInstanceOnboardingJobStatus.status"),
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
    // Claiming the outbound number stays a manual console step. infra-campaign
    // deploys green while these are "TBD" (it omits the campaign's source number
    // and the whisper flow's caller-ID override), so the pipeline keeps running
    // until an operator is ready. Re-deploying this stack resets them to "TBD".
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
