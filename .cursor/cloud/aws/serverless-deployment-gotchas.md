---

## description: Common deployment pitfalls for serverless stacks — CloudFront, Step Functions, API Gateway Lambda permissions, and frontend/backend contract drift
tags: [aws, serverless, cloudfront, step-functions, api-gateway, deployment, terraform]
globs: ["infra-*/**/*.tf", "**/*.tsx", "**/api.ts", "**/handler.py"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false

# Serverless Deployment Gotchas

Lessons learned from real deployments — issues that pass `terraform validate` and even `terraform plan` but fail on `apply` or at runtime.

## CloudFront: Never Hardcode AWS-Managed Policy IDs

### The Problem

AWS-managed CloudFront policies (cache, origin request, response headers) have UUIDs that can change between regions or over time. Hardcoding them causes:

```
NoSuchOriginRequestPolicy: The origin request policy does not exist.
```

### The Fix

Always use a `data` source to look up managed policies by name:

```hcl
data "aws_cloudfront_cache_policy" "caching_optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

resource "aws_cloudfront_distribution" "spa" {
  # ...
  default_cache_behavior {
    cache_policy_id          = data.aws_cloudfront_cache_policy.caching_optimized.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
  }
}
```

### Common Managed Policy Names


| Type             | Name                                |
| ---------------- | ----------------------------------- |
| Cache            | `Managed-CachingOptimized`          |
| Cache            | `Managed-CachingDisabled`           |
| Origin Request   | `Managed-AllViewerExceptHostHeader` |
| Origin Request   | `Managed-AllViewer`                 |
| Origin Request   | `Managed-CORS-S3Origin`             |
| Response Headers | `Managed-SecurityHeadersPolicy`     |


## Step Functions: Map State Schema Restrictions

### The Problem

Step Functions ASL (Amazon States Language) has strict schema validation. Fields that exist in the documentation or SDK may be rejected by the service:

```
SCHEMA_VALIDATION_FAILED: Field 'MaxItems' is not supported
```

### Rules

1. `**MaxItems` is not supported** in Map states — control throughput with `MaxConcurrency` instead
2. Always add `TimeoutSeconds` to state machines and individual Task states to prevent runaway executions
3. Validate ASL definitions locally with `aws stepfunctions validate-state-machine-definition` before deploying

### Safe Map State Pattern

```json
{
  "Type": "Map",
  "InputPath": "$.items",
  "MaxConcurrency": 10,
  "ItemProcessor": {
    "ProcessorConfig": { "Mode": "INLINE" },
    "StartAt": "InvokeWorker",
    "States": {
      "InvokeWorker": {
        "Type": "Task",
        "Resource": "arn:aws:states:::lambda:invoke",
        "TimeoutSeconds": 120,
        "End": true
      }
    }
  },
  "End": true
}
```

### Cost / Runaway Protection


| Guard            | Where                   | Default       |
| ---------------- | ----------------------- | ------------- |
| `TimeoutSeconds` | Top-level state machine | 1800 (30 min) |
| `TimeoutSeconds` | Individual Task states  | 120 (2 min)   |
| `MaxConcurrency` | Map states              | 10            |


## API Gateway Lambda Permissions: `statement_id` Sanitization

### The Problem

When using `for_each` to create `aws_lambda_permission` resources for API Gateway routes, the `statement_id` must match the regex `[a-zA-Z0-9_-]+`. Route keys like `GET /api/health` contain spaces and slashes, causing:

```
Error: invalid value for statement_id
```

### The Fix

Sanitize the key with chained `replace()` calls. **Do not use `regexreplace()`** — it requires the Terraform `regex` provider and may not be available in all versions:

```hcl
resource "aws_lambda_permission" "apigw" {
  for_each = var.routes

  statement_id  = replace(replace(replace(each.key, " ", "-"), "/", "_"), ".", "-")
  action        = "lambda:InvokeFunction"
  function_name = each.value.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*"
}
```

### Also Applies To

- `aws_lambda_permission` for S3 event notifications
- `aws_lambda_permission` for SNS/SQS triggers
- Any resource where Terraform derives a name from a key that may contain special characters

## Frontend / Backend Contract Drift

### The Problem

When building a fullstack app, the frontend types and API client are written against an assumed backend contract. After backend implementation, the actual response shapes diverge. Common symptoms:

- `r.forEach is not a function` — frontend expected an array, backend returned an object
- `undefined` fields — frontend reads `case.id` but backend returns `case.case_id`
- 400/422 errors — frontend sends `count_per_category` but backend expects `count`

These only surface at runtime, not at build time.

### Prevention Rules

1. **Define the contract first** — write a shared types file or OpenAPI spec before implementing either side
2. **Use transform layers** in the API client — never pass raw backend responses directly to components:

```typescript
function mapBackendCase(raw: Record<string, unknown>): EvalCase {
  return {
    id: (raw.case_id ?? raw.id) as string,
    name: raw.name as string,
    // ... explicit mapping
  };
}
```

1. **Add response shape assertions in dev** — validate that responses match expected interfaces:

```typescript
if (import.meta.env.DEV) {
  const keys = Object.keys(response);
  if (!keys.includes('items')) {
    console.warn('API response missing expected "items" field:', response);
  }
}
```

1. **Test API endpoints independently** before wiring up the frontend — use `curl` or a smoke test script against the deployed backend

### Common Mismatches


| Symptom                      | Cause                                                       | Fix                                                                  |
| ---------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| `.forEach is not a function` | Backend returns `{ data: [...] }`, frontend expects `[...]` | Unwrap in API client transform                                       |
| `undefined` on object access | Field renamed between design and implementation             | Map in transform layer                                               |
| `400 Bad Request` on submit  | Request payload key names changed                           | Update API client payload                                            |
| Empty results                | Backend paginates, frontend doesn't pass `limit`            | Expose and pass pagination params                                    |
| CORS error on file download  | Frontend `fetch()` on presigned S3 URL triggers CORS        | Open presigned URLs with `window.open()` or `<a>` tag, not `fetch()` |


## Presigned URL Downloads: Avoid `fetch()`

### The Problem

When the backend generates a presigned S3 URL for file downloads, fetching it from the frontend with `fetch()` triggers a CORS preflight. S3 presigned URLs don't include CORS headers unless the bucket has an explicit CORS policy — and even then, the origin must match.

### The Fix

Return the presigned URL as a string in the API response and open it directly:

```typescript
// API client returns the URL string
async downloadReport(): Promise<string> {
  const res = await request<{ download_url: string }>('/report');
  return res.download_url;
}

// Component opens it directly — no CORS, no fetch
const handleDownload = async () => {
  const url = await api.downloadReport();
  window.open(url, '_blank', 'noopener,noreferrer');
};
```

This bypasses CORS entirely because `window.open()` is a navigation, not an XHR.

## GitHub Actions: Node.js Runtime Deprecation

### The Problem

GitHub periodically deprecates Node.js runtimes for Actions. When this happens, all workflows emit warnings and eventually fail:

```
Node.js 20 actions are deprecated. Actions will be forced to run with
Node.js 24 by default starting June 2nd, 2026.
```

### The Fix

Proactively opt into the new runtime in all workflow files:

```yaml
env:
  FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true
```

Set this at the top level of every workflow file (or in reusable/shared workflows) so all jobs inherit it. This forces third-party actions to use the new runtime immediately, flushing out compatibility issues before the hard cutover.

## Secrets Manager: `ignore_changes` for Seeded Values

### The Problem

When Terraform creates a `aws_secretsmanager_secret_version` with a default value (e.g., `CHANGE_ME`), the operator replaces it manually or via a script. On the next `terraform apply`, Terraform sees a drift and wants to revert to the default.

### The Fix

```hcl
resource "aws_secretsmanager_secret_version" "api_key" {
  secret_id     = aws_secretsmanager_secret.api_key.id
  secret_string = var.api_key_secret_value

  lifecycle {
    ignore_changes = [secret_string]
  }
}
```

This creates the secret on first deploy but never overwrites it afterward.

## Common Pitfalls Summary


| Issue                                  | Stage             | Fix                                                           |
| -------------------------------------- | ----------------- | ------------------------------------------------------------- |
| `NoSuchOriginRequestPolicy`            | `terraform apply` | Use `data` source lookup by name, not hardcoded UUID          |
| `SCHEMA_VALIDATION_FAILED: MaxItems`   | `terraform apply` | Remove `MaxItems` from Map states; use `MaxConcurrency`       |
| `invalid value for statement_id`       | `terraform apply` | Sanitize `for_each` keys with chained `replace()`             |
| Frontend crashes on API call           | Runtime           | Add transform layer in API client; test backend independently |
| CORS error on S3 presigned download    | Runtime           | Use `window.open()` instead of `fetch()`                      |
| Node.js deprecation warnings in CI     | CI                | Set `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true`                |
| Terraform reverts manually-set secrets | `terraform apply` | Use `lifecycle { ignore_changes }` on `secret_string`         |


