---
description: Multi-environment deployment strategy with branch-based promotion and environment-specific configuration
tags: [deployment, environments, branching, naming-conventions]
globs: ["**/environments/*.tfvars", "**/.gitlab-ci.yml", ".github/workflows/*.yml"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Multi-Environment Deployment

## Overview
Deployment strategy supporting multiple environments (dev, staging, production) with branch-based promotion and environment-specific configuration. All resources include environment identifier in their names.

## Environment Tiers

| Environment | Branch | Purpose | Deployment |
|-------------|--------|---------|------------|
| Development | `main` | Active development, integration testing | Automatic |
| Staging | `staging` | Pre-production validation, UAT | Automatic |
| Production | `prod` | Live customer-facing | Manual approval |

## Branch Strategy

```
feature/* ──► main (dev) ──► staging ──► prod
              │              │           │
              ▼              ▼           ▼
           Dev Env      Staging Env   Prod Env
```

### Workflow
1. Develop on feature branches
2. Merge to `main` → deploys to **Development**
3. Merge `main` to `staging` → deploys to **Staging**
4. Merge `staging` to `prod` → deploys to **Production** (with approval)

## Resource Naming Convention

**All infrastructure resources must include environment in the name.**

### Pattern
```
{environment}-{project}-{resource-type}
```

### Examples
| Resource Type | Dev | Staging | Production |
|--------------|-----|---------|------------|
| DynamoDB Table | `dev-myapp-main` | `staging-myapp-main` | `prod-myapp-main` |
| Lambda Function | `dev-myapp-api` | `staging-myapp-api` | `prod-myapp-api` |
| S3 Bucket | `dev-myapp-uploads` | `staging-myapp-uploads` | `prod-myapp-uploads` |
| API Gateway | `dev-myapp-rest-api` | `staging-myapp-rest-api` | `prod-myapp-rest-api` |
| Cognito Pool | `dev-myapp-users` | `staging-myapp-users` | `prod-myapp-users` |
| SQS Queue | `dev-myapp-worker` | `staging-myapp-worker` | `prod-myapp-worker` |
| CloudFront | `dev-myapp-cdn` | `staging-myapp-cdn` | `prod-myapp-cdn` |

## Environment Configuration

### Terraform Variables
```hcl
# environments/dev.tfvars
environment = "dev"
project_name = "myapp"

# Sizing (smaller for dev)
lambda_memory = 256
lambda_timeout = 30
dynamodb_billing_mode = "PAY_PER_REQUEST"

# Feature flags
enable_detailed_logging = true
enable_xray_tracing = false
```

```hcl
# environments/staging.tfvars
environment = "staging"
project_name = "myapp"

lambda_memory = 512
lambda_timeout = 30
dynamodb_billing_mode = "PAY_PER_REQUEST"

enable_detailed_logging = true
enable_xray_tracing = true
```

```hcl
# environments/prod.tfvars
environment = "prod"
project_name = "myapp"

lambda_memory = 1024
lambda_timeout = 30
dynamodb_billing_mode = "PROVISIONED"
dynamodb_read_capacity = 10
dynamodb_write_capacity = 10

enable_detailed_logging = false
enable_xray_tracing = true
```

### Frontend Configuration
```typescript
// config.ts
interface EnvironmentConfig {
  apiBaseUrl: string;
  wsBaseUrl: string;
  cognitoUserPoolId: string;
  cognitoClientId: string;
}

const configs: Record<string, EnvironmentConfig> = {
  dev: {
    apiBaseUrl: 'https://api-dev.myapp.com',
    wsBaseUrl: 'wss://ws-dev.myapp.com',
    cognitoUserPoolId: 'us-east-1_DevPoolId',
    cognitoClientId: 'dev-client-id'
  },
  staging: {
    apiBaseUrl: 'https://api-staging.myapp.com',
    wsBaseUrl: 'wss://ws-staging.myapp.com',
    cognitoUserPoolId: 'us-east-1_StagingPoolId',
    cognitoClientId: 'staging-client-id'
  },
  prod: {
    apiBaseUrl: 'https://api.myapp.com',
    wsBaseUrl: 'wss://ws.myapp.com',
    cognitoUserPoolId: 'us-east-1_ProdPoolId',
    cognitoClientId: 'prod-client-id'
  }
};

export const config = configs[import.meta.env.VITE_ENVIRONMENT || 'dev'];
```

### Backend Environment Variables
```python
import os

ENVIRONMENT = os.environ.get("ENVIRONMENT", "dev")
TABLE_NAME = os.environ["TABLE_NAME"]  # Set by Terraform: {env}-{project}-main
```

## CI/CD Integration

### Branch Rules
```yaml
# .gitlab-ci.yml
.rules-dev:
  rules:
    - if: $CI_COMMIT_BRANCH == "main"

.rules-staging:
  rules:
    - if: $CI_COMMIT_BRANCH == "staging"

.rules-prod:
  rules:
    - if: $CI_COMMIT_BRANCH == "prod"
      when: manual  # Require approval
```

### Environment-Specific Jobs
```yaml
deploy:dev:
  extends: .rules-dev
  variables:
    ENVIRONMENT: dev
  environment:
    name: development
    url: https://dev.myapp.com

deploy:staging:
  extends: .rules-staging
  variables:
    ENVIRONMENT: staging
  environment:
    name: staging
    url: https://staging.myapp.com

deploy:prod:
  extends: .rules-prod
  variables:
    ENVIRONMENT: prod
  environment:
    name: production
    url: https://myapp.com
```

## State Isolation

### Terraform State
Separate state file per environment:

```hcl
terraform {
  backend "s3" {
    bucket = "company-terraform-state"
    key    = "projects/myapp/${var.environment}/terraform.tfstate"
    region = "us-east-1"
  }
}
```

### State File Paths
```
s3://company-terraform-state/
├── projects/myapp/dev/terraform.tfstate
├── projects/myapp/staging/terraform.tfstate
└── projects/myapp/prod/terraform.tfstate
```

## AWS Account Strategy

### Single Account (Simple)
All environments in one AWS account, isolated by naming:
```
dev-myapp-*
staging-myapp-*
prod-myapp-*
```

### Multi-Account (Recommended for Production)
| Account | Purpose | Environments |
|---------|---------|--------------|
| Development | Dev/test workloads | dev |
| Staging | Pre-prod validation | staging |
| Production | Customer-facing | prod |

## Promotion Process

### Dev → Staging
```bash
# Create merge request from main to staging
git checkout staging
git merge main
git push origin staging
# Pipeline runs automatically
```

### Staging → Production
```bash
# Create merge/pull request from staging to prod
git checkout prod
git merge staging
git push origin prod
# Pipeline requires manual approval (GitLab) or environment protection rule (GitHub)
```

## Environment Parity

Maintain consistency across environments:

| Aspect | Consistency |
|--------|-------------|
| Infrastructure | Same Terraform modules, different variables |
| Code | Same artifacts deployed to all environments |
| Data schema | Same DynamoDB structure |
| APIs | Same endpoints, different base URLs |
| Configuration | Environment-specific via variables |

### What Differs
- Resource sizing (memory, capacity)
- Logging verbosity
- Domain names / URLs
- Cognito pools (separate user bases)
- API keys / secrets

## Rollback Strategy

### Infrastructure
```bash
# Revert to previous Terraform state
terraform plan -target=aws_lambda_function.api -var-file=environments/prod.tfvars
terraform apply
```

### Application
```bash
# Revert branch merge
git revert <merge-commit>
git push origin prod
# Pipeline redeploys previous version
```

### Database
- DynamoDB: Enable Point-in-Time Recovery
- Restore to timestamp before bad deployment

## Best Practices

### Do
- Always include environment in resource names
- Use identical Terraform modules across environments
- Require approval for production deployments
- Test in staging before promoting to production
- Keep environment configurations in version control

### Don't
- Share resources between environments
- Skip staging for "urgent" fixes
- Hardcode environment-specific values in code
- Allow direct commits to staging or prod branches
- Reuse Cognito user pools across environments
