import * as path from "path";
import { Construct } from "constructs";
import {
  CfnCondition,
  CfnOutput,
  CfnResource,
  CustomResource,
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
  AwsSdkCall,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import { EnvironmentConfig } from "../config/environments";
import { resourceName, ssmParamPath } from "../config/naming";
import { buildWhisperFlowContent } from "../flows/whisper-flow";
import { buildCampaignContactFlowContent } from "../flows/campaign-flow";
import { buildCampaignDialFlowContent } from "../flows/campaign-dial-flow";

export interface CampaignStackProps extends StackProps {
  config: EnvironmentConfig;
}

/** Extracts the trailing id segment from a Connect ARN, e.g. `.../contact-flow/<id>`. */
function idFromArn(arn: string, separator: string): string {
  return Fn.select(1, Fn.split(separator, arn));
}

/** Response path of the single number `LookupSourcePhoneNumber` filters down to. */
const SOURCE_PHONE_NUMBER_ARN_PATH = "ListPhoneNumbersSummaryList.0.PhoneNumberArn";

/**
 * Applies a CloudFormation condition to an `AwsCustomResource`. The condition has
 * to land on the `CfnResource` two levels down, since the L2 wraps a
 * `CustomResource` which in turn wraps the CloudFormation resource.
 */
function applyCondition(resource: AwsCustomResource, condition: CfnCondition): void {
  const inner = resource.node.findChild("Resource") as CustomResource;
  (inner.node.defaultChild as CfnResource).cfnOptions.condition = condition;
}

/**
 * Outbound campaign resources: the contact-list bucket + sample list, the
 * whisper, campaign contact and campaign dial flows, the agentless
 * connectcampaignsv2 campaign, and the Connect -> ANI Lambda invoke permission.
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

    // --- Queue outbound caller config (whisper flow + caller ID number) ---
    // Both live here rather than in infra-connect-admin: the whisper flow does
    // not exist when the queue is first created, and declaring
    // outboundCallerConfig on the CfnQueue would make CloudFormation a competing
    // owner of a field this stack also writes out of band.
    //
    // updateQueueOutboundCallerConfig takes OutboundCallerConfig as a whole and
    // AWS does not document whether omitted members are merged or replaced, so
    // every call sends every field it manages and exactly one of the two runs per
    // deploy (they are gated on opposite conditions). OutboundCallerIdName is
    // deliberately left unmanaged, so the number is what the customer sees.
    const outboundCallerConfigCall = (callerIdNumber?: string): AwsSdkCall => ({
      service: "Connect",
      action: "updateQueueOutboundCallerConfig",
      parameters: {
        InstanceId: instanceId,
        QueueId: idFromArn(queueArn, "/queue/"),
        OutboundCallerConfig: {
          OutboundFlowId: idFromArn(whisperFlow.attrContactFlowArn, "/contact-flow/"),
          ...(callerIdNumber ? { OutboundCallerIdNumberId: callerIdNumber } : {}),
        },
      },
      physicalResourceId: PhysicalResourceId.of(whisperFlow.attrContactFlowArn),
    });

    // Pre-number case: link the flow alone, so an agent-initiated call still runs
    // the ANI lookup before a number has been claimed.
    const flowOnlyCall = outboundCallerConfigCall();
    const linkFlowOnly = new AwsCustomResource(this, "LinkWhisperFlowToQueue", {
      resourceType: "Custom::ConnectLinkWhisperFlow",
      onCreate: flowOnlyCall,
      onUpdate: flowOnlyCall,
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    linkFlowOnly.node.addDependency(whisperFlow);
    applyCondition(linkFlowOnly, sourcePhoneNumberUnset);

    // OutboundCallerIdNumberId needs a phone-number id or ARN, but the SSM
    // parameter holds E.164 and reaches the template as an
    // AWS::SSM::Parameter::Value<String> parameter that CloudFormation resolves at
    // deploy time, so it cannot be converted in code. ListPhoneNumbersV2 returns
    // PhoneNumberArn, which is the format the queue API documents.
    //
    // Two limits worth knowing: PhoneNumberPrefix is validated against
    // \+?[0-9]{1,11}, which a +1 number fits exactly but a longer subscriber
    // number (e.g. +44) does not; and the API only returns numbers claimed in the
    // calling region.
    const lookupCall: AwsSdkCall = {
      service: "Connect",
      action: "listPhoneNumbersV2",
      parameters: {
        InstanceId: instanceId,
        PhoneNumberPrefix: sourcePhoneNumber,
        MaxResults: 1,
      },
      outputPaths: [SOURCE_PHONE_NUMBER_ARN_PATH],
      // Keyed on the number so changing the parameter re-resolves the ARN.
      physicalResourceId: PhysicalResourceId.of(sourcePhoneNumber),
    };
    const sourceNumberLookup = new AwsCustomResource(this, "LookupSourcePhoneNumber", {
      resourceType: "Custom::ConnectLookupPhoneNumber",
      onCreate: lookupCall,
      onUpdate: lookupCall,
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    applyCondition(sourceNumberLookup, sourcePhoneNumberSet);

    // getResponseField fails the deploy when the list came back empty, i.e. the
    // parameter names a number that is not claimed on this instance in this
    // region. That is the same value the campaign resource below would reject, so
    // it adds no new failure mode -- but it surfaces first, and as a custom
    // resource error. See docs/deployment-runbook.md.
    const flowAndNumberCall = outboundCallerConfigCall(
      sourceNumberLookup.getResponseField(SOURCE_PHONE_NUMBER_ARN_PATH),
    );
    const linkFlowAndNumber = new AwsCustomResource(this, "LinkQueueOutboundCaller", {
      resourceType: "Custom::ConnectLinkQueueOutboundCaller",
      onCreate: flowAndNumberCall,
      onUpdate: flowAndNumberCall,
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    linkFlowAndNumber.node.addDependency(whisperFlow);
    applyCondition(linkFlowAndNumber, sourcePhoneNumberSet);

    // --- Campaign contact flow (runs once the customer answers) ---
    // CONTACT_FLOW, not CAMPAIGN: connectContactFlowId below is the post-answer
    // customer experience and only accepts Connect's inbound type. CAMPAIGN
    // flows drive dialing itself and belong in connectCampaignFlowArn, which is
    // left unset -- contacts are pushed in with PutOutboundRequestBatch rather
    // than drawn from a Customer Profiles segment.
    const campaignContactFlow = new connect.CfnContactFlow(this, "CampaignContactFlow", {
      instanceArn,
      name: resourceName(config, "campaign-contact-flow"),
      type: "CONTACT_FLOW",
      description: "Runs when an outbound campaign dial is answered.",
      content: buildCampaignContactFlowContent(),
    });

    // --- Campaign dial flow (chooses the source number, then dials) ---
    // CAMPAIGN, the type connectCampaignFlowArn takes. Unlike the two flows
    // above, no resource here consumes it: campaigns are created by hand in the
    // Connect console and attached with
    // `aws connectcampaignsv2 update-campaign-flow-association`, so what this
    // stack owns is the flow and its published version.
    const campaignDialFlow = new connect.CfnContactFlow(this, "CampaignDialFlow", {
      instanceArn,
      name: resourceName(config, "campaign-dial-flow"),
      type: "CAMPAIGN",
      description: "Sets the campaign dial's source number to the ANI OutboundIQ assigns.",
      content: buildCampaignDialFlowContent({ aniLookupArn }),
    });

    // connectCampaignFlowArn only accepts a versioned ARN. This resource takes
    // no content of its own -- it snapshots whatever the flow holds when it is
    // created -- so editing the flow above does NOT publish a new version.
    // Both of its properties replace the resource on update, so changing this
    // description is what publishes one, and a campaign stays pinned to the
    // version it was associated with until it is re-associated.
    // ContactFlowId is validated as a full contact-flow ARN, not a bare id.
    const campaignDialFlowVersion = new connect.CfnContactFlowVersion(
      this,
      "CampaignDialFlowVersion",
      {
        contactFlowId: campaignDialFlow.attrContactFlowArn,
        description: "v1 - initial published version",
      },
    );

    // The value an operator pastes into update-campaign-flow-association.
    new ssm.StringParameter(this, "CampaignDialFlowVersionArnParam", {
      parameterName: ssmParamPath(config, "campaign/dial-flow-version-arn"),
      stringValue: campaignDialFlowVersion.attrContactFlowVersionArn,
      description:
        "Versioned ARN of the campaign dial flow, for connectCampaignFlowArn on a manually created campaign.",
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
            connectContactFlowId: idFromArn(
              campaignContactFlow.attrContactFlowArn,
              "/contact-flow/",
            ),
            connectSourcePhoneNumber: sourcePhoneNumber,
            answerMachineDetectionConfig: {
              enableAnswerMachineDetection: false,
            },
          },
        },
      },
    });
    campaign.cfnOptions.condition = sourcePhoneNumberSet;
    campaign.node.addDependency(campaignContactFlow);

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
