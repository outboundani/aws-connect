import * as path from "path";
import { Construct } from "constructs";
import {
  CfnCondition,
  CfnOutput,
  CfnResource,
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import * as connect from "aws-cdk-lib/aws-connect";
import * as campaigns from "aws-cdk-lib/aws-connectcampaignsv2";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as ssm from "aws-cdk-lib/aws-ssm";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import { EnvironmentConfig } from "../config/environments";
import { resourceName, ssmParamPath } from "../config/naming";
import { buildWhisperFlowContent } from "../flows/whisper-flow";
import { buildCampaignFlowContent } from "../flows/campaign-flow";

export interface CampaignStackProps extends StackProps {
  config: EnvironmentConfig;
}

/** Extracts the trailing id segment from a Connect ARN, e.g. `.../contact-flow/<id>`. */
function idFromArn(arn: string, separator: string): string {
  return Fn.select(1, Fn.split(separator, arn));
}

/**
 * Outbound campaign resources: the contact-list bucket + sample list, the
 * whisper and campaign contact flows, the agentless connectcampaignsv2 campaign,
 * and the Connect -> ANI Lambda invoke permission.
 */
export class CampaignStack extends Stack {
  constructor(scope: Construct, id: string, props: CampaignStackProps) {
    super(scope, id, props);
    const { config } = props;

    // --- Cross-stack values from SSM ---
    const instanceArn = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/instance-arn"),
    );
    const instanceId = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/instance-id"),
    );
    const queueArn = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/queue-arn"),
    );
    const aniLookupArn = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "lambda/ani-lookup-arn"),
    );
    const sourcePhoneNumberParam = ssmParamPath(config, "connect/source-phone-number");
    const sourcePhoneNumber = ssm.StringParameter.valueForStringParameter(
      this,
      sourcePhoneNumberParam,
    );
    // The outbound phone number is a manual console step and may still be the
    // "TBD" placeholder. Rather than publishing that into the campaign resource,
    // the condition below drops it when unset so Connect falls back to the
    // queue's outbound caller ID. After claiming a number, set
    // connect/source-phone-number and re-run Deploy (dev). See docs/operators-manual.md.
    const sourcePhoneNumberUnset = new CfnCondition(this, "SourcePhoneNumberUnset", {
      expression: Fn.conditionEquals(sourcePhoneNumber, "TBD"),
    });
    // Gate: campaign resource is only created once a real number is supplied.
    // While the number is TBD the deploy stays green — the flows, bucket, and
    // Lambda wiring all deploy normally so the environment is ready to go the
    // moment the number is claimed and the SSM parameter is updated.
    const sourcePhoneNumberSet = new CfnCondition(this, "SourcePhoneNumberSet", {
      expression: Fn.conditionNot(Fn.conditionEquals(sourcePhoneNumber, "TBD")),
    });

    // --- Contact list bucket + sample list (illustrative; loaded manually) ---
    const contactBucket = new s3.Bucket(this, "ContactListBucket", {
      bucketName: resourceName(config, "contact-list"),
      encryption: s3.BucketEncryption.KMS_MANAGED,
      enforceSSL: true,
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: config.envName === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: config.envName !== "prod",
    });

    new s3deploy.BucketDeployment(this, "SampleContacts", {
      sources: [s3deploy.Source.asset(path.join(__dirname, "..", "..", "assets", "contacts"))],
      destinationBucket: contactBucket,
      destinationKeyPrefix: "contacts/",
    });

    // --- Whisper flow (ANI lookup + set caller id) ---
    const whisperFlow = new connect.CfnContactFlow(this, "WhisperFlow", {
      instanceArn,
      name: resourceName(config, "whisper-flow"),
      type: "OUTBOUND_WHISPER",
      description: "Sets the outbound caller ID to the ANI OutboundIQ assigns.",
      // There is no explicit fallback action: when the lookup returns an empty
      // outbound_ani, Connect places the call with the queue's configured
      // outbound caller ID, so a bad value can never reach the customer.
      content: buildWhisperFlowContent({ aniLookupArn }),
    });

    // Publish the whisper flow ARN to SSM for visibility/debugging.
    new ssm.StringParameter(this, "WhisperFlowArnParam", {
      parameterName: ssmParamPath(config, "campaign/whisper-flow-arn"),
      stringValue: whisperFlow.attrContactFlowArn,
    });

    // Link the whisper flow to the queue as its outbound caller flow. This is
    // done via a custom resource SDK call (rather than in infra-connect-admin)
    // because the flow doesn't exist yet when the queue is first created.
    // The call is idempotent and re-runs on every update, so re-deploying
    // infra-campaign keeps the link consistent.
    new AwsCustomResource(this, "LinkWhisperFlowToQueue", {
      resourceType: "Custom::ConnectLinkWhisperFlow",
      onCreate: {
        service: "Connect",
        action: "updateQueueOutboundCallerConfig",
        parameters: {
          InstanceId: instanceId,
          QueueId: idFromArn(queueArn, "/queue/"),
          OutboundCallerConfig: {
            OutboundFlowId: idFromArn(whisperFlow.attrContactFlowArn, "/contact-flow/"),
          },
        },
        physicalResourceId: PhysicalResourceId.of(whisperFlow.attrContactFlowArn),
      },
      onUpdate: {
        service: "Connect",
        action: "updateQueueOutboundCallerConfig",
        parameters: {
          InstanceId: instanceId,
          QueueId: idFromArn(queueArn, "/queue/"),
          OutboundCallerConfig: {
            OutboundFlowId: idFromArn(whisperFlow.attrContactFlowArn, "/contact-flow/"),
          },
        },
        physicalResourceId: PhysicalResourceId.of(whisperFlow.attrContactFlowArn),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    }).node.addDependency(whisperFlow);

    // --- Campaign flow (runs once the customer answers) ---
    const campaignFlow = new connect.CfnContactFlow(this, "CampaignFlow", {
      instanceArn,
      name: resourceName(config, "campaign-flow"),
      type: "CAMPAIGN",
      description: "Outbound campaign flow.",
      content: buildCampaignFlowContent({ whisperFlowArn: whisperFlow.attrContactFlowArn }),
    });

    // --- Allow Amazon Connect to invoke the ANI Lambda from the flow ---
    new lambda.CfnPermission(this, "ConnectInvokeAniLambda", {
      action: "lambda:InvokeFunction",
      functionName: aniLookupArn,
      principal: "connect.amazonaws.com",
      sourceAccount: this.account,
      sourceArn: instanceArn,
    });

    // Associate the ANI Lambda with the Connect instance. The CfnPermission
    // above only authorizes invocation; without this association the contact
    // flow's InvokeLambdaFunction action fails at runtime with the function not
    // being available to the instance.
    new connect.CfnIntegrationAssociation(this, "AniLambdaAssociation", {
      instanceId: instanceArn,
      integrationType: "LAMBDA_FUNCTION",
      integrationArn: aniLookupArn,
    });

    // --- Agentless outbound campaign (connectcampaignsv2) ---
    // Gated on SourcePhoneNumberSet: skipped while the number is TBD so the
    // deploy stays green. Once a number is claimed, update the SSM parameter
    // and re-run Deploy (dev) — no code change needed.
    const campaign = new campaigns.CfnCampaign(this, "Campaign", {
      name: resourceName(config, "campaign"),
      connectInstanceId: instanceId,
      // Required, not decoration: the outbound-campaigns permissions AWS adds to
      // the instance's AWSServiceRoleForAmazonConnect service-linked role are
      // scoped by an `owner` tag holding the instance ARN, and the Connect admin
      // website calls the campaign APIs through that role. Without the tag every
      // per-campaign call from the UI fails, starting with a 403 on
      // connect-campaigns:GetCampaignState when the campaign is opened.
      tags: [{ key: "owner", value: instanceArn }],
      channelSubtypeConfig: {
        telephony: {
          capacity: 1,
          connectQueueId: idFromArn(queueArn, "/queue/"),
          outboundMode: { agentlessConfig: {} },
          defaultOutboundConfig: {
            connectContactFlowId: idFromArn(campaignFlow.attrContactFlowArn, "/contact-flow/"),
            connectSourcePhoneNumber: sourcePhoneNumber,
            answerMachineDetectionConfig: {
              enableAnswerMachineDetection: false,
            },
          },
        },
      },
    });
    campaign.cfnOptions.condition = sourcePhoneNumberSet;
    campaign.node.addDependency(campaignFlow);

    const campaignArnParam = new ssm.StringParameter(this, "CampaignArnParam", {
      parameterName: ssmParamPath(config, "campaign/campaign-arn"),
      stringValue: campaign.attrArn,
    });
    campaignArnParam.node.addDependency(campaign);
    (campaignArnParam.node.defaultChild as CfnResource).cfnOptions.condition = sourcePhoneNumberSet;

    new CfnOutput(this, "SourcePhoneNumberStatus", {
      description: "Whether the campaign was created (requires a claimed phone number in SSM).",
      value: Fn.conditionIf(
        sourcePhoneNumberUnset.logicalId,
        `pending - set ${sourcePhoneNumberParam} and re-run Deploy (dev) to create the campaign`,
        sourcePhoneNumber,
      ).toString(),
    });
  }
}
