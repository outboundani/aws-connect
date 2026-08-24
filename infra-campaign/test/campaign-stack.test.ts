import { App, Tags } from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import { CampaignStack } from "../lib/stacks/campaign-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

function synth(): Template {
  const app = new App();
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = getEnvironmentConfig("dev");
  const stack = new CampaignStack(app, "test-campaign", { config, env: config.awsEnv });
  return Template.fromStack(stack);
}

let template: Template;
beforeAll(() => {
  template = synth();
});

describe("CampaignStack", () => {
  it("creates an encrypted, versioned contact-list bucket", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: "dev-connect-poc-contact-list",
      VersioningConfiguration: { Status: "Enabled" },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: "aws:kms" } },
        ],
      },
    });
  });

  it("creates the whisper and campaign contact flows", () => {
    template.resourceCountIs("AWS::Connect::ContactFlow", 2);
    template.hasResourceProperties("AWS::Connect::ContactFlow", { Type: "OUTBOUND_WHISPER" });
    template.hasResourceProperties("AWS::Connect::ContactFlow", {
      Type: "CONTACT_FLOW",
      Name: "dev-connect-poc-campaign-contact-flow",
    });
  });

  it("gives the campaign a CONTACT_FLOW, the only type the field accepts", () => {
    // connectContactFlowId is the post-answer customer experience and takes
    // Connect's inbound type. A CAMPAIGN flow drives dialing and belongs in
    // connectCampaignFlowArn; an OUTBOUND_WHISPER flow cannot run here at all.
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const contactFlows = Object.entries(flows).filter(
      ([, r]) => r.Properties.Type === "CONTACT_FLOW",
    );
    expect(contactFlows).toHaveLength(1);
    const [logicalId] = contactFlows[0];

    const campaigns = template.findResources("AWS::ConnectCampaignsV2::Campaign");
    const campaign = Object.values(campaigns)[0];
    const contactFlowId =
      campaign.Properties.ChannelSubtypeConfig.Telephony.DefaultOutboundConfig.ConnectContactFlowId;
    expect(JSON.stringify(contactFlowId)).toContain(logicalId);
  });

  it("campaign contact flow is an inert flow terminating in a disconnect", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const contactFlow = Object.values(flows).find((r) => r.Properties.Type === "CONTACT_FLOW");
    const content = JSON.stringify(contactFlow?.Properties.Content);
    expect(content).toContain("DisconnectParticipant");
    // Nothing here can influence the number the prospect saw: the campaign
    // placed the call before this flow ran.
    expect(content).not.toContain("CompleteOutboundCall");
    expect(content).not.toContain("InvokeLambdaFunction");
  });

  it("whisper flow invokes the ANI Lambda with correct parameters", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find((r) => r.Properties.Type === "OUTBOUND_WHISPER");
    const content = JSON.stringify(whisper?.Properties.Content);
    expect(content).toContain("InvokeLambdaFunction");
    expect(content).toContain("SYNCHRONOUS");
    expect(content).toContain("STRING_MAP");
    expect(content).toContain("EndFlowExecution");
  });

  it("whisper flow sets caller ID via CompleteOutboundCall with JSONPath ANI", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find((r) => r.Properties.Type === "OUTBOUND_WHISPER");
    const content = JSON.stringify(whisper?.Properties.Content);
    expect(content).toContain("CompleteOutboundCall");
    expect(content).toContain("$.External.outbound_ani");
  });

  it("whisper flow does not contain invalid action types", () => {
    const flows = template.findResources("AWS::Connect::ContactFlow");
    const whisper = Object.values(flows).find((r) => r.Properties.Type === "OUTBOUND_WHISPER");
    const content = JSON.stringify(whisper?.Properties.Content);
    expect(content).not.toContain("DisconnectParticipant");
    expect(content).not.toContain("MessageParticipant");
  });

  it("exports the whisper flow ARN to SSM", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/dev/connect-poc/campaign/whisper-flow-arn",
    });
  });

  describe("queue outbound caller config", () => {
    /** The single custom resource of a type, with its Create call as a string. */
    function callFor(resourceType: string): { condition?: string; create: string } {
      const resources = template.findResources(resourceType);
      const entries = Object.values(resources);
      expect(entries).toHaveLength(1);
      const resource = entries[0] as { Condition?: string; Properties: { Create: unknown } };
      return { condition: resource.Condition, create: JSON.stringify(resource.Properties.Create) };
    }

    it("resolves the claimed number's ARN from the E.164 SSM parameter", () => {
      // OutboundCallerIdNumberId needs an id or ARN, and the parameter holds
      // E.164 in an AWS::SSM::Parameter::Value<String> parameter CloudFormation
      // resolves at deploy time, so the conversion cannot happen at synth.
      const lookup = callFor("Custom::ConnectLookupPhoneNumber");
      expect(lookup.condition).toBe("SourcePhoneNumberSet");
      expect(lookup.create).toContain("listPhoneNumbersV2");
      expect(lookup.create).toContain("PhoneNumberPrefix");
      expect(lookup.create).toContain("ListPhoneNumbersSummaryList.0.PhoneNumberArn");
      expect(lookup.create).toContain("connectsourcephonenumber");
    });

    it("sets the flow and the caller ID number in one call once a number is set", () => {
      // Both fields go in the same call because AWS does not document whether
      // omitted OutboundCallerConfig members are merged or replaced.
      const link = callFor("Custom::ConnectLinkQueueOutboundCaller");
      expect(link.condition).toBe("SourcePhoneNumberSet");
      expect(link.create).toContain("updateQueueOutboundCallerConfig");
      expect(link.create).toContain("OutboundFlowId");
      expect(link.create).toContain("OutboundCallerIdNumberId");
      expect(link.create).toContain("ListPhoneNumbersSummaryList.0.PhoneNumberArn");
    });

    it("still links the whisper flow while the number is TBD", () => {
      const link = callFor("Custom::ConnectLinkWhisperFlow");
      expect(link.condition).toBe("SourcePhoneNumberUnset");
      expect(link.create).toContain("OutboundFlowId");
      expect(link.create).not.toContain("OutboundCallerIdNumberId");
    });

    it("leaves the caller ID name unmanaged on both paths", () => {
      expect(callFor("Custom::ConnectLinkQueueOutboundCaller").create).not.toContain(
        "OutboundCallerIdName",
      );
      expect(callFor("Custom::ConnectLinkWhisperFlow").create).not.toContain(
        "OutboundCallerIdName",
      );
    });

    it("grants the lookup its own Connect permission", () => {
      template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([Match.objectLike({ Action: "connect:ListPhoneNumbersV2" })]),
        }),
      });
    });
  });

  it("creates an agentless connectcampaignsv2 campaign", () => {
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      Name: "dev-connect-poc-campaign",
      ChannelSubtypeConfig: {
        Telephony: Match.objectLike({ OutboundMode: { AgentlessConfig: {} } }),
      },
    });
  });

  it("tags the campaign with the instance ARN so the Connect UI can read it", () => {
    // The Connect admin website reads campaign state through the instance's
    // service-linked role, whose campaign permissions are scoped by this tag.
    // Dropping it does not fail a deploy -- it 403s the UI.
    template.hasResourceProperties("AWS::ConnectCampaignsV2::Campaign", {
      Tags: Match.arrayWith([Match.objectLike({ Key: "owner" })]),
    });
  });

  it("grants Amazon Connect permission to invoke the ANI Lambda", () => {
    template.hasResourceProperties("AWS::Lambda::Permission", {
      Action: "lambda:InvokeFunction",
      Principal: "connect.amazonaws.com",
    });
  });

  it("associates the ANI Lambda with the Connect instance", () => {
    template.resourceCountIs("AWS::Connect::IntegrationAssociation", 1);
    template.hasResourceProperties("AWS::Connect::IntegrationAssociation", {
      IntegrationType: "LAMBDA_FUNCTION",
    });
  });

  it("gates the campaign resource on the phone number being set", () => {
    // The campaign itself is skipped when the number is TBD, keeping deploys
    // green. Once the SSM parameter is updated, a redeploy creates the campaign.
    template.hasCondition("SourcePhoneNumberSet", {
      "Fn::Not": Match.arrayWith([{ "Fn::Equals": Match.arrayWith(["TBD"]) }]),
    });
    const campaigns = template.findResources("AWS::ConnectCampaignsV2::Campaign");
    const campaign = Object.values(campaigns)[0] as { Condition?: string };
    expect(campaign?.Condition).toBe("SourcePhoneNumberSet");
  });

  it("points the phone number status output at the parameter the stack reads", () => {
    const status = JSON.stringify(template.findOutputs("SourcePhoneNumberStatus"));
    expect(status).toContain("/dev/connect-poc/connect/source-phone-number");
  });

  it("deploys the sample contact list", () => {
    template.resourceCountIs("Custom::CDKBucketDeployment", 1);
  });
});
