# infra-cicd

One-time bootstrap stack: a **GitHub OIDC provider** and a **scoped deploy role** that GitHub Actions assumes via OIDC — no long-lived AWS credentials.

## What it creates

- `token.actions.githubusercontent.com` OIDC provider (skippable if one already exists).
- IAM role `dev-connect-poc-github-actions` trusting `repo:<org>/<repo>:*`. Following least privilege for CDK, it only holds `sts:AssumeRole` on the account's `cdk-*` bootstrap roles (which carry the real deploy permissions) plus read-only CloudFormation describe.

## Configure the TBD placeholders

Org/repo are placeholders (`my-org` / `connect-poc`). Override via context or env:

```bash
npx cdk deploy -c githubOrg=<your-org> -c githubRepo=<your-repo>
# or
GITHUB_ORG=<your-org> GITHUB_REPO=<your-repo> npx cdk deploy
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
