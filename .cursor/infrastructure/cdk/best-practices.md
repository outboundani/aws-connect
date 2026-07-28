---
description: AWS CDK best practices with TypeScript, construct patterns, stack organization, and deployment conventions
tags: [cdk, infrastructure, aws, iac, typescript]
globs: ["infra-*/**/*.ts", "infra-*/cdk.json", "infra-*/bin/*.ts", "infra-*/lib/**/*.ts"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# AWS CDK Infrastructure as Code

## Overview

AWS CDK (Cloud Development Kit) defines infrastructure using TypeScript. Each `infra-*` component in the monorepo (see `rules/base/monorepo-structure.md`) contains CDK stacks, constructs, and environment-specific configuration. CDK synthesizes to CloudFormation and deploys via `cdk deploy`.

## Core Principles

| Principle | Description |
|-----------|-------------|
| Everything as code | No manual AWS console changes |
| Construct composition | Build reusable L3 constructs for common patterns |
| Environment isolation | Separate stacks per environment with distinct configuration |
| Resource naming | `{environment}-{project}-{resource}` on all resources |
| Type safety | Full TypeScript with strict mode -- no `any` |
| Partner attribution | Every taggable resource carries `aws-apn-id` (see [Default tags (AWS Partner Network)](#default-tags-aws-partner-network)) |

## Project Structure

Infrastructure components follow the monorepo convention with `infra-` prefix:

```
infra-core/
├── bin/
│   └── app.ts                     # CDK app entry point
├── lib/
│   ├── stacks/
│   │   ├── foundation-stack.ts    # VPC, Cognito, shared resources
│   │   ├── database-stack.ts      # DynamoDB tables
│   │   ├── api-stack.ts           # API Gateway, Lambda definitions
│   │   └── frontend-stack.ts      # S3, CloudFront
│   ├── constructs/
│   │   ├── lambda-function.ts     # Reusable Lambda construct
│   │   ├── http-api.ts             # API Gateway HTTP API construct (preferred)
│   │   ├── rest-api.ts            # API Gateway REST construct (when HTTP API features are insufficient)
│   │   ├── websocket-api.ts       # API Gateway WebSocket construct
│   │   ├── dynamodb-table.ts      # DynamoDB single-table construct
│   │   ├── s3-bucket.ts           # Encrypted bucket construct
│   │   ├── sqs-queue.ts           # Queue with DLQ construct
│   │   └── cloudfront-spa.ts      # SPA distribution construct
│   └── config/
│       ├── environments.ts        # Environment-specific config
│       └── naming.ts              # Resource naming helpers
├── test/
│   ├── stacks/
│   │   └── foundation-stack.test.ts
│   └── constructs/
│       └── lambda-function.test.ts
├── cdk.json
├── tsconfig.json
├── package.json
└── README.md

infra-monitoring/                  # Optional: separate monitoring stack
├── bin/
│   └── app.ts
├── lib/
│   ├── stacks/
│   │   └── observability-stack.ts
│   └── constructs/
├── cdk.json
└── README.md
```

For small projects, a single `infra-core` component is sufficient. Split into `infra-core`, `infra-monitoring`, `infra-cicd` as complexity grows.

## Default tags (AWS Partner Network)

Tag all **taggable** AWS resources created by CDK so partner-attributed usage is visible in AWS. Use one **app-level** tag; do not vary the value by environment (`dev` / `staging` / `prod`) -- it identifies the partner engagement, not the deployment stage.

| Key | Value |
|-----|-------|
| `aws-apn-id` | `pc:4clxv3gtkl5hkeppjsamdk6ee` |

Apply immediately after `new App()`:

```typescript
import { App, Tags } from "aws-cdk-lib";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
```

CDK propagates this to constructs that map to taggable CloudFormation resources.

### Caveats

- **Amazon Bedrock** — PRM attribution requires tagged **application inference profiles**, not foundation models or system-defined profiles. App-level `Tags.of(app)` alone is not sufficient; create profiles explicitly and tag `aws-apn-id` on each. See [Bedrock model access](../../cloud/aws/bedrock/model-access.md).
- **Untaggable types / L1 / nested tags** — Not every resource supports top-level `Tags`; some need tags on a **nested** property or only exist as **L1 `Cfn*`** constructs. App-level tags may not apply until you set tags explicitly or use an **Aspect**.
- **Imported or looked-up resources** — Data from **`fromLookup`**, cross-stack imports of external IDs, or anything **not created** in the stack will not get `aws-apn-id` from `Tags.of(app)`.
- **Duplicate key** — Do not set **`aws-apn-id`** again to a different value on scopes or constructs; keep a **single** app-level value.
- **CDK bootstrap stack** — Toolkit/bootstrap resources (e.g. asset buckets) live **outside** your `App`; they are **not** covered by `bin/app.ts` tagging.
- **Account limits and org policy** — Per-resource **tag count** limits and **SCPs / tag policies** still apply; ensure `aws-apn-id` is allowed.
- **Tests** — Snapshot tests should use the **same** `Tags.of(app).add(...)` as production so templates stay comparable to `cdk synth` from `bin/app.ts`.

## CDK App Entry Point

The `bin/app.ts` file instantiates stacks with environment-specific configuration. Register [APN default tags](#default-tags-aws-partner-network) on the `App` before defining stacks.

```typescript
import { App, Tags } from "aws-cdk-lib";
import { FoundationStack } from "../lib/stacks/foundation-stack";
import { DatabaseStack } from "../lib/stacks/database-stack";
import { ApiStack } from "../lib/stacks/api-stack";
import { FrontendStack } from "../lib/stacks/frontend-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");

const envName = app.node.tryGetContext("environment") ?? "dev";
const config = getEnvironmentConfig(envName);

const foundation = new FoundationStack(app, `${config.prefix}-foundation`, {
  env: config.awsEnv,
  config,
});

const database = new DatabaseStack(app, `${config.prefix}-database`, {
  env: config.awsEnv,
  config,
});

const api = new ApiStack(app, `${config.prefix}-api`, {
  env: config.awsEnv,
  config,
  table: database.table,
  userPool: foundation.userPool,
});

new FrontendStack(app, `${config.prefix}-frontend`, {
  env: config.awsEnv,
  config,
  api: api.restApi,
  websocketApi: api.websocketApi,
  userPool: foundation.userPool,
});
```

## Environment Configuration

Centralize environment-specific values in a typed config object:

```typescript
// lib/config/environments.ts
import { Environment } from "aws-cdk-lib";

export interface EnvironmentConfig {
  envName: string;
  projectName: string;
  prefix: string;
  awsEnv: Environment;
  logRetentionDays: number;
  lambdaMemoryMb: number;
  enableXray: boolean;
  alarmSnsEmail?: string;
}

const configs: Record<string, EnvironmentConfig> = {
  dev: {
    envName: "dev",
    projectName: "myapp",
    prefix: "dev-myapp",
    awsEnv: { account: "111111111111", region: "us-east-1" },
    logRetentionDays: 7,
    lambdaMemoryMb: 256,
    enableXray: true,
  },
  staging: {
    envName: "staging",
    projectName: "myapp",
    prefix: "staging-myapp",
    awsEnv: { account: "222222222222", region: "us-east-1" },
    logRetentionDays: 30,
    lambdaMemoryMb: 512,
    enableXray: true,
  },
  prod: {
    envName: "prod",
    projectName: "myapp",
    prefix: "prod-myapp",
    awsEnv: { account: "333333333333", region: "us-east-1" },
    logRetentionDays: 90,
    lambdaMemoryMb: 512,
    enableXray: true,
    alarmSnsEmail: "ops@example.com",
  },
};

export function getEnvironmentConfig(envName: string): EnvironmentConfig {
  const config = configs[envName];
  if (!config) {
    throw new Error(`Unknown environment: ${envName}. Valid: ${Object.keys(configs).join(", ")}`);
  }
  return config;
}
```

## Resource Naming

Follow the same convention as Terraform (see `rules/base/multi-environment-deployment.md`):

```typescript
// lib/config/naming.ts
import { EnvironmentConfig } from "./environments";

export function resourceName(config: EnvironmentConfig, resource: string): string {
  return `${config.prefix}-${resource}`;
}

export function ssmParamPath(config: EnvironmentConfig, key: string): string {
  return `/${config.envName}/${config.projectName}/${key}`;
}
```

Usage: `resourceName(config, "rest-forms-list")` → `dev-myapp-rest-forms-list`

## Construct Patterns

### L3 Construct: Lambda Function

Wrap the L2 `lambda.Function` with project conventions baked in:

```typescript
import { Construct } from "constructs";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { EnvironmentConfig } from "../config/environments";
import { resourceName } from "../config/naming";

export interface LambdaFunctionProps {
  config: EnvironmentConfig;
  handlerName: string;
  componentType: string;
  codePath: string;
  handler?: string;
  runtime?: lambda.Runtime;
  timeout?: Duration;
  memorySize?: number;
  environment?: Record<string, string>;
}

export class LambdaFunction extends Construct {
  public readonly function: lambda.Function;

  constructor(scope: Construct, id: string, props: LambdaFunctionProps) {
    super(scope, id);

    const funcName = resourceName(props.config, `${props.componentType}-${props.handlerName}`);

    const logGroup = new logs.LogGroup(this, "LogGroup", {
      logGroupName: `/aws/lambda/${funcName}`,
      retention: props.config.logRetentionDays,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.function = new lambda.Function(this, "Function", {
      functionName: funcName,
      runtime: props.runtime ?? lambda.Runtime.PYTHON_3_12,
      handler: props.handler ?? "handler.handler",
      code: lambda.Code.fromAsset(props.codePath),
      timeout: props.timeout ?? Duration.seconds(30),
      memorySize: props.memorySize ?? props.config.lambdaMemoryMb,
      tracing: props.config.enableXray ? lambda.Tracing.ACTIVE : lambda.Tracing.DISABLED,
      environment: {
        ENVIRONMENT: props.config.envName,
        PROJECT_NAME: props.config.projectName,
        COMPONENT_NAME: `${props.componentType}-${props.handlerName}`,
        LOG_LEVEL: props.config.envName === "prod" ? "INFO" : "DEBUG",
        ...props.environment,
      },
      logGroup,
    });
  }
}
```

### L3 Construct: DynamoDB Single Table

```typescript
import { Construct } from "constructs";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { RemovalPolicy } from "aws-cdk-lib";
import { EnvironmentConfig } from "../config/environments";
import { resourceName } from "../config/naming";

export interface SingleTableProps {
  config: EnvironmentConfig;
  tableSuffix?: string;
}

export class SingleTable extends Construct {
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: SingleTableProps) {
    super(scope, id);

    this.table = new dynamodb.Table(this, "Table", {
      tableName: resourceName(props.config, props.tableSuffix ?? "main"),
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      removalPolicy: props.config.envName === "prod"
        ? RemovalPolicy.RETAIN
        : RemovalPolicy.DESTROY,
      timeToLiveAttribute: "ttl",
    });

    this.table.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }
}
```

### Construct Guidelines

| Level | What It Is | When to Use |
|-------|-----------|-------------|
| L1 | CloudFormation resource (`CfnXxx`) | Avoid unless CDK has no L2 |
| L2 | AWS construct (`lambda.Function`) | Direct use for one-off resources |
| L3 | Your custom construct | Any pattern used by 2+ stacks |

Rules:
- Every L3 construct takes `EnvironmentConfig` as a prop for naming and env-specific behavior
- Constructs must not hardcode account IDs, regions, or resource names
- Constructs expose the underlying L2 resource via a public `readonly` property for cross-stack references
- Keep constructs in `lib/constructs/`, one file per construct

## Stack Design

### Stack Boundaries

Split stacks along deployment and ownership boundaries:

| Stack | Contents | Depends On |
|-------|----------|-----------|
| `foundation` | VPC, Cognito User Pool, SSM parameters | Nothing |
| `database` | DynamoDB tables | Nothing |
| `api` | API Gateway, Lambda functions, IAM roles | `foundation`, `database` |
| `frontend` | S3 bucket, CloudFront distribution | `foundation`, `api` |
| `monitoring` | CloudWatch dashboards, alarms, SNS topics | All of the above |

### Cross-Stack References

Pass resources between stacks via construct properties, not `CfnOutput` / `Fn::ImportValue`:

```typescript
const api = new ApiStack(app, "api", {
  table: database.table,       // Direct reference
  userPool: foundation.userPool,
});
```

CDK generates CloudFormation exports automatically when needed. Avoid manual `CfnOutput` exports unless consumed outside CDK.

### Stack Naming

```
{environment}-{project}-{stackName}
```

Example: `dev-myapp-foundation`, `prod-myapp-api`

## SSM Parameter Store

Write runtime configuration to SSM so that Lambda functions and CI/CD pipelines can discover resources:

```typescript
import * as ssm from "aws-cdk-lib/aws-ssm";

new ssm.StringParameter(this, "TableNameParam", {
  parameterName: ssmParamPath(config, "dynamodb/table-name"),
  stringValue: table.tableName,
});

new ssm.StringParameter(this, "UserPoolIdParam", {
  parameterName: ssmParamPath(config, "cognito/user-pool-id"),
  stringValue: userPool.userPoolId,
});
```

Lambda functions read these at cold start via `os.environ` (set as environment variables in the construct) or via the SSM SDK for values that change infrequently.

## Testing

### Snapshot Tests

Verify that synthesized CloudFormation hasn't changed unexpectedly:

```typescript
import { App, Tags } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { FoundationStack } from "../../lib/stacks/foundation-stack";
import { getEnvironmentConfig } from "../../lib/config/environments";

test("foundation stack matches snapshot", () => {
  const app = new App();
  Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");
  const config = getEnvironmentConfig("dev");
  const stack = new FoundationStack(app, "test-foundation", {
    env: config.awsEnv,
    config,
  });
  const template = Template.fromStack(stack);
  expect(template.toJSON()).toMatchSnapshot();
});
```

### Fine-Grained Assertions

Test that critical resources exist with expected properties:

```typescript
test("creates DynamoDB table with PITR enabled", () => {
  const template = Template.fromStack(stack);
  template.hasResourceProperties("AWS::DynamoDB::Table", {
    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    BillingMode: "PAY_PER_REQUEST",
  });
});

test("Lambda functions have X-Ray tracing", () => {
  const template = Template.fromStack(stack);
  template.allResourcesProperties("AWS::Lambda::Function", {
    TracingConfig: { Mode: "Active" },
  });
});
```

### What to Test

| Test Type | Scope | Example |
|-----------|-------|---------|
| Snapshot | Full stack | "Stack hasn't changed unexpectedly" |
| Fine-grained | Critical resources | "Table has PITR", "Lambda has tracing" |
| Validation | Config / naming | "Resource names follow convention" |

Run tests with `npx jest` from the `infra-*` component directory.

## CI/CD Integration

### GitHub Actions

CDK deploys fit into the same reusable workflow pattern as Terraform (see `rules/cicd/github-actions/pipeline.md`). Replace `terraform plan/apply` with `cdk diff/deploy`:

```yaml
- name: CDK Diff
  working-directory: ${{ matrix.component }}
  run: npx cdk diff --context environment=${{ inputs.environment }} --all

- name: CDK Deploy
  working-directory: ${{ matrix.component }}
  run: npx cdk deploy --context environment=${{ inputs.environment }} --all --require-approval never
```

### Deploy Order

Deploy stacks in dependency order. CDK handles intra-app ordering automatically, but if you split across multiple `infra-*` components, deploy `infra-core` before `infra-monitoring`:

```
infra-core (cdk deploy --all) → infra-monitoring (cdk deploy --all)
```

### cdk.json

```json
{
  "app": "npx ts-node bin/app.ts",
  "context": {
    "@aws-cdk/aws-lambda:recognizeLayerVersion": true,
    "@aws-cdk/core:stackRelativeExports": true
  }
}
```

## Lambda Code Packaging

### Bundled in CDK

For Python Lambdas with dependencies, use `lambda.Code.fromAsset` with a bundling option or pre-package in CI:

```typescript
code: lambda.Code.fromAsset("../rest-forms/handlers/forms_list", {
  bundling: {
    image: lambda.Runtime.PYTHON_3_12.bundlingImage,
    command: [
      "bash", "-c",
      "pip install -r requirements.txt -t /asset-output && cp -r . /asset-output",
    ],
  },
}),
```

### Pre-packaged in CI

Alternatively, CI builds the zip (same as Terraform pattern) and CDK references the artifact:

```typescript
code: lambda.Code.fromAsset(`../rest-forms/handlers/forms_list/dist`),
```

This approach is faster for large dependency trees and avoids Docker-in-Docker issues.

## Aspects

Use CDK Aspects for cross-cutting policy enforcement:

```typescript
import { IAspect, Annotations } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { IConstruct } from "constructs";

class LambdaTracingAspect implements IAspect {
  visit(node: IConstruct): void {
    if (node instanceof lambda.Function) {
      if (node.node.tryGetContext("enableXray") !== false) {
        const cfn = node.node.defaultChild as lambda.CfnFunction;
        if (!cfn.tracingConfig) {
          Annotations.of(node).addWarning("Lambda function missing X-Ray tracing");
        }
      }
    }
  }
}
```

Apply aspects at the app level to enforce rules without modifying individual constructs. If `cdk synth` or review shows resources missing `aws-apn-id`, add an aspect that applies the same tag defined in [Default tags (AWS Partner Network)](#default-tags-aws-partner-network).

## Removal Policies

| Resource | Dev/Staging | Prod |
|----------|-------------|------|
| DynamoDB tables | `DESTROY` | `RETAIN` |
| S3 buckets | `DESTROY` + `autoDeleteObjects` | `RETAIN` |
| CloudWatch log groups | `DESTROY` | `RETAIN` |
| Cognito User Pools | `DESTROY` | `RETAIN` |

Set via the `EnvironmentConfig`:

```typescript
removalPolicy: config.envName === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
```

## Best Practices

### Do
- Use TypeScript with `strict: true` for all CDK code
- Apply `aws-apn-id` = `pc:4clxv3gtkl5hkeppjsamdk6ee` at app scope (`Tags.of(app).add(...)`) in every `infra-*` CDK app so taggable resources match [Default tags (AWS Partner Network)](#default-tags-aws-partner-network)
- Build reusable L3 constructs for patterns used across stacks
- Pass environment config via typed props, never hardcode
- Write snapshot tests for every stack
- Use Aspects for cross-cutting enforcement (tracing, tagging, naming)
- Store resource identifiers in SSM Parameter Store
- Use `cdk diff` in CI before `cdk deploy` to preview changes
- Follow the same `{env}-{project}-{resource}` naming as Terraform projects

### Don't
- Use L1 constructs (`Cfn*`) when an L2 exists
- Put all resources in a single stack (CloudFormation has a 500-resource limit)
- Use `CfnOutput` / `Fn::ImportValue` for cross-stack refs within the same app (let CDK manage it)
- Hardcode account IDs or regions in stack code (use `EnvironmentConfig`)
- Skip `cdk synth` in CI -- it catches type errors and misconfigurations before deploy
- Use `--force` on `cdk deploy` in production
- Mix CDK and raw CloudFormation templates in the same stack

## CDK vs. Terraform

Both are first-class IaC tools in this knowledge base. Choose based on project needs:

| Factor | CDK | Terraform |
|--------|-----|-----------|
| Language | TypeScript (same as frontend) | HCL |
| State | CloudFormation-managed | S3 + DynamoDB lock |
| Drift detection | CloudFormation drift detection | `terraform plan` |
| Multi-cloud | AWS only | Multi-cloud |
| Ecosystem | AWS Construct Hub | Terraform Registry |
| Team familiarity | Good fit if team is TypeScript-heavy | Good fit if team knows HCL |

Both follow the same monorepo convention (`infra-*`), the same naming pattern (`{env}-{project}-{resource}`), and the same CI/CD integration model. The choice does not affect other rules in this knowledge base.
