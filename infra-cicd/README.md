# infra-cicd

One-time bootstrap stack: a **GitHub OIDC provider** and a **scoped deploy role** that GitHub Actions assumes via OIDC — no long-lived AWS credentials.

## What it creates

- `token.actions.githubusercontent.com` OIDC provider (skippable if one already exists).
- IAM role `dev-connect-poc-github-actions` trusting this repo's GitHub Actions via OIDC. Following least privilege for CDK, it only holds `sts:AssumeRole` on the account's `cdk-*` bootstrap roles (which carry the real deploy permissions) plus read-only CloudFormation describe.

## GitHub immutable OIDC claims

GitHub now embeds immutable owner/repo IDs in the OIDC subject claim — `repo:<org>@<orgId>/<repo>@<repoId>:...` instead of the legacy `repo:<org>/<repo>:...` — which prevents name-recycling attacks ([changelog](https://github.blog/changelog/2026-04-23-immutable-subject-claims-for-github-actions-oidc-tokens/)). This format is enforced for repositories created or renamed after **2026-07-15**; existing repos can opt in via their OIDC settings.

The trust policy accepts **both** formats (a `StringLike` `sub` array), so deploys keep working whether or not the repo has adopted immutable claims. This repo's immutable IDs are pinned by default rather than matched with an `@*` wildcard, so the two accepted subjects are:

```
repo:outboundani/aws-connect:*
repo:outboundani@136712470/aws-connect@1303500304:*
```

Dropping the legacy entry tightens the policy, but a successful deploy or validation run does not tell you which of the two subjects matched — confirm the repo is issuing immutable claims (repo/org **Settings → OIDC**) before removing it.

## Configuration

Org/repo and the immutable IDs default to this repository, so no context is needed for a normal deploy:

```bash
npx cdk deploy
```

To deploy for a **different** repository, override the IDs as well — pairing another org/repo with this repo's IDs produces a subject that matches nothing. Find the IDs on the repo/org **Settings → OIDC** page or the subject-claim preview endpoint:

```bash
npx cdk deploy -c githubOrg=acme -c githubRepo=other-repo -c githubOrgId=123456 -c githubRepoId=456789
# or
GITHUB_ORG=acme GITHUB_REPO=other-repo GITHUB_ORG_ID=123456 GITHUB_REPO_ID=456789 npx cdk deploy
```

If the IDs are unknown, pass empty strings to fall back to the `@*` wildcard:

```bash
npx cdk deploy -c githubOrg=acme -c githubRepo=other-repo -c githubOrgId= -c githubRepoId=
```

If an account already has the GitHub OIDC provider, reuse it:

```bash
npx cdk deploy -c createOidcProvider=false
```

> **Do not flip `createOidcProvider` to `false` on a stack that created the provider.**
> Doing so removes the resource from the stack, so CloudFormation deletes the OIDC
> provider and every workflow loses the ability to assume the deploy role. The flag is
> for the initial deploy into an account that already has a provider.

## Why this app is not in the deploy pipeline

[`deploy-dev.yml`](../.github/workflows/deploy-dev.yml) deploys only the four runtime
stacks. This one is excluded deliberately: it creates the role the pipeline
authenticates with, so having the pipeline modify it mid-run risks locking itself out.
Changes here are applied manually with `npx cdk deploy`. Note that a merge touching only
`infra-cicd/` therefore deploys nothing.

## After deploy

1. Copy the `DeployRoleArn` output.
2. In GitHub → repo → Settings → Secrets and variables → Actions → **Variables**, add a repository-level variable `AWS_ROLE_ARN` with that value (consumed by [`.github/workflows`](../.github/workflows/)). Optionally add `AWS_REGION` (defaults to `us-east-1`). Environment-scoped variables override repository-level ones, so keep these at the repo level unless you add non-dev environments.
3. Run the **Validate OIDC Connection** workflow ([`validate-oidc.yml`](../.github/workflows/validate-oidc.yml)) to confirm GitHub can assume the role before deploying any stacks.

## Prerequisites

- The target account must be **CDK-bootstrapped** (`cdk bootstrap`) so the `cdk-*` roles exist.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
```
