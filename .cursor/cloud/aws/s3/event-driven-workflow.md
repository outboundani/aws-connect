---
description: S3 event-driven workflow with EventBridge, SQS, worker Lambda, and DLQ processing
tags: [s3, eventbridge, sqs, lambda, workflow, serverless]
globs: ["workflow-*/handlers/**/*.py", "workflow-*/**/*.py"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Python S3 Workflow

## Overview
Event-driven workflow for processing files uploaded to S3. Uses EventBridge for triggering, SQS for reliable message delivery, and DLQ for failure handling.

## Architecture
```
S3 Bucket → EventBridge → Ingestion Lambda → SQS Queue → Worker Lambda
                                                  ↓ (3 failures)
                                            DLQ → DLQ Processor Lambda
```

## Components

| Component | Purpose |
|-----------|---------|
| S3 Bucket | Source bucket for file uploads |
| EventBridge Rule | Triggers on S3 `PutObject` events |
| Ingestion Lambda | Validates event, enqueues message to SQS |
| SQS Queue | Work queue with retry configuration |
| Worker Lambda | Processes files from queue |
| DLQ | Dead letter queue for failed messages |
| DLQ Processor Lambda | Handles failures (logging, notifications, status updates) |

## Project Structure

Each workflow component follows the monorepo convention (see `rules/base/monorepo-structure.md`):

```
workflow-etl/                      # Component at repo root
├── handlers/
│   ├── ingestion/
│   │   ├── handler.py
│   │   └── requirements.txt
│   ├── worker/
│   │   ├── handler.py
│   │   └── requirements.txt
│   └── dlq_processor/
│       ├── handler.py
│       └── requirements.txt
├── tests/
│   ├── test_ingestion.py
│   └── test_worker.py
├── requirements.txt
└── README.md
```

## S3 Bucket Configuration
- Enable EventBridge notifications on the bucket
- Configure lifecycle rules as needed for processed files

## EventBridge Rule
- **Event Pattern**: S3 `PutObject` events for the target bucket
- **Target**: Ingestion Lambda

```json
{
  "source": ["aws.s3"],
  "detail-type": ["Object Created"],
  "detail": {
    "bucket": {
      "name": ["${BUCKET_NAME}"]
    }
  }
}
```

## SQS Configuration

### Work Queue
- **Visibility Timeout**: 6x Lambda timeout (e.g., 180s for 30s Lambda)
- **Message Retention**: 4 days
- **Receive Wait Time**: 20 seconds (long polling)
- **Redrive Policy**: maxReceiveCount = 3, deadLetterTargetArn = DLQ ARN

### Dead Letter Queue
- **Message Retention**: 14 days
- **No redrive policy** (terminal queue)

## Ingestion Lambda

Triggered by EventBridge when files are uploaded to S3.

```python
import json
import logging
import os

import boto3

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

sqs = boto3.client("sqs")
QUEUE_URL = os.environ["QUEUE_URL"]


def handler(event: dict, context) -> dict:
    """Process S3 event from EventBridge and enqueue for processing."""
    logger.info("Received EventBridge event", extra={"event": event})
    
    detail = event.get("detail", {})
    bucket = detail.get("bucket", {}).get("name")
    key = detail.get("object", {}).get("key")
    
    if not bucket or not key:
        logger.error("Missing bucket or key in event")
        return {"statusCode": 400}
    
    # Enqueue message for worker
    message = {
        "bucket": bucket,
        "key": key,
        "eventTime": event.get("time"),
        "requestId": event.get("id")
    }
    
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(message),
        MessageAttributes={
            "bucket": {"DataType": "String", "StringValue": bucket},
            "key": {"DataType": "String", "StringValue": key}
        }
    )
    
    logger.info("Message enqueued", extra={"bucket": bucket, "key": key})
    return {"statusCode": 200}
```

## Worker Lambda

Processes messages from SQS queue. Failures are automatically retried by SQS.

```python
import json
import logging
import os

import boto3

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

s3 = boto3.client("s3")


def handler(event: dict, context) -> dict:
    """Process files from SQS queue."""
    failures = []
    
    for record in event["Records"]:
        message_id = record["messageId"]
        
        try:
            message = json.loads(record["body"])
            bucket = message["bucket"]
            key = message["key"]
            
            logger.info("Processing file", extra={
                "message_id": message_id,
                "bucket": bucket,
                "key": key
            })
            
            # Download and process file
            response = s3.get_object(Bucket=bucket, Key=key)
            content = response["Body"].read()
            
            # Process content (implement your logic here)
            process_file(bucket, key, content)
            
            logger.info("File processed successfully", extra={
                "message_id": message_id,
                "bucket": bucket,
                "key": key
            })
            
        except Exception as e:
            logger.error("Failed to process message", extra={
                "message_id": message_id,
                "error": str(e)
            })
            failures.append({"itemIdentifier": message_id})
    
    # Return partial batch failures for retry
    return {"batchItemFailures": failures}


def process_file(bucket: str, key: str, content: bytes) -> None:
    """Process file content. Implement your business logic here."""
    # Example: parse content, transform, store results
    pass
```

## DLQ Processor Lambda

Handles messages that failed 3 times. Use for logging, notifications, or status updates.

```python
import json
import logging
import os

import boto3

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

# Optional: DynamoDB for status tracking
dynamodb = boto3.resource("dynamodb")
TABLE_NAME = os.environ.get("TABLE_NAME")


def handler(event: dict, context) -> dict:
    """Process failed messages from DLQ."""
    for record in event["Records"]:
        message_id = record["messageId"]
        
        try:
            message = json.loads(record["body"])
            bucket = message.get("bucket")
            key = message.get("key")
            
            # Get failure details from message attributes
            receive_count = record.get("attributes", {}).get("ApproximateReceiveCount", "unknown")
            
            logger.error("Message permanently failed", extra={
                "message_id": message_id,
                "bucket": bucket,
                "key": key,
                "receive_count": receive_count
            })
            
            # Update status in database (if applicable)
            if TABLE_NAME:
                update_status_to_failed(bucket, key, f"Failed after {receive_count} attempts")
            
            # Optional: Send notification (SNS, email, Slack, etc.)
            # notify_failure(bucket, key)
            
        except Exception as e:
            logger.exception("Error processing DLQ message", extra={
                "message_id": message_id,
                "error": str(e)
            })
    
    return {"statusCode": 200}


def update_status_to_failed(bucket: str, key: str, error_message: str) -> None:
    """Update entity status to failed in DynamoDB."""
    if not TABLE_NAME:
        return
    
    table = dynamodb.Table(TABLE_NAME)
    # Implement based on your entity key structure
    # table.update_item(...)
    pass
```

## Environment Variables

| Lambda | Variable | Description |
|--------|----------|-------------|
| Ingestion | `QUEUE_URL` | SQS work queue URL |
| Worker | (none required) | Add as needed |
| DLQ Processor | `TABLE_NAME` | Optional: DynamoDB table for status updates |

## IAM Permissions

### Ingestion Lambda
- `sqs:SendMessage` on work queue

### Worker Lambda
- `s3:GetObject` on source bucket
- `sqs:ReceiveMessage`, `sqs:DeleteMessage` on work queue

### DLQ Processor Lambda
- `sqs:ReceiveMessage`, `sqs:DeleteMessage` on DLQ
- `dynamodb:UpdateItem` on status table (if used)

## Error Handling

| Scenario | Behavior |
|----------|----------|
| Worker throws exception | Message returns to queue after visibility timeout |
| Worker returns failure | Message returns to queue (partial batch failure) |
| 3 failures | Message moves to DLQ |
| DLQ processor fails | Message stays in DLQ for manual review |

## Monitoring
- CloudWatch Alarms on DLQ message count (> 0)
- CloudWatch Alarms on Worker Lambda errors
- X-Ray tracing for end-to-end visibility
