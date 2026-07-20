import { Construct } from "constructs";

export interface CicdSettings {
  projectName: string;
  /** GitHub org/user that owns the repo (TBD placeholder — override via context/env). */
  githubOrg: string;
  /** GitHub repository name (TBD placeholder — override via context/env). */
  githubRepo: string;
  /** Create the GitHub OIDC provider, or reuse an existing one in the account. */
  createOidcProvider: boolean;
}

/**
 * Resolves CI/CD settings from CDK context or environment variables, with
 * clearly-marked placeholders that are easy to update:
 *
 *   cdk deploy -c githubOrg=my-org -c githubRepo=connect-poc
 *   GITHUB_ORG=my-org GITHUB_REPO=connect-poc cdk deploy
 */
export function getCicdSettings(scope: Construct): CicdSettings {
  const ctx = (key: string): string | undefined =>
    scope.node.tryGetContext(key) as string | undefined;
  return {
    projectName: "connect-poc",
    githubOrg: ctx("githubOrg") ?? process.env.GITHUB_ORG ?? "my-org",
    githubRepo: ctx("githubRepo") ?? process.env.GITHUB_REPO ?? "connect-poc",
    createOidcProvider:
      (ctx("createOidcProvider") ?? process.env.CREATE_OIDC_PROVIDER ?? "true") !== "false",
  };
}
