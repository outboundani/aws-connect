---
description: Observability standards covering structured logging, CloudWatch metrics/alarms, X-Ray tracing, and dashboards
tags: [observability, logging, cloudwatch, xray, monitoring, alarms]
globs: ["rest-*/**/*.py", "wss-*/**/*.py", "workflow-*/**/*.py", "agent-*/**/*.py", "infra-*/**/*.tf"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Observability & Logging

## Overview

Every deployed component must produce structured logs, emit custom metrics, and participate in distributed traces. Observability is not an afterthought -- it is part of the definition of done for every feature.

## Structured Logging

### Python (Lambda)

Use the standard `logging` module with JSON formatting. Every log entry must include correlation fields.

```python
import json
import logging
import os

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))


class JsonFormatter(logging.Formatter):
    def format(self, record):
        log_entry = {
            "timestamp": self.formatTime(record),
            "level": record.levelname,
            "message": record.getMessage(),
            "logger": record.name,
        }
        if hasattr(record, "extra"):
            log_entry.update(record.extra)
        if record.exc_info:
            log_entry["exception"] = self.formatException(record.exc_info)
        return json.dumps(log_entry)
```

### Required Context Fields

Every log entry from a Lambda handler must include:

| Field | Source | Example |
|-------|--------|---------|
| `request_id` | `context.aws_request_id` | `"abc-123-def"` |
| `user_id` | Decoded from JWT or event | `"user_42"` |
| `tenant_id` | URL path or JWT claim | `"tenant_acme"` |
| `component` | Environment variable `COMPONENT_NAME` | `"rest-forms"` |
| `handler` | Environment variable `HANDLER_NAME` | `"forms_list"` |
| `environment` | Environment variable `ENVIRONMENT` | `"dev"` |

### Log Levels

| Level | Use For | Example |
|-------|---------|---------|
| `DEBUG` | Diagnostic detail, variable dumps (disabled in prod) | `"DynamoDB query params: ..."` |
| `INFO` | Normal operations, request start/end | `"Processing form upload"` |
| `WARNING` | Recoverable issues, degraded behavior | `"Retry 2/3 for DynamoDB write"` |
| `ERROR` | Failures that affect the current request | `"Failed to process form: ..."` |
| `CRITICAL` | System-level failures | `"DynamoDB table unreachable"` |

### Rules

- Never log secrets, tokens, passwords, or PII
- Always use `logger.exception()` for caught exceptions (includes traceback automatically)
- Log at `INFO` at the start and end of every handler invocation with elapsed time
- Set `LOG_LEVEL` via environment variable per component; default to `INFO`

### TypeScript (Frontend)

Use `console.error` and `console.warn` only. Do not log sensitive data. Integrate with an error tracking service (e.g., Sentry) for production.

## CloudWatch Metrics

### Custom Metrics

Emit custom metrics using the CloudWatch Embedded Metric Format (EMF) for zero-cost metric ingestion from Lambda:

```python
import json
import sys


def emit_metric(namespace: str, metric_name: str, value: float, unit: str = "Count", dimensions: dict = None):
    metric = {
        "_aws": {
            "Timestamp": int(__import__("time").time() * 1000),
            "CloudWatchMetrics": [{
                "Namespace": namespace,
                "Dimensions": [list((dimensions or {}).keys())],
                "Metrics": [{"Name": metric_name, "Unit": unit}],
            }],
        },
        metric_name: value,
    }
    if dimensions:
        metric.update(dimensions)
    print(json.dumps(metric), file=sys.stdout)
```

### Standard Metrics per Component Type

| Component Type | Metrics |
|---------------|---------|
| `rest-*` | `RequestCount`, `ErrorCount`, `Latency`, `4xxCount`, `5xxCount` |
| `wss-*` | `ConnectionCount`, `MessageCount`, `ErrorCount` |
| `workflow-*` | `ItemsProcessed`, `ItemsFailed`, `ProcessingTime`, `DLQCount` |
| `infra-*` | DynamoDB `ConsumedReadCapacity`, `ConsumedWriteCapacity`, `ThrottleCount` |

### Metric Dimensions

Always include `Environment`, `Component`, and `Handler` as dimensions so you can filter by any combination.

## CloudWatch Alarms

### Required Alarms

Every production deployment must have alarms for:

| Alarm | Condition | Action |
|-------|-----------|--------|
| Lambda errors | `Errors > 0` for 5 min | SNS → team notification |
| Lambda duration | `Duration > 80%` of timeout for 5 min | SNS → team notification |
| API Gateway 5xx | `5XXError > 1%` of requests for 5 min | SNS → team notification |
| DLQ depth | `ApproximateNumberOfMessagesVisible > 0` | SNS → team notification |
| DynamoDB throttles | `ThrottledRequests > 0` for 5 min | SNS → team notification |

### Terraform Pattern

```hcl
resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  alarm_name          = "${var.environment}-${var.project}-${var.component}-errors"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0

  dimensions = {
    FunctionName = aws_lambda_function.this.function_name
  }

  alarm_actions = [var.alarm_sns_topic_arn]
  ok_actions    = [var.alarm_sns_topic_arn]
}
```

## X-Ray Tracing

### Enable Tracing

Enable active tracing on all Lambda functions and API Gateway stages:

```hcl
resource "aws_lambda_function" "this" {
  # ...
  tracing_config {
    mode = "Active"
  }
}

resource "aws_api_gateway_stage" "this" {
  # ...
  xray_tracing_enabled = true
}
```

### Python Integration

```python
from aws_xray_sdk.core import xray_recorder, patch_all

patch_all()
```

Call `patch_all()` once at module level. This instruments boto3, requests, and other libraries automatically. Add subsegments for custom operations:

```python
with xray_recorder.in_subsegment("process_form") as subsegment:
    subsegment.put_annotation("form_id", form_id)
    subsegment.put_metadata("input_size", len(body))
    result = process_form(body)
```

### Annotations vs. Metadata

| Type | Searchable | Use For |
|------|------------|---------|
| Annotations | Yes (indexed) | IDs, status codes, tenant IDs -- things you filter by |
| Metadata | No | Request/response bodies, debug info -- things you inspect |

## CloudWatch Dashboards

### Per-Environment Dashboard

Create a CloudWatch dashboard per environment with these widgets:

1. **API Health**: 4xx/5xx rates, latency p50/p90/p99
2. **Lambda Invocations**: invocation count, error count, duration
3. **DynamoDB**: consumed capacity, throttles, latency
4. **SQS**: messages visible, messages in flight, DLQ depth
5. **CloudFront**: requests, error rate, cache hit ratio

### Terraform

```hcl
resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = "${var.environment}-${var.project}"
  dashboard_body = templatefile("${path.module}/dashboard.json.tpl", {
    environment = var.environment
    project     = var.project
    region      = var.region
  })
}
```

## Log Retention

| Environment | Retention |
|-------------|-----------|
| `dev` | 7 days |
| `staging` | 30 days |
| `prod` | 90 days (or per compliance requirement) |

Set via Terraform:

```hcl
resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.function_name}"
  retention_in_days = var.log_retention_days
}
```

## Best Practices

### Do
- Use structured JSON logging everywhere
- Include correlation IDs (request_id, tenant_id) in every log line
- Use CloudWatch Embedded Metric Format instead of `PutMetricData` API calls
- Enable X-Ray active tracing on all Lambda functions and API Gateway stages
- Set alarms before the first production deploy, not after the first incident
- Use log retention policies to control cost

### Don't
- Log request/response bodies in production (PII risk, cost)
- Use `print()` for logging (no level control, no structured format)
- Create alarms without an action (SNS topic) -- silent alarms are useless
- Set `LOG_LEVEL=DEBUG` in production permanently
- Rely on CloudWatch Logs Insights as your only debugging tool -- use X-Ray traces for latency analysis
