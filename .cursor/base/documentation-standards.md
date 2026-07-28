---
description: Documentation standards for READMEs, ADRs, API docs, C4 diagrams, and changelogs
tags: [documentation, readme, adr, openapi, c4, changelog]
globs: ["**/README.md", "**/docs/**", "**/adr/**"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Documentation Standards

## Overview

Documentation is a first-class deliverable. Every component, decision, and API must be documented well enough that a new team member (or AI assistant) can understand the system without asking the original author.

## Component READMEs

Every monorepo component (`/{componentType}-{componentName}/`) must have a `README.md` at its root. See `rules/base/monorepo-structure.md` for the component layout.

### Required Sections

```markdown
# {componentType}-{componentName}

One-sentence description of what this component does.

## Getting Started

How to run this component locally (commands, not prose).

## Environment Variables

| Variable | Required | Description | Example |
|----------|----------|-------------|---------|
| `TABLE_NAME` | Yes | DynamoDB table name | `dev-myapp-main` |

## Dependencies

Which other components this one depends on (network calls, shared libs).

## Testing

How to run tests for this component.
```

### Optional Sections (add as needed)

- **Architecture**: Internal design of the component
- **API Reference**: If not covered by OpenAPI
- **Deployment**: If anything beyond standard CI/CD is required
- **Troubleshooting**: Known issues and workarounds

## Root README

The repository root `README.md` provides the system-level view.

### Required Content

1. **Project name and one-paragraph description**
2. **C4 Level 2 container diagram** (or link to it) showing all components and their interactions
3. **Quick start** for local development (prerequisites, clone, setup)
4. **Component table** listing every `/{componentType}-{componentName}/` folder with a one-line description
5. **Environment table** (dev/staging/prod URLs if applicable)
6. **Links** to ADRs, API docs, and runbooks

## Architecture Decision Records (ADRs)

Use ADRs to document significant technical decisions. Store them in `docs/adr/` at the repo root.

### File Naming

```
docs/adr/
├── 0001-use-dynamodb-single-table-design.md
├── 0002-choose-github-actions-over-gitlab-ci.md
├── 0003-adopt-monorepo-structure.md
└── template.md
```

### ADR Template

```markdown
# {NUMBER}. {Title}

**Date**: YYYY-MM-DD
**Status**: Proposed | Accepted | Deprecated | Superseded by ADR-XXXX

## Context

What is the technical challenge or decision that needs to be made?

## Decision

What did we decide, and why?

## Consequences

What are the positive and negative outcomes of this decision?

## Alternatives Considered

What other options were evaluated and why were they rejected?
```

### When to Write an ADR

- Choosing a database, framework, or cloud service
- Changing the project structure or deployment model
- Introducing a new architectural pattern
- Deprecating a technology or approach
- Any decision that a future team member might question

### Rules

- ADRs are immutable once accepted. If a decision changes, write a new ADR that supersedes the old one.
- Number ADRs sequentially. Never reuse numbers.
- Keep ADRs short (1-2 pages). Link to external docs for details.

## API Documentation

### OpenAPI / Swagger

Generate OpenAPI 3.0+ specs for all REST APIs. Store specs alongside the component:

```
rest-forms/
├── openapi.yaml
├── handlers/
└── ...
```

### Minimum Spec Coverage

Every endpoint must document:
- Path, method, and summary
- Request parameters (path, query, header)
- Request body schema (with examples)
- Response schemas for success and each error code
- Authentication requirements

### Generation

Prefer generating OpenAPI specs from code (decorators, docstrings) over maintaining them manually. If manual, validate with `swagger-cli validate openapi.yaml` in CI.

## C4 Diagrams

Use the C4 model (see `rules/base/monorepo-structure.md` for the mapping).

### Required Diagrams

| Level | Where | Format |
|-------|-------|--------|
| Level 1 -- System Context | Root README or `docs/` | Mermaid, PlantUML, or image |
| Level 2 -- Container | Root README | Mermaid, PlantUML, or image |
| Level 3 -- Component | Component README (optional) | Mermaid or description |

### Mermaid Example (Level 2)

````markdown
```mermaid
graph TB
    User[User / Browser]
    User --> ReactDashboard[react-dashboard<br/>React SPA]
    ReactDashboard --> RestForms[rest-forms<br/>REST API]
    ReactDashboard --> WssChat[wss-chat<br/>WebSocket API]
    RestForms --> DynamoDB[(DynamoDB)]
    WssChat --> DynamoDB
    WssChat --> Bedrock[Amazon Bedrock]
    S3[S3 Uploads] --> WorkflowIngestion[workflow-ingestion<br/>EventBridge + SQS]
    WorkflowIngestion --> DynamoDB
```
````

### Rules

- Diagrams must be kept in sync with the actual component list
- Use a text-based format (Mermaid, PlantUML) so diffs are reviewable
- If using images, store the source file alongside the PNG/SVG

## Changelogs

### When to Maintain

Maintain a `CHANGELOG.md` at the repo root for user-facing projects. Internal platform repos may skip this.

### Format (Keep a Changelog)

```markdown
# Changelog

## [Unreleased]

### Added
- New `rest-billing` component for payment processing

### Changed
- Updated DynamoDB table schema to support new billing entity

### Fixed
- Fixed WebSocket reconnection logic in `wss-chat`

## [1.0.0] - 2026-03-15

### Added
- Initial release with forms, facts, profile, and chat
```

### Rules

- Group changes by `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`
- Write entries in past tense from the user's perspective
- Link each version to the corresponding git tag or release

## Inline Code Documentation

See `rules/base/code-quality.md` and language-specific coding standards for inline documentation requirements (docstrings, JSDoc). Key points:

- Public functions require docstrings / JSDoc
- Document **why**, not **what** (the code shows what)
- Do not write comments that restate the code

## Best Practices

### Do
- Write the README before or during implementation, not after
- Keep docs next to the code they describe (not in a separate wiki)
- Use diagrams for anything involving multiple components or data flows
- Review docs in PRs just like code
- Link between docs (ADRs reference rules, component READMEs reference ADRs)

### Don't
- Duplicate information across multiple docs (link instead)
- Write docs that require updating every time a variable name changes
- Leave TODO placeholders in committed docs longer than one sprint
- Write docs in formats that can't be diffed (Word, Confluence-only)
- Document implementation details that change frequently -- document intent and contracts instead
