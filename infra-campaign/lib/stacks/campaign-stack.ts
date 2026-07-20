import * as path from "path";
import { Construct } from "constructs";
import { Fn, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import * as connect from "aws-cdk-lib/aws-connect";
import * as campaigns from "aws-cdk-lib/aws-connectcampaignsv2";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as ssm from "aws-cdk-lib/aws-ssm";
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
    const sourcePhoneNumber = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/source-phone-number"),
    );
    const defaultAni = ssm.StringParameter.valueForStringParameter(
      this,
      ssmParamPath(config, "connect/default-ani"),
    );

    // NOTE: connect/source-phone-number and connect/default-ani may still be the
    // "TBD" placeholder at deploy time; that is intentionally allowed so the
    // stack can be stood up before the outbound number is claimed. The campaign
    // will not place valid calls until operators set both to real E.164 values
    // (see docs/operators-manual.md). No SSM redeploy of this stack is needed --
    // the values are read at deploy time, so update the parameters and redeploy
    // infra-campaign once they are known.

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

    // --- Whisper flow (ANI lookup + set caller id + greet + disconnect) ---
    const whisperFlow = new connect.CfnContactFlow(this, "WhisperFlow", {
      instanceArn,
      name: resourceName(config, "whisper-flow"),
      type: "OUTBOUND_WHISPER",
      description: "Sets outbound ANI from OutboundIQ, greets, and disconnects.",
      content: buildWhisperFlowContent({ aniLookupArn, defaultAni }),
    });

    // --- Campaign flow (hands off to the whisper flow) ---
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
    const campaign = new campaigns.CfnCampaign(this, "Campaign", {
      name: resourceName(config, "campaign"),
      connectInstanceId: instanceId,
      channelSubtypeConfig: {
        telephony: {
          capacity: 1,
          connectQueueId: idFromArn(queueArn, "/queue/"),
          outboundMode: { agentlessConfig: {} },
          defaultOutboundConfig: {
            connectContactFlowId: idFromArn(campaignFlow.attrContactFlowArn, "/contact-flow/"),
            connectSourcePhoneNumber: sourcePhoneNumber,
          },
        },
      },
    });
    // Contacts are loaded manually for the POC (no Customer Profiles segment).
    campaign.node.addDependency(campaignFlow);

    new ssm.StringParameter(this, "CampaignArnParam", {
      parameterName: ssmParamPath(config, "campaign/campaign-arn"),
      stringValue: campaign.attrArn,
    });
  }
}
