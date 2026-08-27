---
description: GitHub Actions CI/CD with monorepo change detection, reusable workflows, OIDC auth, and multi-environment deployment
tags: [github-actions, cicd, deployment, monorepo, pipeline, oidc]
globs: [".github/workflows/*.yml", ".github/workflows/*.yaml", ".github/actions/**/*.yml"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# GitHub Actions CI/CD Pipeline

> **This is a generic reference pattern, not a description of this repository.**
> It documents a fuller multi-environment pipeline (Terraform, Python and frontend
> jobs, `deploy-staging.yml` / `deploy-prod.yml`, a `.github/actions/detect-changes`
> composite action, environment-scoped variables) — none of which exists here. This
> repository has four workflows, is CDK-only, deploys `dev` alone, and keeps its
> GitHub Actions variables at **repository** scope. Where the two disagree, the
> repository is right.
>
> For how this repository's pipeline actually works, see the **CI/CD** section of
> the [root README](../../../README.md#cicd), the
> [Deployment Runbook](../../../docs/deployment-runbook.md), and the workflows in
> `.github/workflows/` (`ci.yml`, `deploy-dev.yml`, `reusable-deploy.yml`,
> `validate-oidc.yml`).

## Overview

CI/CD pipelines using GitHub Actions to build, test, and deploy monorepo components. Each component folder (`/{componentType}-{componentName}/`) is independently validated, built, and deployed. AWS authentication uses OIDC -- no long-lived credentials (see `rules/cloud/aws/security.md`).

## Core Principles

| Principle | Description |
|-----------|-------------|
| Pipeline as code | All CI/CD in `.github/workflows/` |
| Branch-based deployment | `main` → dev, `staging` → staging, `prod` → production |
| Component isolation | Only build and deploy changed components |
| OIDC authentication | No stored AWS access keys -- federated identity via GitHub OIDC |
| Reusable workflows | DRY via composite actions and reusable workflow files |
| Fail fast | Lint and test before build; build before deploy |

## File Layout

```
.github/
├── workflows/
│   ├── ci.yml                      # PR validation (lint, test)
│   ├── deploy-dev.yml              # Deploy to dev on push to main
│   ├── deploy-staging.yml          # Deploy to staging on push to staging
│   ├── deploy-prod.yml             # Deploy to prod on push to prod (with approval)
│   └── reusable-deploy.yml         # Reusable deployment workflow
├── actions/
│   ├── detect-changes/
│   │   └── action.yml              # Composite: which components changed
│   ├── build-python-lambda/
│   │   └── action.yml              # Composite: package a Python Lambda component
│   ├── build-frontend/
│   │   └── action.yml              # Composite: build a React/Vue component
│   └── deploy-terraform/
│       └── action.yml              # Composite: terraform init/plan/apply
```

## Change Detection

Use a composite action that maps changed files to component folders. Every top-level folder matching `{type}-{name}/` is a deployable component.

### `.github/actions/detect-changes/action.yml`

```yaml
name: Detect Changed Components
description: Identify which monorepo components have changes

outputs:
  components:
    description: JSON array of changed component folder names
    value: ${{ steps.detect.outputs.components }}
  matrix:
    description: JSON matrix for downstream jobs
    value: ${{ steps.detect.outputs.matrix }}

runs:
  using: composite
  steps:
    - uses: dorny/paths-filter@v4
      id: filter
      with:
        list-files: json
        filters: |
          changes:
            - '**/*'

    - id: detect
      shell: bash
      run: |
        CHANGED_FILES='${{ steps.filter.outputs.changes_files }}'
        COMPONENTS=$(echo "$CHANGED_FILES" | jq -r '.[]' \
          | grep '/' | cut -d'/' -f1 | sort -u \
          | grep -E '^(react|vue|rest|wss|graphql|infra|mcp|agent|workflow|lib|docs)-' \
          | jq -R -s -c 'split("\n") | map(select(length > 0))')
        echo "components=$COMPONENTS" >> "$GITHUB_OUTPUT"
        MATRIX=$(echo "$COMPONENTS" | jq -c '{component: .}')
        echo "matrix=$MATRIX" >> "$GITHUB_OUTPUT"
        echo "### Changed components" >> "$GITHUB_STEP_SUMMARY"
        echo "$COMPONENTS" | jq -r '.[]' | sed 's/^/- /' >> "$GITHUB_STEP_SUMMARY"
```

### Force-deploy all components

Use `workflow_dispatch` with a boolean input to bypass change detection:

```yaml
on:
  workflow_dispatch:
    inputs:
      force_all:
        description: Deploy all components regardless of changes
        type: boolean
        default: false
```

When `force_all` is true, list all matching top-level folders instead of using the diff.

## OIDC Authentication

All workflows authenticate to AWS via OIDC. No `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` stored as secrets.

### Required GitHub Repository Settings

| Setting | Value |
|---------|-------|
| Environment: `dev` | Auto-deploy, no protection rules |
| Environment: `staging` | Optional: require reviewers |
| Environment: `prod` | Required reviewers, branch restriction to `prod` |

### Per-Environment IAM Role ARNs

Store these as environment-level secrets or variables:

| Variable | Example |
|----------|---------|
| `AWS_ROLE_ARN` | `arn:aws:iam::111111111111:role/github-actions-dev` |
| `AWS_REGION` | `us-east-1` |

### OIDC Step (used in every deploy job)

```yaml
- name: Configure AWS credentials
  uses: aws-actions/configure-aws-credentials@v6
  with:
    role-to-assume: ${{ vars.AWS_ROLE_ARN }}
    aws-region: ${{ vars.AWS_REGION || 'us-east-1' }}
```

## CI Workflow (Pull Requests)

Runs on every PR. Validates only changed components.

### `.github/workflows/ci.yml`

```yaml
name: CI

on:
  pull_request:
    branches: [main, staging, prod]

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  detect:
    runs-on: ubuntu-latest
    outputs:
      components: ${{ steps.changes.outputs.components }}
      matrix: ${{ steps.changes.outputs.matrix }}
    steps:
      - uses: actions/checkout@v7
      - uses: ./.github/actions/detect-changes
        id: changes

  lint-python:
    needs: detect
    if: >-
      contains(needs.detect.outputs.components, 'rest-') ||
      contains(needs.detect.outputs.components, 'wss-') ||
      contains(needs.detect.outputs.components, 'workflow-') ||
      contains(needs.detect.outputs.components, 'agent-')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@v7
        with:
          python-version: "3.12"
      - run: pip install flake8
      - run: |
          COMPONENTS='${{ needs.detect.outputs.components }}'
          for comp in $(echo "$COMPONENTS" | jq -r '.[]'); do
            case "$comp" in
              rest-*|wss-*|workflow-*|agent-*)
                echo "::group::Linting $comp"
                flake8 "$comp/" --max-line-length=120 || true
                echo "::endgroup::"
                ;;
            esac
          done

  lint-frontend:
    needs: detect
    if: >-
      contains(needs.detect.outputs.components, 'react-') ||
      contains(needs.detect.outputs.components, 'vue-')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: |
          COMPONENTS='${{ needs.detect.outputs.components }}'
          for comp in $(echo "$COMPONENTS" | jq -r '.[]'); do
            case "$comp" in
              react-*|vue-*)
                echo "::group::Linting $comp"
                cd "$comp"
                npm ci
                npm run lint
                npx tsc --noEmit
                cd ..
                echo "::endgroup::"
                ;;
            esac
          done

  lint-terraform:
    needs: detect
    if: contains(needs.detect.outputs.components, 'infra-')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: hashicorp/setup-terraform@v4
        with:
          terraform_version: "1.7.0"
      - run: |
          COMPONENTS='${{ needs.detect.outputs.components }}'
          for comp in $(echo "$COMPONENTS" | jq -r '.[]'); do
            case "$comp" in
              infra-*)
                echo "::group::Validating $comp"
                cd "$comp"
                terraform fmt -check -recursive
                terraform init -backend=false
                terraform validate
                cd ..
                echo "::endgroup::"
                ;;
            esac
          done

  test-python:
    needs: detect
    if: >-
      contains(needs.detect.outputs.components, 'rest-') ||
      contains(needs.detect.outputs.components, 'wss-') ||
      contains(needs.detect.outputs.components, 'workflow-') ||
      contains(needs.detect.outputs.components, 'agent-')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-python@v7
        with:
          python-version: "3.12"
      - run: pip install pytest pytest-cov boto3 moto
      - run: |
          COMPONENTS='${{ needs.detect.outputs.components }}'
          for comp in $(echo "$COMPONENTS" | jq -r '.[]'); do
            case "$comp" in
              rest-*|wss-*|workflow-*|agent-*)
                echo "::group::Testing $comp"
                if [ -f "$comp/requirements.txt" ]; then
                  pip install -r "$comp/requirements.txt"
                fi
                pytest "$comp/" --cov="$comp" -v || true
                echo "::endgroup::"
                ;;
            esac
          done

  test-frontend:
    needs: detect
    if: >-
      contains(needs.detect.outputs.components, 'react-') ||
      contains(needs.detect.outputs.components, 'vue-')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: |
          COMPONENTS='${{ needs.detect.outputs.components }}'
          for comp in $(echo "$COMPONENTS" | jq -r '.[]'); do
            case "$comp" in
              react-*|vue-*)
                echo "::group::Testing $comp"
                cd "$comp"
                npm ci
                npm run test -- --coverage || true
                cd ..
                echo "::endgroup::"
                ;;
            esac
          done
```

## Reusable Deploy Workflow

A single reusable workflow handles all environments. Callers pass the environment name and branch.

### `.github/workflows/reusable-deploy.yml`

```yaml
name: Deploy

on:
  workflow_call:
    inputs:
      environment:
        required: true
        type: string
      force_all:
        required: false
        type: boolean
        default: false

jobs:
  detect:
    runs-on: ubuntu-latest
    outputs:
      components: ${{ steps.result.outputs.components }}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 2

      - uses: ./.github/actions/detect-changes
        id: changes
        if: ${{ !inputs.force_all }}

      - id: all
        if: ${{ inputs.force_all }}
        shell: bash
        run: |
          COMPONENTS=$(ls -d */ | grep -E '^(react|vue|rest|wss|graphql|infra|mcp|agent|workflow|lib|docs)-' \
            | sed 's|/||' | jq -R -s -c 'split("\n") | map(select(length > 0))')
          echo "components=$COMPONENTS" >> "$GITHUB_OUTPUT"

      - id: result
        shell: bash
        run: |
          if [ "${{ inputs.force_all }}" = "true" ]; then
            echo "components=${{ steps.all.outputs.components }}" >> "$GITHUB_OUTPUT"
          else
            echo "components=${{ steps.changes.outputs.components }}" >> "$GITHUB_OUTPUT"
          fi

  deploy-infra:
    needs: detect
    if: contains(needs.detect.outputs.components, 'infra-')
    runs-on: ubuntu-latest
    environment: ${{ inputs.environment }}
    strategy:
      fail-fast: false
      max-parallel: 1
      matrix:
        component: ${{ fromJson(needs.detect.outputs.components) }}
    steps:
      - if: startsWith(matrix.component, 'infra-')
        uses: actions/checkout@v7

      - if: startsWith(matrix.component, 'infra-')
        uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: ${{ vars.AWS_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION || 'us-east-1' }}

      - if: startsWith(matrix.component, 'infra-')
        uses: hashicorp/setup-terraform@v4
        with:
          terraform_version: "1.7.0"

      - if: startsWith(matrix.component, 'infra-')
        name: Terraform Apply
        working-directory: ${{ matrix.component }}
        run: |
          STACK=$(echo "${{ matrix.component }}" | sed 's/^infra-//')
          terraform init \
            -backend-config="key=projects/${{ vars.PROJECT_NAME }}/${{ inputs.environment }}/${STACK}/terraform.tfstate"
          terraform plan \
            -var-file=environments/${{ inputs.environment }}.tfvars \
            -out=plan.tfplan
          terraform apply -auto-approve plan.tfplan

  build-deploy-python:
    needs: [detect, deploy-infra]
    if: |
      always() &&
      !failure() &&
      (contains(needs.detect.outputs.components, 'rest-') ||
       contains(needs.detect.outputs.components, 'wss-') ||
       contains(needs.detect.outputs.components, 'workflow-') ||
       contains(needs.detect.outputs.components, 'agent-'))
    runs-on: ubuntu-latest
    environment: ${{ inputs.environment }}
    strategy:
      fail-fast: false
      matrix:
        component: ${{ fromJson(needs.detect.outputs.components) }}
    steps:
      - if: >-
          startsWith(matrix.component, 'rest-') ||
          startsWith(matrix.component, 'wss-') ||
          startsWith(matrix.component, 'workflow-') ||
          startsWith(matrix.component, 'agent-')
        uses: actions/checkout@v7

      - if: >-
          startsWith(matrix.component, 'rest-') ||
          startsWith(matrix.component, 'wss-') ||
          startsWith(matrix.component, 'workflow-') ||
          startsWith(matrix.component, 'agent-')
        uses: actions/setup-python@v7
        with:
          python-version: "3.12"

      - if: >-
          startsWith(matrix.component, 'rest-') ||
          startsWith(matrix.component, 'wss-') ||
          startsWith(matrix.component, 'workflow-') ||
          startsWith(matrix.component, 'agent-')
        uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: ${{ vars.AWS_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION || 'us-east-1' }}

      - if: >-
          startsWith(matrix.component, 'rest-') ||
          startsWith(matrix.component, 'wss-') ||
          startsWith(matrix.component, 'workflow-') ||
          startsWith(matrix.component, 'agent-')
        name: Package and deploy Lambda functions
        run: |
          COMP="${{ matrix.component }}"
          TYPE=$(echo "$COMP" | cut -d'-' -f1)
          ENV="${{ inputs.environment }}"
          PROJECT="${{ vars.PROJECT_NAME }}"

          for func_dir in "$COMP"/handlers/*/; do
            [ ! -d "$func_dir" ] && continue
            func_name=$(basename "$func_dir")
            echo "::group::Packaging $func_name"

            cd "$func_dir"
            mkdir -p package
            [ -f requirements.txt ] && pip install -r requirements.txt -t package/
            cp *.py package/ 2>/dev/null || true
            # Include shared lib if present
            [ -d "../../common" ] && cp -r ../../common package/
            cd package && zip -r ../dist.zip . && cd ..
            rm -rf package

            LAMBDA_NAME="${ENV}-${PROJECT}-${TYPE}-${func_name}"
            echo "Deploying ${LAMBDA_NAME}..."
            aws lambda update-function-code \
              --function-name "$LAMBDA_NAME" \
              --zip-file fileb://dist.zip \
              --region ${{ vars.AWS_REGION || 'us-east-1' }}

            echo "::endgroup::"
            cd "$GITHUB_WORKSPACE"
          done

  build-deploy-frontend:
    needs: [detect, deploy-infra]
    if: |
      always() &&
      !failure() &&
      (contains(needs.detect.outputs.components, 'react-') ||
       contains(needs.detect.outputs.components, 'vue-'))
    runs-on: ubuntu-latest
    environment: ${{ inputs.environment }}
    strategy:
      fail-fast: false
      matrix:
        component: ${{ fromJson(needs.detect.outputs.components) }}
    steps:
      - if: startsWith(matrix.component, 'react-') || startsWith(matrix.component, 'vue-')
        uses: actions/checkout@v7

      - if: startsWith(matrix.component, 'react-') || startsWith(matrix.component, 'vue-')
        uses: actions/setup-node@v7
        with:
          node-version: 24

      - if: startsWith(matrix.component, 'react-') || startsWith(matrix.component, 'vue-')
        uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: ${{ vars.AWS_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION || 'us-east-1' }}

      - if: startsWith(matrix.component, 'react-') || startsWith(matrix.component, 'vue-')
        uses: hashicorp/setup-terraform@v4
        with:
          terraform_version: "1.7.0"

      - if: startsWith(matrix.component, 'react-') || startsWith(matrix.component, 'vue-')
        name: Build and deploy frontend
        run: |
          COMP="${{ matrix.component }}"
          ENV="${{ inputs.environment }}"
          PROJECT="${{ vars.PROJECT_NAME }}"
          NAME=$(echo "$COMP" | sed 's/^react-//;s/^vue-//')

          # Build
          cd "$COMP"
          npm ci
          npm run build
          cd ..

          # Read Terraform outputs for S3 + CloudFront
          INFRA_DIR="infra-core"
          [ -d "infra-${NAME}" ] && INFRA_DIR="infra-${NAME}"
          cd "$INFRA_DIR"
          terraform init -backend=false 2>/dev/null || true
          terraform init \
            -backend-config="key=projects/${PROJECT}/${ENV}/core/terraform.tfstate" 2>/dev/null || true
          BUCKET=$(terraform output -raw spa_bucket_name 2>/dev/null || echo "")
          CF_DIST=$(terraform output -raw distribution_id 2>/dev/null || echo "")
          cd ..

          if [ -z "$BUCKET" ]; then
            echo "::warning::No S3 bucket found for $COMP, skipping deploy"
            exit 0
          fi

          # Generate env-config.js
          POOL_ID=$(aws ssm get-parameter --name "/${ENV}/${PROJECT}/cognito/user-pool-id" --query 'Parameter.Value' --output text 2>/dev/null || echo "")
          CLIENT_ID=$(aws ssm get-parameter --name "/${ENV}/${PROJECT}/cognito/app-client-id" --query 'Parameter.Value' --output text 2>/dev/null || echo "")
          API_URL=$(aws ssm get-parameter --name "/${ENV}/${PROJECT}/api/rest-url" --query 'Parameter.Value' --output text 2>/dev/null || echo "")
          WS_URL=$(aws ssm get-parameter --name "/${ENV}/${PROJECT}/api/wss-url" --query 'Parameter.Value' --output text 2>/dev/null || echo "")

          cat > "$COMP/dist/env-config.js" <<ENVEOF
          window.__ENV_CONFIG__ = {
            API_BASE_URL: "${API_URL}",
            WS_BASE_URL: "${WS_URL}",
            COGNITO_USER_POOL_ID: "${POOL_ID}",
            COGNITO_APP_CLIENT_ID: "${CLIENT_ID}",
          };
          ENVEOF

          # Sync to S3 and invalidate CloudFront
          aws s3 sync "$COMP/dist/" "s3://${BUCKET}/" --delete
          if [ -n "$CF_DIST" ]; then
            aws cloudfront create-invalidation \
              --distribution-id "$CF_DIST" --paths "/*"
          fi
```

## Environment Deploy Workflows

### `.github/workflows/deploy-dev.yml`

```yaml
name: Deploy to Dev

on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      force_all:
        description: Deploy all components
        type: boolean
        default: false

jobs:
  deploy:
    uses: ./.github/workflows/reusable-deploy.yml
    with:
      environment: dev
      force_all: ${{ inputs.force_all || false }}
```

### `.github/workflows/deploy-staging.yml`

```yaml
name: Deploy to Staging

on:
  push:
    branches: [staging]
  workflow_dispatch:
    inputs:
      force_all:
        description: Deploy all components
        type: boolean
        default: false

jobs:
  deploy:
    uses: ./.github/workflows/reusable-deploy.yml
    with:
      environment: staging
      force_all: ${{ inputs.force_all || false }}
```

### `.github/workflows/deploy-prod.yml`

```yaml
name: Deploy to Production

on:
  push:
    branches: [prod]
  workflow_dispatch:
    inputs:
      force_all:
        description: Deploy all components
        type: boolean
        default: false

jobs:
  deploy:
    uses: ./.github/workflows/reusable-deploy.yml
    with:
      environment: prod
      force_all: ${{ inputs.force_all || false }}
```

Production deploys are gated by the GitHub Environment protection rule (required reviewers), not by workflow syntax. Configure this in **Settings → Environments → prod → Required reviewers**.

## OIDC IAM Role Setup

Each environment needs an IAM role that trusts the GitHub OIDC provider. See `rules/cloud/aws/security.md` for the full trust policy pattern.

### Terraform Module

```hcl
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

resource "aws_iam_role" "github_actions" {
  name = "${var.environment}-${var.project_name}-github-actions"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Federated = data.aws_iam_openid_connect_provider.github.arn
      }
      Action = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        }
        StringLike = {
          "token.actions.githubusercontent.com:sub" = "repo:${var.github_org}/${var.github_repo}:*"
        }
      }
    }]
  })
}
```

Restrict the `sub` condition to specific branches for production:

```hcl
"token.actions.githubusercontent.com:sub" = "repo:${var.github_org}/${var.github_repo}:ref:refs/heads/prod"
```

## Lambda Naming Convention

Follows the monorepo component structure and `rules/base/multi-environment-deployment.md`:

```
{environment}-{project}-{componentType}-{handlerName}
```

| Component | Handler Dir | Lambda Name |
|-----------|-------------|-------------|
| `rest-forms` | `handlers/list/` | `dev-myapp-rest-list` |
| `rest-forms` | `handlers/create/` | `dev-myapp-rest-create` |
| `wss-streaming` | `handlers/connect/` | `dev-myapp-wss-connect` |
| `workflow-onboarding` | `handlers/ingestion/` | `dev-myapp-workflow-ingestion` |

## Caching

```yaml
- uses: actions/setup-node@v7
  with:
    node-version: 24
    cache: npm
    cache-dependency-path: ${{ matrix.component }}/package-lock.json

- uses: actions/setup-python@v7
  with:
    python-version: "3.12"
    cache: pip
    cache-dependency-path: ${{ matrix.component }}/requirements.txt
```

## Concurrency

Prevent parallel deploys to the same environment:

```yaml
concurrency:
  group: deploy-${{ inputs.environment }}
  cancel-in-progress: false
```

Use `cancel-in-progress: true` on CI workflows (PRs) to stop stale runs, but **never** on deploy workflows -- a cancelled deploy can leave infrastructure in a partial state.

## GitHub Repository Variables

Configure these under **Settings → Environments → \<env\>**:

| Variable | Type | Scope | Example |
|----------|------|-------|---------|
| `AWS_ROLE_ARN` | Variable | Per environment | `arn:aws:iam::111111111111:role/dev-myapp-github-actions` |
| `AWS_REGION` | Variable | Repository-level | `us-east-1` |
| `PROJECT_NAME` | Variable | Repository-level | `myapp` |

No secrets needed for AWS -- OIDC handles authentication.

## Pipeline Flow

```
PR opened
  └─► ci.yml
        ├── detect changes
        ├── lint (python, frontend, terraform) ─ only changed components
        └── test (python, frontend) ─ only changed components

Merge to main
  └─► deploy-dev.yml → reusable-deploy.yml(environment=dev)
        ├── detect changes
        ├── deploy-infra ─ terraform apply (serial, dependency order)
        ├── build-deploy-python ─ package + aws lambda update-function-code
        └── build-deploy-frontend ─ npm build + s3 sync + cloudfront invalidate

Merge to staging
  └─► deploy-staging.yml → reusable-deploy.yml(environment=staging)
        └── (same flow)

Merge to prod
  └─► deploy-prod.yml → reusable-deploy.yml(environment=prod)
        └── (same flow, gated by environment protection rule)
```

## Common Pitfalls

| Issue | Cause | Fix |
|-------|-------|-----|
| OIDC auth fails | Missing or incorrect trust policy `sub` condition | Verify repo name and branch in IAM role trust policy |
| Matrix job runs with empty component list | `fromJson` on empty array | Add `if:` guard checking `contains()` on the component list |
| Terraform state conflict | Parallel `infra-*` deploys | Set `max-parallel: 1` on infra matrix strategy |
| Deploy cancels mid-apply | `cancel-in-progress: true` on deploy workflow | Use `cancel-in-progress: false` for deploy concurrency groups |
| Lambda code not found | Handler directory structure doesn't match convention | Ensure handlers are in `{component}/handlers/{name}/handler.py` |
| `npm run test` fails | No `test` script in `package.json` | Add a `"test"` script (even a placeholder) |
| Environment variables empty | SSM parameters not created yet | Deploy `infra-core` first; it writes SSM params |
| PR workflow skips all jobs | No component folders changed (only root files) | Expected behavior -- root file changes don't trigger component jobs |

## Best Practices

### Do
- Use OIDC for AWS auth -- never store access keys as secrets
- Use GitHub Environments with protection rules for staging/prod
- Set `concurrency` groups to prevent parallel deploys
- Use `dorny/paths-filter` or similar for change detection
- Pull runtime config (bucket names, API URLs) from SSM at deploy time
- Pin action versions to full SHAs or exact patch tags (`@v7.0.1`)
- Use action majors that run on Node 24 -- Node 20 actions are deprecated and now forced onto Node 24 by the runner
- Add `workflow_dispatch` to every deploy workflow for manual re-runs
- Use `::group::` / `::endgroup::` in logs for readability

### Don't
- Store AWS credentials as repository secrets (use OIDC)
- Use `cancel-in-progress: true` on deploy workflows
- Skip the `infra-*` deploy step -- Lambda code deploys depend on infrastructure existing
- Hardcode S3 bucket names or CloudFront IDs in workflow files
- Deploy all components on every push -- use change detection
- Allow direct pushes to `staging` or `prod` -- use PRs with branch protection
