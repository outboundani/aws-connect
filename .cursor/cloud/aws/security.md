---
description: AWS security best practices covering IAM least privilege, secrets management, data encryption, and monitoring
tags: [aws, security, iam, secrets, encryption, monitoring]
globs: ["infra-*/**/*.tf", "**/iam*.py", "**/policy*.json"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# AWS Security Best Practices

> Adapted from [PaulDuvall/centralized-rules](https://github.com/PaulDuvall/centralized-rules)

## IAM Best Practices

### Core Rules
1. **Grant least privilege** -- minimum permissions required for each task
2. **Use IAM roles, not access keys** -- for all AWS infrastructure (Lambda, ECS, EC2)
3. **Require MFA** for all human users and privileged operations
4. **Use policy conditions** for fine-grained control (IP, time, MFA, tags)
5. **Rotate credentials** every 90 days; prefer temporary credentials

### Least Privilege Policy Example
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["s3:GetObject", "s3:PutObject"],
    "Resource": "arn:aws:s3:::my-bucket/uploads/*"
  }]
}
```

### Terraform: Policy as Code
```hcl
data "aws_iam_policy_document" "app_s3_access" {
  statement {
    sid       = "AllowS3ReadWrite"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.app_bucket.arn}/*"]
  }

  statement {
    sid       = "AllowS3ListBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.app_bucket.arn]
  }
}

resource "aws_iam_policy" "app_s3_policy" {
  name   = "app-s3-access-policy"
  policy = data.aws_iam_policy_document.app_s3_access.json
}
```

### IAM Do / Don't

| Do | Don't |
|----|-------|
| Use roles with temporary credentials | Hardcode access keys |
| Grant minimum permissions with conditions | Grant `*` permissions on `*` resources |
| Use `aws_iam_policy_document` in Terraform | Write JSON policy strings inline |
| Audit permissions regularly (IAM Access Analyzer) | Share access keys between services |
| Use permission boundaries for delegated admin | Use root account for daily operations |

## Secrets Management

### Rules
1. **Never commit secrets** to code or version control
2. **Store secrets** in AWS Secrets Manager or SSM Parameter Store
3. **Rotate secrets automatically** every 30-90 days
4. **Use IAM roles** to access secrets, not hardcoded credentials

### Secrets Manager
```python
import boto3
import json

def get_secret(secret_name: str, region: str = "us-east-1") -> dict:
    client = boto3.client("secretsmanager", region_name=region)
    response = client.get_secret_value(SecretId=secret_name)
    return json.loads(response["SecretString"])

db_creds = get_secret("prod/myapp/database")
```

### SSM Parameter Store (for non-sensitive config)
```python
import boto3

ssm = boto3.client("ssm")

def get_parameter(name: str, decrypt: bool = True) -> str:
    response = ssm.get_parameter(Name=name, WithDecryption=decrypt)
    return response["Parameter"]["Value"]
```

### Terraform: Cross-Stack Config via SSM
```hcl
resource "aws_ssm_parameter" "table_name" {
  name  = "/${var.environment}/${var.project_name}/dynamodb/table-name"
  type  = "String"
  value = aws_dynamodb_table.main.name
}
```

## Data Protection

### Rules
1. **Encrypt data at rest** -- S3, DynamoDB, RDS with KMS
2. **Encrypt data in transit** -- enforce TLS 1.2+ for all traffic
3. **Enable default encryption** on S3 buckets
4. **Deny unencrypted uploads** with bucket policies
5. **Enable versioning** for critical S3 buckets

### S3: Enforce HTTPS Only
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Deny",
    "Principal": "*",
    "Action": "s3:*",
    "Resource": "arn:aws:s3:::my-bucket/*",
    "Condition": {
      "Bool": {"aws:SecureTransport": "false"}
    }
  }]
}
```

### S3: Deny Unencrypted Uploads
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Deny",
    "Principal": "*",
    "Action": "s3:PutObject",
    "Resource": "arn:aws:s3:::my-bucket/*",
    "Condition": {
      "StringNotEquals": {"s3:x-amz-server-side-encryption": "aws:kms"}
    }
  }]
}
```

## Network Security

### Rules
1. **Use private subnets** for application and data tiers
2. **Apply least privilege** to security groups -- no `0.0.0.0/0` ingress
3. **Enable VPC Flow Logs** for network monitoring
4. **Use VPC endpoints** (PrivateLink) to avoid internet traffic for AWS service calls

## Monitoring and Compliance

### Rules
1. **Enable CloudTrail** in all regions with log file validation
2. **Enable GuardDuty** for threat detection
3. **Enable AWS Config** for compliance monitoring
4. **Configure alerts** for security events (SNS/CloudWatch)

### CloudTrail Setup
```bash
aws cloudtrail create-trail \
  --name organization-trail \
  --s3-bucket-name cloudtrail-logs-bucket \
  --is-multi-region-trail \
  --enable-log-file-validation

aws cloudtrail start-logging --name organization-trail
```

## OIDC for GitHub Actions (No Long-Lived Credentials)

For repos using GitHub Actions instead of GitLab CI:

```yaml
permissions:
  id-token: write
  contents: read

steps:
  - name: Configure AWS credentials
    uses: aws-actions/configure-aws-credentials@v4
    with:
      role-to-assume: arn:aws:iam::123456789012:role/GitHubActionsDeployRole
      aws-region: us-east-1
```

### Trust Policy (restrict by repo and branch)
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
      },
      "StringLike": {
        "token.actions.githubusercontent.com:sub": "repo:my-org/my-repo:ref:refs/heads/main"
      }
    }
  }]
}
```

## Security Checklist

### IAM & Access
- [ ] IAM roles used instead of access keys for applications
- [ ] Least privilege policies enforced
- [ ] No root account access keys exist
- [ ] MFA enabled for all human users

### Secrets & Encryption
- [ ] No secrets in code or environment files
- [ ] Secrets stored in Secrets Manager or Parameter Store
- [ ] Encryption at rest for S3, DynamoDB, RDS
- [ ] TLS/HTTPS enforced for all traffic

### Network
- [ ] Application tier in private subnets (where applicable)
- [ ] Security groups follow least privilege
- [ ] VPC Flow Logs enabled
- [ ] No unrestricted `0.0.0.0/0` ingress rules

### Monitoring
- [ ] CloudTrail enabled in all regions
- [ ] GuardDuty enabled
- [ ] Automated alerting configured for security events

### CI/CD
- [ ] OIDC authentication (no long-lived credentials in CI/CD)
- [ ] Deployment roles with time-limited access
- [ ] Secrets injected at runtime, not build time
