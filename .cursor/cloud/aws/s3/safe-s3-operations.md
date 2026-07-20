---
description: Safe S3 operations - prevent accidental data loss from destructive CLI commands
tags: [aws, s3, safety, data-protection, cli]
globs: ["**/*.py", "**/*.sh", "**/*.ps1", "**/*.yml"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: true
---

# Safe S3 Operations

## CRITICAL: AWS CLI `--include`/`--exclude` Behavior

The AWS CLI `--include` and `--exclude` flags do NOT work the way most people expect.
**Using `--include` alone does NOT limit the operation to matching files.**

### The Trap

```bash
# DANGEROUS - This deletes ALL files, NOT just demo ones!
aws s3 rm s3://my-bucket/data/ --recursive --include "*demo*"

# DANGEROUS - Same problem with cp/sync
aws s3 rm s3://my-bucket/ --recursive --include "*.tmp"
```

By default, all files are included. The `--include` flag only re-includes files
that were previously excluded. Without a preceding `--exclude "*"`, it has no effect.

### Safe Pattern

```bash
# SAFE - Exclude everything first, then include only what you want
aws s3 rm s3://my-bucket/data/ --recursive --exclude "*" --include "*demo*"

# SAFE - Or better yet, target the specific prefix directly
aws s3 rm s3://my-bucket/data/partner=demo_health_services/ --recursive
```

### Rules

1. **NEVER use `--include` without `--exclude "*"` first** on any `aws s3 rm`, `cp`, `mv`, or `sync` command
2. **Prefer targeting specific S3 prefixes** over using include/exclude filters for delete operations
3. **Always `ls` before `rm`** -- verify what will be affected before deleting
4. **Never run recursive deletes on shared production buckets** without explicit prefix scoping
5. **Use `--dryrun` first** on any bulk S3 operation in production

### Pre-Delete Checklist

```bash
# Step 1: List what you're about to delete
aws s3 ls s3://bucket/prefix/ --recursive

# Step 2: Verify the scope is correct (only the files you expect)

# Step 3: If using filters, test with --dryrun
aws s3 rm s3://bucket/prefix/ --recursive --exclude "*" --include "*pattern*" --dryrun

# Step 4: Execute only after confirming scope
aws s3 rm s3://bucket/prefix/ --recursive --exclude "*" --include "*pattern*"
```

## Production S3 Bucket Safety

### Do
- Target the most specific prefix possible (e.g., `s3://bucket/raw/partner=X/` not `s3://bucket/raw/`)
- Use `--dryrun` on any bulk delete or move in production
- Verify with `ls` before executing destructive commands
- Enable S3 versioning on critical buckets for recovery
- Use S3 Object Lock or bucket policies to prevent accidental deletion of important data

### Don't
- Never run `aws s3 rm --recursive` against a top-level bucket prefix in production
- Never trust `--include` without `--exclude "*"` preceding it
- Never delete from shared data layers (silver, gold) without partner-scoped prefixes
- Never run destructive S3 commands without verifying the scope first

## Recovery Priority

If accidental deletion occurs:
1. Check if S3 versioning is enabled (`aws s3api get-bucket-versioning`)
2. If versioned, restore delete markers
3. If not versioned, check if source data exists upstream (bronze -> silver -> gold)
4. Reprocess from the authoritative upstream source
