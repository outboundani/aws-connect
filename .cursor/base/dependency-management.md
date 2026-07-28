---
description: Dependency management standards covering lockfiles, version pinning, auditing, and update cadence
tags: [dependencies, npm, pip, security, versioning]
globs: ["**/requirements.txt", "**/package.json", "**/package-lock.json", "**/pyproject.toml"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Dependency Management

## Overview

Dependencies are a supply chain. Every third-party package is a trust decision, a potential vulnerability, and a maintenance commitment. These standards ensure dependencies are pinned, audited, and updated deliberately.

## Version Pinning

### Python

Pin **exact versions** in `requirements.txt`:

```
boto3==1.34.62
pydantic==2.6.3
aws-xray-sdk==2.13.0
```

| Format | Allowed | Use Case |
|--------|---------|----------|
| `==1.34.62` | Yes | Production dependencies |
| `>=1.34,<2.0` | No | Too broad; breaks reproducibility |
| `~=1.34` | No | Equivalent to `>=1.34,<1.35`; subtle breakage risk |
| (unpinned) | No | Never commit a bare package name |

### TypeScript / JavaScript

Pin exact versions in `package.json`:

```json
{
  "dependencies": {
    "react": "19.0.0",
    "@tanstack/react-query": "5.62.0",
    "aws-amplify": "6.12.0"
  }
}
```

- Remove `^` and `~` prefixes from all production dependencies
- `devDependencies` may use `^` for convenience but prefer exact
- Always commit `package-lock.json` (npm) or `pnpm-lock.yaml` (pnpm)

### Terraform

Pin provider and module versions:

```hcl
terraform {
  required_version = "~> 1.7.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.40"
    }
  }
}
```

Pin to minor version (`~> 5.40`) for providers. Pin exact for `required_version` minor range.

## Lockfiles

### What to Commit

| File | Commit? | Purpose |
|------|---------|---------|
| `package-lock.json` | Yes | Ensures `npm ci` installs identical trees |
| `pnpm-lock.yaml` | Yes | Same for pnpm |
| `yarn.lock` | Yes | Same for yarn |
| `.terraform.lock.hcl` | Yes | Pins provider hashes |
| `requirements.txt` | Yes | Acts as both manifest and lockfile for pip |

### Rules

- Always use `npm ci` (not `npm install`) in CI -- it respects the lockfile exactly
- Never delete lockfiles to "fix" issues -- resolve the conflict properly
- If the lockfile has merge conflicts, regenerate it from `package.json` and test

## Adding Dependencies

### Before Adding a Package

1. **Check necessity**: Can the functionality be achieved with the standard library or an existing dependency?
2. **Evaluate the package**:
   - Is it actively maintained? (Last commit within 6 months)
   - Does it have a reasonable number of downloads / stars?
   - Is the license compatible? (MIT, Apache 2.0, BSD preferred)
   - How many transitive dependencies does it pull in?
3. **Check for vulnerabilities**: Run `npm audit` or `pip-audit` before committing

### Adding to Python

```bash
pip install boto3==1.34.62
pip freeze | grep boto3 >> requirements.txt
```

Or manually add the pinned version. Never use `pip freeze > requirements.txt` on your full environment -- it captures unrelated packages.

### Adding to TypeScript

```bash
npm install --save-exact react@19.0.0
```

The `--save-exact` flag prevents npm from adding a `^` prefix.

## Vulnerability Scanning

### CI Integration

Run vulnerability scans on every PR. Fail the build on high/critical vulnerabilities.

**Python:**
```yaml
audit:python:
  script:
    - pip install pip-audit
    - |
      for comp in rest-* wss-* workflow-* agent-* lib-*; do
        [ ! -d "$comp" ] || [ ! -f "$comp/requirements.txt" ] && continue
        echo "Auditing $comp..."
        pip-audit -r "$comp/requirements.txt" --strict
      done
```

**TypeScript:**
```yaml
audit:frontend:
  script:
    - |
      for comp in react-* vue-*; do
        [ ! -d "$comp" ] && continue
        echo "Auditing $comp..."
        cd "$comp"
        npm audit --audit-level=high
        cd ..
      done
```

### Severity Response

| Severity | Action | Timeline |
|----------|--------|----------|
| Critical | Stop current work, patch immediately | Same day |
| High | Patch in the current sprint | Within 1 week |
| Medium | Schedule for next sprint | Within 1 month |
| Low | Track and batch with next update cycle | Next quarter |

## Update Cadence

### Regular Updates

| Category | Frequency | Process |
|----------|-----------|---------|
| Security patches | Immediately | Patch version bump, test, deploy |
| Minor versions | Monthly | Review changelog, test, deploy |
| Major versions | Quarterly | Evaluate breaking changes, plan migration, test |

### Update Process

1. Create a branch: `chore/dependency-updates-YYYY-MM`
2. Update dependencies one category at a time (don't mix major bumps with routine patches)
3. Run the full test suite after each update
4. Review changelogs for breaking changes
5. Merge via PR with the full CI pipeline

### Automation

Consider tools like Dependabot (GitHub) or Renovate for automated PRs:

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: npm
    directory: "/react-dashboard"
    schedule:
      interval: weekly
    open-pull-requests-limit: 5
    labels: ["dependencies"]

  - package-ecosystem: pip
    directory: "/rest-forms"
    schedule:
      interval: weekly
    open-pull-requests-limit: 5
    labels: ["dependencies"]

  - package-ecosystem: terraform
    directory: "/infra-core"
    schedule:
      interval: monthly
    labels: ["dependencies"]
```

## Shared Dependencies via `lib-*`

When multiple components share a dependency, manage it in the `lib-*` component (see `rules/base/shared-libraries.md`). The library's `requirements.txt` or `package.json` is the single source of truth for that dependency's version.

Do not pin the same package to different versions in different components unless there is a specific, documented reason.

## Best Practices

### Do
- Pin exact versions for all production dependencies
- Commit lockfiles and use `npm ci` / `pip install -r` in CI
- Run vulnerability scans on every PR
- Review dependency changelogs before updating
- Evaluate transitive dependency count before adding a new package
- Document the reason for major version pins in a code comment if not obvious

### Don't
- Use `npm install` in CI (it may modify the lockfile)
- Leave `^` or `~` prefixes on production dependencies
- Add dependencies for trivial functionality (left-pad syndrome)
- Ignore `npm audit` / `pip-audit` warnings indefinitely
- Pin to a specific patch version of Terraform providers (too restrictive; use `~>` minor)
- Upgrade all dependencies at once in a single PR -- batch by risk level
