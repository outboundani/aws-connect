# infra-cicd

One-time bootstrap stack: a **GitHub OIDC provider** and a **scoped deploy role** that GitHub Actions assumes via OIDC — no long-lived AWS credentials.

## What it creates

- `token.actions.githubusercontent.com` OIDC provider (skippable if one already exists).
- IAM role `dev-connect-poc-github-actions` trusting this repo's GitHub Actions via OIDC. Following least privilege for CDK, it only holds `sts:AssumeRole` on the account's `cdk-*` bootstrap roles (which carry the real deploy permissions) plus read-only CloudFormation describe.

## GitHub immutable OIDC claims

GitHub now embeds immutable owner/repo IDs in the OIDC subject claim — `repo:<org>@<orgId>/<repo>@<repoId>:...` instead of the legacy `repo:<org>/<repo>:...` — which prevents name-recycling attacks ([changelog](https://github.blog/changelog/2026-04-23-immutable-subject-claims-for-github-actions-oidc-tokens/)). This format is enforced for repositories created or renamed after **2026-07-15**; existing repos can opt in via their OIDC settings.

The trust policy accepts **both** formats (a `StringLike` `sub` array), so deploys keep working whether or not the repo has adopted immutable claims. Provide the immutable IDs to tighten the immutable match from an `@*` wildcard to exact IDs (recommended once known). Find them on the repo/org **Settings → OIDC** page or the subject-claim preview endpoint.

## Configure the TBD placeholders

Org/repo are placeholders (`my-org` / `connect-poc`). Override via context or env:

```bash
npx cdk deploy -c githubOrg=<your-org> -c githubRepo=<your-repo>
# or
GITHUB_ORG=<your-org> GITHUB_REPO=<your-repo> npx cdk deploy
```

Optionally pin the immutable subject-claim IDs (e.g. org ID `123456`, repo ID `456789`):

```bash
npx cdk deploy -c githubOrg=acme -c githubRepo=connect-poc -c githubOrgId=123456 -c githubRepoId=456789
# or
GITHUB_ORG=acme GITHUB_REPO=connect-poc GITHUB_ORG_ID=123456 GITHUB_REPO_ID=456789 npx cdk deploy
```

If an account already has the GitHub OIDC provider, reuse it:

```bash
npx cdk deploy -c createOidcProvider=false -c githubOrg=<org> -c githubRepo=<repo>
```

## After deploy

1. Copy the `DeployRoleArn` output.
2. In GitHub → repo → Settings → Environments → `dev`, add a variable `AWS_ROLE_ARN` with that value (consumed by [`.github/workflows`](../.github/workflows/)).

## Prerequisites

- The target account must be **CDK-bootstrapped** (`cdk bootstrap`) so the `cdk-*` roles exist.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
```
