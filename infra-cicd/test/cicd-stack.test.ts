import { App, Tags } from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import { CicdStack } from "../lib/stacks/cicd-stack";
import { getCicdSettings } from "../lib/config/settings";

function synth(context: Record<string, unknown> = {}): Template {
  const app = new App({ context });
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const settings = getCicdSettings(app);
  const stack = new CicdStack(app, "test-cicd", {
    settings,
    env: { account: "111111111111", region: "us-east-1" },
  });
  return Template.fromStack(stack);
}

describe("CicdStack", () => {
  it("creates the GitHub OIDC provider by default", () => {
    const template = synth();
    template.hasResourceProperties("Custom::AWSCDKOpenIdConnectProvider", {
      Url: "https://token.actions.githubusercontent.com",
      ClientIDList: ["sts.amazonaws.com"],
    });
  });

  it("defaults to this repository's legacy and pinned immutable subs", () => {
    const template = synth();
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "dev-connect-poc-github-actions",
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Condition: {
              StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
              StringLike: {
                "token.actions.githubusercontent.com:sub": [
                  "repo:outboundani/aws-connect:*",
                  "repo:outboundani@136712470/aws-connect@1303500304:*",
                ],
              },
            },
          }),
        ]),
      },
    });
  });

  it("falls back to the @* wildcard when the immutable IDs are unknown", () => {
    // Empty strings survive the `??` chain and are falsy at the pin check, which
    // is how a caller opts out of the defaulted IDs.
    const template = synth({
      githubOrg: "acme",
      githubRepo: "connect-poc",
      githubOrgId: "",
      githubRepoId: "",
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Condition: {
              StringLike: {
                "token.actions.githubusercontent.com:sub": [
                  "repo:acme/connect-poc:*",
                  "repo:acme@*/connect-poc@*:*",
                ],
              },
            },
          }),
        ]),
      },
    });
  });

  it("pins the immutable OIDC sub to exact IDs when provided", () => {
    const template = synth({
      githubOrg: "acme",
      githubRepo: "connect-poc",
      githubOrgId: "123456",
      githubRepoId: "456789",
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Condition: {
              StringLike: {
                "token.actions.githubusercontent.com:sub": [
                  "repo:acme/connect-poc:*",
                  "repo:acme@123456/connect-poc@456789:*",
                ],
              },
            },
          }),
        ]),
      },
    });
  });

  it("grants only sts:AssumeRole on the CDK bootstrap roles for deploys", () => {
    const template = synth();
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "sts:AssumeRole",
            Resource: "arn:aws:iam::111111111111:role/cdk-*",
          }),
        ]),
      },
    });
  });

  it("can reuse an existing OIDC provider", () => {
    const template = synth({ createOidcProvider: "false" });
    template.resourceCountIs("Custom::AWSCDKOpenIdConnectProvider", 0);
  });
});
