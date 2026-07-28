---
description: Git workflow conventions covering commit frequency, message format, branching, and pre-push checks
tags: [git, workflow, commits, branching]
globs: []
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: true
---

# Git Workflow Guidelines

> Adapted from [PaulDuvall/centralized-rules](https://github.com/PaulDuvall/centralized-rules)

## Commit Frequency

Commit and push code frequently throughout development, not just at task completion.

### When to Commit
- After completing a logical unit of work
- After writing a new function or component
- After fixing a bug or test
- After refactoring a section
- Before switching to a different task
- When all tests pass for current changes

### Frequency Guidelines
- **Minimum**: Once per completed subtask
- **Recommended**: Every 15-30 minutes of active development
- **Best Practice**: After each meaningful change that passes tests

## Commit Message Format

### Structure
```
<type>: <short description>

<optional longer description>
```

### Types
| Type | Usage |
|------|-------|
| `feat:` | New feature |
| `fix:` | Bug fix |
| `test:` | Adding or updating tests |
| `refactor:` | Code refactoring |
| `docs:` | Documentation changes |
| `style:` | Code style changes (formatting) |
| `chore:` | Maintenance tasks |
| `perf:` | Performance improvements |

### Examples
```bash
# Good
git commit -m "feat: add tenant authorization to forms API"
git commit -m "fix: handle null groups claim in Cognito JWT"
git commit -m "test: add cross-tenant isolation tests"

# Bad
git commit -m "updates"
git commit -m "wip"
git commit -m "fix stuff"
```

## Push Frequency
- Push immediately after committing (preferred)
- Push at least once per hour during active development
- Always push before ending a work session

## What NOT to Commit
- Failing tests (fix them first)
- Broken/non-compiling code
- Secrets or API keys
- Build artifacts or dependencies (`node_modules/`, `dist/`, `__pycache__/`)
- Personal configuration files
- Commented-out code blocks
- Debug statements (unless intentional)

## Branch Strategy

See `rules/base/multi-environment-deployment.md` for the full branch-to-environment mapping.

### Feature Branches
- Create from `main`
- Name format: `feature/description` or `fix/description`
- Keep short-lived (1-3 days max)
- Delete after merging

```bash
git checkout main
git pull origin main
git checkout -b feature/websocket-streaming
# ... work and commit frequently ...
git push origin feature/websocket-streaming
# Create merge request when ready
```

## Pre-Push Checklist
- [ ] All tests pass locally
- [ ] Code compiles/lints without errors
- [ ] No console errors or warnings
- [ ] Commit messages are descriptive
- [ ] No secrets or sensitive data included
- [ ] Changes are related and logically grouped

## Integration with Tasks

1. **Start task** -- Create feature branch (if needed)
2. **Write code** -- Commit small increments
3. **Write tests** -- Commit tests separately
4. **Fix issues** -- Commit fixes
5. **All tests pass** -- Final commit and push
6. **Mark task complete** -- Ensure all work is pushed

Never complete a task without pushing code. Never end a work session with unpushed changes.
