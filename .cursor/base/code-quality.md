---
description: Universal code quality standards covering function size, naming, error handling, and review checklists
tags: [code-quality, standards, review, conventions]
globs: []
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: true
---

# Code Quality Standards

> Adapted from [PaulDuvall/centralized-rules](https://github.com/PaulDuvall/centralized-rules)

## Core Standards

### Function/Method Length
- Keep functions to 20-25 lines (50 lines hard limit)
- Each function does one thing
- Extract complex logic into separate functions

### File Length
- Keep files under 300-500 lines
- Split large files into logical modules

### Type Safety
- Declare explicit types for parameters and return values
- Use type annotations (Python) or interfaces (TypeScript)
- Leverage the language's type system fully

### Error Handling
- All functions that can fail must handle errors
- Catch specific exceptions (avoid catch-all)
- Provide actionable error messages
- Log errors with context (request ID, user ID, tenant ID)

### Code Duplication (DRY)
- Extract common logic into shared functions
- Use constants instead of magic numbers/strings
- Abstract repeated patterns

### Naming Conventions
- Use meaningful, descriptive names
- Functions use verb phrases (`get_user`, `validate_input`)
- Booleans use `is_`, `has_`, `should_` prefixes
- Follow language-specific conventions (see `rules/languages/`)

### Single Responsibility
- Each function/class has one reason to change
- Separate concerns clearly
- Avoid "god objects"

### Linting

Every project **must** include a linter configured and enforced in CI. Linting is not optional -- it catches bugs, enforces style, and keeps code consistent across contributors.

| Language | Linter | Config File | CI Command |
|----------|--------|-------------|------------|
| Python | Flake8 | `.flake8` | `flake8 {component}/` |
| TypeScript / JavaScript | ESLint | `eslint.config.js` | `npx eslint src/ --ext .ts,.tsx` |
| Terraform | `terraform fmt` | N/A | `terraform fmt -check -recursive` |

**Requirements:**
- Linter config **must** exist in the component or repo root before the first PR
- CI **must** run the linter on every PR and block merge on failure (see `rules/cicd/github-actions/pipeline.md` or `rules/cicd/gitlab-ci/pipeline.md`)
- Linter output **must** be clean -- no ignored warnings without a documented reason

For language-specific configuration details, see:
- Python: `rules/languages/python/coding-standards.md` (Flake8 config, common issues)
- TypeScript: `rules/languages/typescript/coding-standards.md` (ESLint + Prettier workflow)

### Remove Unused Code
- Delete unused imports, variables, dead code paths
- Remove commented-out code
- Clean up debug statements before committing

### Security
- Never hardcode secrets (use environment variables or Secrets Manager)
- Validate and sanitize all user input
- Use parameterized queries
- Follow principle of least privilege

## Code Review Checklist

- [ ] Linter passes with zero warnings
- [ ] Functions appropriately sized (prefer 25 lines, hard limit 50)
- [ ] No duplicated code
- [ ] Proper error handling with specific exceptions
- [ ] Clear, descriptive names
- [ ] Type annotations present
- [ ] Tests pass and cover new code
- [ ] No security issues (no hardcoded secrets, input validated)
- [ ] No unused code or imports
- [ ] Follows language conventions

## Refactoring Triggers

Refactor immediately if:
- Function exceeds 50 lines
- File exceeds 500 lines
- Duplicated code exists across functions
- Missing error handling on I/O operations
- Unclear or misleading naming

## Quality Metrics

| Metric | Target |
|--------|--------|
| Test Coverage | 80%+ (production; see `rules/base/testing-strategy.md` for staged targets) |
| Cyclomatic Complexity | < 10 per function |
| Duplication | Minimal (< 3% of codebase) |
| Type Coverage | All public APIs |
