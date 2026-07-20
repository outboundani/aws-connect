---
description: Patterns for structuring and consuming shared lib-* components in a monorepo
tags: [monorepo, shared-library, architecture, python, typescript]
globs: ["lib-*/**"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Shared Library Components (`lib-*`)

## Purpose

Shared libraries (`lib-*`) hold code consumed by multiple monorepo components. They prevent duplication of utilities, models, and helpers across `rest-*`, `wss-*`, `workflow-*`, `react-*`, and other component types.

## When to Create a `lib-*`

Create a shared library when:
- Two or more components duplicate the same utility, model, or helper
- Cross-cutting concerns (auth, error handling, observability) need a single source of truth
- Domain types/interfaces are shared between frontend and backend (rare — prefer API contracts)

Do **not** create a `lib-*` for code used by only one component. Keep it in that component's `common/` folder until a second consumer appears.

## Naming

```
lib-{purpose}/
```

| Name | Contents |
|------|----------|
| `lib-common` | General-purpose utilities (logging, datetime, ID generation) |
| `lib-auth` | Auth helpers, JWT validation, tenant resolution |
| `lib-models` | Shared data classes, Pydantic / Zod schemas |
| `lib-testing` | Test fixtures, factories, mocks reused across components |

## Python Library Structure

```
lib-common/
├── common/
│   ├── __init__.py
│   ├── exceptions.py          # Shared exception classes
│   ├── logging.py             # Structured logging setup
│   ├── datetime_utils.py      # Timezone-aware helpers
│   └── id_gen.py              # ULID / UUID generation
├── tests/
│   ├── test_exceptions.py
│   └── test_id_gen.py
├── setup.py                   # or pyproject.toml
├── requirements.txt
└── README.md
```

### `setup.py` (minimal)

```python
from setuptools import setup, find_packages

setup(
    name="common",
    version="0.1.0",
    packages=find_packages(),
    install_requires=[],
)
```

### Consuming in Another Component

During CI packaging (see `rules/cicd/github-actions/pipeline.md` or `rules/cicd/gitlab-ci/pipeline.md`), the build step copies `lib-common/common/` into the Lambda deployment package so it is importable as `import common.exceptions`.

For local development, install the library in editable mode:

```bash
cd rest-forms
pip install -e ../lib-common
```

## TypeScript Library Structure

```
lib-ui-kit/
├── src/
│   ├── index.ts               # Barrel export
│   ├── Button.tsx
│   └── Modal.tsx
├── tests/
│   └── Button.test.tsx
├── package.json
├── tsconfig.json
└── README.md
```

### `package.json`

```json
{
  "name": "@project/ui-kit",
  "version": "0.1.0",
  "main": "src/index.ts",
  "scripts": {
    "lint": "eslint src/",
    "test": "vitest"
  }
}
```

### Consuming in Another Component

Use npm/pnpm workspaces or TypeScript project references:

```json
{
  "dependencies": {
    "@project/ui-kit": "file:../lib-ui-kit"
  }
}
```

## Rules

### A library must be independently testable
Every `lib-*` has its own `tests/` directory and can run `pytest` or `npm run test` in isolation.

### A library must not depend on another component's internals
Libraries can depend on other `lib-*` packages but never on `rest-*`, `react-*`, or any non-library component.

### Keep the public surface small
Export only what consumers need. Use `__init__.py` (Python) or a barrel `index.ts` (TypeScript) to control the public API.

### Version pinning
Pin dependencies in the library's own `requirements.txt` or `package.json`. Consumers inherit transitive deps through the packaging step — do not re-declare them.

### CI must detect library changes and rebuild dependents
When a `lib-*` changes, CI change detection rules should trigger validation, testing, and builds for all component types that consume it. Both the GitHub Actions and GitLab CI pipeline rules already include `lib-*/**/*` in their change detection patterns.

### Do not use relative imports across component boundaries
Components import from a `lib-*` as if it were a third-party package. Never use `../../lib-common/common/foo.py` — the build step makes the library available at the package level.

## Dependency Graph

```
lib-common ──► rest-forms
           ──► rest-users
           ──► wss-streaming
           ──► workflow-etl

lib-auth   ──► rest-forms
           ──► rest-users

lib-models ──► rest-forms
           ──► react-dashboard (via shared types)
```

Document this graph in the root `README.md` or in each `lib-*/README.md`.
