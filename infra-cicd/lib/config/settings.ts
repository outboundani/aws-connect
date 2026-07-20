import { Construct } from "constructs";

export interface CicdSettings {
  projectName: string;
  /** GitHub org/user that owns the repo (TBD placeholder — override via context/env). */
  githubOrg: string;
  /** GitHub repository name (TBD placeholder — override via context/env). */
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
 * Resolves CI/CD settings from CDK context or environment variables, with
 * clearly-marked placeholders that are easy to update:
 *
 *   cdk deploy -c githubOrg=my-org -c githubRepo=connect-poc
 *   GITHUB_ORG=my-org GITHUB_REPO=connect-poc cdk deploy
 *
 * Optionally pin the immutable OIDC subject-claim IDs:
 *
 *   cdk deploy -c githubOrgId=123456 -c githubRepoId=456789
 *   GITHUB_ORG_ID=123456 GITHUB_REPO_ID=456789 cdk deploy
 */
export function getCicdSettings(scope: Construct): CicdSettings {
  const ctx = (key: string): string | undefined =>
    scope.node.tryGetContext(key) as string | undefined;
  return {
    projectName: "connect-poc",
    githubOrg: ctx("githubOrg") ?? process.env.GITHUB_ORG ?? "my-org",
    githubRepo: ctx("githubRepo") ?? process.env.GITHUB_REPO ?? "connect-poc",
    githubOrgId: ctx("githubOrgId") ?? process.env.GITHUB_ORG_ID,
    githubRepoId: ctx("githubRepoId") ?? process.env.GITHUB_REPO_ID,
    createOidcProvider:
      (ctx("createOidcProvider") ?? process.env.CREATE_OIDC_PROVIDER ?? "true") !== "false",
  };
}
