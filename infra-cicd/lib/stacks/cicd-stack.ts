import { Construct } from "constructs";
import { CfnOutput, Stack, StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { CicdSettings } from "../config/settings";

export interface CicdStackProps extends StackProps {
  settings: CicdSettings;
}

const GITHUB_OIDC_URL = "https://token.actions.githubusercontent.com";
const GITHUB_OIDC_AUD = "sts.amazonaws.com";

/**
 * One-time bootstrap: a GitHub OIDC provider and a scoped deploy role that
 * GitHub Actions assumes via OIDC (no long-lived credentials). The role follows
 * least privilege for CDK: it only assumes the CDK bootstrap roles, which carry
 * the actual deploy permissions.
 */
export class CicdStack extends Stack {
  constructor(scope: Construct, id: string, props: CicdStackProps) {
    super(scope, id, props);
    const { settings } = props;
    const { projectName, githubOrg, githubRepo, githubOrgId, githubRepoId } = settings;

    const providerArn = settings.createOidcProvider
      ? new iam.OpenIdConnectProvider(this, "GithubOidcProvider", {
          url: GITHUB_OIDC_URL,
          clientIds: [GITHUB_OIDC_AUD],
        }).openIdConnectProviderArn
      : iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
          this,
          "ExistingGithubOidcProvider",
          `arn:aws:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`,
        ).openIdConnectProviderArn;

    // Trust GitHub Actions from this repo (any branch). GitHub now embeds
    // immutable owner/repo IDs in the OIDC `sub` claim
    // (`repo:<org>@<orgId>/<repo>@<repoId>:...`, enforced for repos created or
    // renamed after 2026-07-15). Accept both the legacy and immutable formats
    // so deploys keep working through the transition. githubOrgId /
    // githubRepoId pin the immutable match to exact IDs (defaulted for this
    // repo); without them it falls back to an `@*` wildcard. Tighten `:*` to a
    // specific branch (e.g. :ref:refs/heads/main) for stricter environments.
    const legacySub = `repo:${githubOrg}/${githubRepo}:*`;
    const immutableSub =
      githubOrgId && githubRepoId
        ? `repo:${githubOrg}@${githubOrgId}/${githubRepo}@${githubRepoId}:*`
        : `repo:${githubOrg}@*/${githubRepo}@*:*`;
    const principal = new iam.OpenIdConnectPrincipal(
      iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, "TrustProvider", providerArn),
      {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": GITHUB_OIDC_AUD,
        },
        StringLike: {
          "token.actions.githubusercontent.com:sub": [legacySub, immutableSub],
        },
      },
    );

    const deployRole = new iam.Role(this, "GithubActionsDeployRole", {
      roleName: `dev-${projectName}-github-actions`,
      assumedBy: principal,
      description: "Assumed by GitHub Actions via OIDC to deploy the CDK apps.",
      maxSessionDuration: undefined,
    });

    // CDK CLI deploys by assuming the account's CDK bootstrap roles.
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "AssumeCdkBootstrapRoles",
        actions: ["sts:AssumeRole"],
        resources: [`arn:aws:iam::${this.account}:role/cdk-*`],
      }),
    );
    // Read CloudFormation stack outputs (used by workflows/tooling).
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "DescribeStacks",
        actions: ["cloudformation:DescribeStacks", "cloudformation:ListExports"],
        resources: ["*"],
      }),
    );

    new CfnOutput(this, "DeployRoleArn", {
      value: deployRole.roleArn,
      description: "Set this as the repository-level AWS_ROLE_ARN variable in GitHub.",
    });
  }
}
