---
description: Monorepo organization where each subfolder is a C4 Level 2 component named /{componentType}-{componentName}
tags: [monorepo, architecture, c4, project-structure]
globs: []
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: true
---

# Monorepo Structure

All projects use a monorepo organization. Each top-level subfolder represents an application component (C4 Level 2 -- Container diagram). Shared infrastructure, CI/CD, and documentation live alongside the components at the repo root.

## Folder Naming Convention

```
/{componentType}-{componentName}/
```

- **componentType** -- the technology or runtime role (see table below)
- **componentName** -- a short, lowercase, hyphenated label describing what the component does

### Component Types

| Type | Runtime / Role | Example Folders |
|------|---------------|-----------------|
| `react` | React SPA or micro-frontend | `react-dashboard`, `react-admin-portal` |
| `vue` | Vue.js SPA or micro-frontend | `vue-storefront`, `vue-config-ui` |
| `rest` | REST API (Lambda, container, etc.) | `rest-forms`, `rest-users`, `rest-billing` |
| `wss` | WebSocket API | `wss-streaming`, `wss-notifications` |
| `graphql` | GraphQL API | `graphql-gateway`, `graphql-catalog` |
| `infra` | Infrastructure as Code (Terraform, CDK) | `infra-core`, `infra-monitoring` |
| `mcp` | Model Context Protocol server | `mcp-knowledge`, `mcp-tools` |
| `agent` | AI agent / orchestration | `agent-interviewer`, `agent-reviewer` |
| `workflow` | Step Functions, EventBridge, async pipelines | `workflow-onboarding`, `workflow-etl` |
| `lib` | Shared library consumed by other components | `lib-common`, `lib-auth` |
| `docs` | Documentation site (MkDocs, Docusaurus, etc.) | `docs-api`, `docs-handbook` |

Add new types as needed. The type should name the technology or architectural role, not the business domain.

## Example Repository Layout

```
my-project/
├── react-dashboard/          # Tenant admin SPA
│   ├── src/
│   ├── public/
│   ├── package.json
│   ├── vite.config.ts
│   └── README.md
├── rest-forms/               # Forms CRUD REST API
│   ├── handlers/
│   ├── common/
│   ├── tests/
│   ├── requirements.txt
│   └── README.md
├── rest-users/               # Users & tenant management API
│   ├── handlers/
│   ├── common/
│   ├── tests/
│   └── README.md
├── wss-streaming/            # Real-time streaming WebSocket API
│   ├── handlers/
│   ├── common/
│   ├── tests/
│   └── README.md
├── workflow-onboarding/      # Tenant onboarding Step Functions
│   ├── definition/
│   ├── lambdas/
│   └── README.md
├── agent-interviewer/        # AI interview agent
│   ├── prompts/
│   ├── handlers/
│   └── README.md
├── infra-core/               # Core Terraform (VPC, Cognito, DynamoDB)
│   ├── modules/
│   ├── environments/
│   ├── main.tf
│   └── README.md
├── infra-monitoring/         # Observability stack (CloudWatch, alarms)
│   └── ...
├── lib-common/               # Shared Python utilities
│   ├── common/
│   └── setup.py
├── .github/workflows/        # GitHub Actions CI/CD (or .gitlab-ci.yml)
├── README.md                 # Project overview & C4 diagram
└── Makefile                  # Top-level dev commands
```

## Rules

### Each component is independently deployable
A component has its own dependency manifest (`package.json`, `requirements.txt`, `go.mod`), its own tests, and its own README. CI/CD detects changes per component and deploys only what changed (see `rules/cicd/github-actions/pipeline.md` or `rules/cicd/gitlab-ci/pipeline.md`).

### Component READMEs must include
- What the component does (one sentence)
- How to run it locally
- Environment variables it requires
- Which other components it depends on

### Shared code lives in `lib-*` components
Do not duplicate utilities across components. Extract shared logic (auth helpers, error classes, DynamoDB abstractions) into a `lib-*` folder and reference it as a dependency.

### Infrastructure mirrors components
Each `infra-*` folder should contain the IaC for the resources its corresponding components need. For small projects, a single `infra-core` folder is fine. For larger projects, split by concern (`infra-core`, `infra-monitoring`, `infra-cicd`).

### Root-level files are for cross-cutting concerns only
The repo root contains only files that span all components:
- CI/CD configuration (`.gitlab-ci.yml`, `.github/workflows/`)
- Root `README.md` with the C4 container diagram
- `Makefile` or `justfile` with top-level commands
- Linter/formatter configs that apply repo-wide
- `.cursor/rules/` for AI coding assistant rules

### Do not nest components inside other components
Every component folder sits at the repository root. If a component needs to call another, it does so over the network (HTTP, WebSocket, event bus) or via a shared `lib-*` dependency -- never by importing from a sibling component's source tree directly.

## Mapping to C4

| C4 Level | Maps to |
|----------|---------|
| Level 1 -- System Context | The entire repository / product |
| Level 2 -- Container | Each `/{componentType}-{componentName}/` folder |
| Level 3 -- Component | Modules and packages within a container folder |
| Level 4 -- Code | Individual classes and functions |

The root `README.md` should include (or link to) a C4 Level 2 container diagram showing the components and their interactions.
