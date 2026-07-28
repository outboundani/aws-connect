import { Construct } from "constructs";

export interface CicdSettings {
  /** Prefix for AWS resource names. Unrelated to the GitHub repository name. */
  projectName: string;
  /** GitHub org/user that owns the repo. */
  githubOrg: string;
  /** GitHub repository name. */
  githubRepo: string;
  /**
   * Immutable GitHub org/user ID for the new OIDC subject-claim format
   * (`repo:<org>@<orgId>/<repo>@<repoId>:...`). Optional; when omitted the
   * trust policy falls back to an `@*` wildcard for the immutable segment.
   */
  githubOrgId?: string;
  /** Immutable GitHub repository ID (see {@link githubOrgId}). Optional. */
  githubRepoId?: string;
  /** Create the GitHub OIDC provider, or reuse an existing one in the account. */
  createOidcProvider: boolean;
}

/**
 * Resolves CI/CD settings from CDK context or environment variables, defaulting
 * to this repository and its immutable OIDC subject-claim IDs.
 *
 * Deploying for a different repository requires overriding the IDs as well —
 * pairing another org/repo with these IDs yields a subject that matches nothing:
 *
 *   cdk deploy -c githubOrg=other-org -c githubRepo=other-repo \
 *     -c githubOrgId=123456 -c githubRepoId=456789
 *   GITHUB_ORG=other-org GITHUB_REPO=other-repo \
 *     GITHUB_ORG_ID=123456 GITHUB_REPO_ID=456789 cdk deploy
 *
 * When those IDs are unknown, pass empty strings (`-c githubOrgId=`) to fall
 * back to the `@*` wildcard for the immutable segment.
 */
export function getCicdSettings(scope: Construct): CicdSettings {
  const ctx = (key: string): string | undefined =>
    scope.node.tryGetContext(key) as string | undefined;
  return {
    projectName: "connect-poc",
    githubOrg: ctx("githubOrg") ?? process.env.GITHUB_ORG ?? "outboundani",
    githubRepo: ctx("githubRepo") ?? process.env.GITHUB_REPO ?? "aws-connect",
    githubOrgId: ctx("githubOrgId") ?? process.env.GITHUB_ORG_ID ?? "136712470",
    githubRepoId: ctx("githubRepoId") ?? process.env.GITHUB_REPO_ID ?? "1303500304",
    createOidcProvider:
      (ctx("createOidcProvider") ?? process.env.CREATE_OIDC_PROVIDER ?? "true") !== "false",
  };
}
