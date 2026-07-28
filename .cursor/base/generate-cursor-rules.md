---
description: Meta-pattern for generating project-specific Cursor rules from SETUP template documents
tags: [meta, cursor-rules, scaffolding, code-generation]
globs: ["*-SETUP.md", "templates/*-SETUP.md"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# Generate Project Cursor Rules

## Overview
When scaffolding a new project, generate project-specific Cursor rules that codify the architectural decisions, patterns, and conventions defined in the setup instructions. These rules ensure consistent AI assistance throughout the project lifecycle.

## Purpose
- Capture project-specific decisions that deviate from or extend base patterns
- Define entity schemas and access patterns unique to this project
- Document API routes and their expected behavior
- Establish naming conventions and monorepo component layout
- Provide context for future AI interactions with this codebase

## Rule Generation Process

### Step 1: Analyze Setup Instructions
Extract from the project setup document:
- Technology stack choices
- Entity definitions and relationships
- API endpoints and behaviors
- Authentication/authorization requirements
- Multi-tenancy configuration
- Monorepo components needed (which `rest-*`, `react-*`, `infra-*`, `lib-*` folders)

### Step 2: Identify Referenced Patterns
List all patterns referenced in the setup:
```markdown
Patterns to use:
- rules/base/monorepo-structure.md
- rules/cloud/aws/lambda/rest-api.md
- rules/cloud/aws/dynamodb/single-table-design.md
- rules/patterns/multi-tenancy.md
- rules/base/error-responses.md
```

### Step 3: Generate Rules
Create project-specific rules in `.cursor/rules/` that:
1. Reference base patterns (don't duplicate)
2. Define project-specific extensions
3. Document unique business logic
4. Map components to the monorepo layout

## Generated Rule Structure

### .cursor/rules/project-overview.md
```markdown
# {Project Name}

## Overview
{Brief project description from setup}

## Monorepo Components

| Component | Purpose |
|-----------|---------|
| `react-{name}` | {Frontend SPA description} |
| `rest-{domain}` | {REST API description} |
| `wss-{name}` | {WebSocket API description} |
| `workflow-{name}` | {Async workflow description} |
| `infra-core` | Core Terraform (VPC, Cognito, DynamoDB, API Gateway) |
| `lib-common` | Shared Python utilities (exceptions, logging, DynamoDB helpers) |

## Tech Stack
- Frontend: React, TypeScript, Vite, Tailwind CSS
- Backend: Python 3.12+ Lambda functions
- Database: DynamoDB (Single Table Design)
- Authentication: AWS Cognito with Amplify
- Infrastructure: Terraform
- CI/CD: GitHub Actions (OIDC)

## Base Patterns
This project follows these patterns (see rules/):
- rules/base/monorepo-structure.md: Component folder layout
- rules/cloud/aws/lambda/rest-api.md: Lambda handler structure and API wrapper
- rules/cloud/aws/dynamodb/single-table-design.md: DynamoDB key design and access patterns
- rules/patterns/multi-tenancy.md: Tenant isolation via Cognito groups
- rules/base/error-responses.md: Standardized error envelope
- rules/base/shared-libraries.md: lib-* consumption patterns
```

### .cursor/rules/entities.md
```markdown
# Entity Definitions

## Overview
DynamoDB Single Table Design entities for {Project Name}.

## Entities

### {EntityName}
| Attribute | Type | Description |
|-----------|------|-------------|
| PK | String | `TENANT#{tenantId}#{ENTITY}#{id}` |
| SK | String | `{ENTITY}#{id}` |
| ... | ... | ... |

**Access Patterns:**
- Get by ID: `PK = TENANT#{tenantId}#{ENTITY}#{id}, SK = {ENTITY}#{id}`
- List by tenant: `GSI1PK = TENANT#{tenantId}, SK begins_with {ENTITY}#`

### {NextEntity}
...
```

### .cursor/rules/api-routes.md
```markdown
# API Routes

## Overview
REST API endpoints for {Project Name}.

## Authentication
All routes require Cognito JWT in Authorization header.
Tenant ID in URL is validated against user's Cognito groups.

## Components

### rest-{domain} Routes

#### List {Resources}
```
GET /tenants/{tenantId}/{resources}
```
- **Auth**: Required
- **Response**: Array of {Resource} objects
- **Error**: `rules/base/error-responses.md` envelope

#### Get {Resource}
```
GET /tenants/{tenantId}/{resources}/{resourceId}
```
- **Auth**: Required
- **Response**: {Resource} object

#### Create {Resource}
```
POST /tenants/{tenantId}/{resources}
```
- **Auth**: Required
- **Body**: {Resource} creation payload
- **Response**: Created {Resource} object

...
```

### .cursor/rules/component-map.md
```markdown
# Component Map

## react-{name}/
React SPA for {purpose}.

### Directory Layout
```
react-{name}/
├── src/
│   ├── components/       # Reusable UI components
│   ├── pages/           # Route page components
│   │   ├── auth/        # Authentication pages
│   │   └── {feature}/   # Feature-specific pages
│   ├── hooks/           # Custom React hooks
│   ├── services/        # API client functions
│   ├── contexts/        # React contexts
│   └── types/           # TypeScript types
├── public/
│   └── env-config.js    # Runtime config (generated at deploy)
├── package.json
└── vite.config.ts
```

### Key Components
- `{ComponentName}`: {purpose}

## rest-{domain}/
REST API for {domain} operations.

### Directory Layout
```
rest-{domain}/
├── handlers/
│   ├── {resource}_list/
│   │   └── handler.py
│   ├── {resource}_get/
│   │   └── handler.py
│   └── {resource}_create/
│       └── handler.py
├── common/
│   ├── __init__.py
│   ├── validators.py
│   └── exceptions.py    # Extends lib-common AppError
├── tests/
└── requirements.txt
```

### Lambda Functions
| Handler Dir | Lambda Name | Description |
|-------------|-------------|-------------|
| `handlers/{resource}_list/` | `{env}-{project}-rest-{resource}-list` | List {resources} |
| `handlers/{resource}_get/` | `{env}-{project}-rest-{resource}-get` | Get {resource} |
| `handlers/{resource}_create/` | `{env}-{project}-rest-{resource}-create` | Create {resource} |

## lib-common/
Shared Python utilities consumed by all backend components.

### Exports
- `common/exceptions.py`: AppError, ValidationError, NotFoundError, etc.
- `common/db.py`: DynamoDB table access, query helpers
- `common/auth.py`: Tenant authorization from Cognito groups
- `common/logging.py`: Structured logging setup

## infra-core/
Core Terraform stacks.

### Stacks
| Stack | Resources |
|-------|-----------|
| `foundation` | VPC, Cognito User Pool, DynamoDB table, SSM params |
| `api` | API Gateway (REST + WebSocket), Lambda definitions |
| `frontend` | S3 bucket, CloudFront distribution |
```

## Example: Generated Rules from Setup

Given a setup file like:
```markdown
# MyApp Setup

## Tech Stack
- Frontend: React, TypeScript, Vite
- Backend: Python Lambda
- Database: DynamoDB
- Auth: Cognito

Patterns to use:
- rules/base/monorepo-structure.md
- rules/cloud/aws/lambda/rest-api.md
- rules/cloud/aws/dynamodb/single-table-design.md
- rules/patterns/multi-tenancy.md
- rules/cloud/aws/cognito/frontend-auth.md
- rules/base/error-responses.md

## Monorepo Components
- react-dashboard (tenant admin SPA)
- rest-projects (project CRUD)
- rest-tasks (task CRUD, nested under projects)
- lib-common (shared utilities)
- infra-core (all infrastructure)

## Entities
- Project: name, description, status
- Task: projectId, title, assignee, dueDate
```

Generate these rules:

**.cursor/rules/project-overview.md**
```markdown
# MyApp

## Overview
Project and task management application with multi-tenant support.

## Monorepo Components

| Component | Purpose |
|-----------|---------|
| `react-dashboard` | Tenant admin SPA |
| `rest-projects` | Project CRUD REST API |
| `rest-tasks` | Task CRUD REST API (nested under projects) |
| `lib-common` | Shared Python utilities |
| `infra-core` | Core Terraform (VPC, Cognito, DynamoDB, API Gateway, S3, CloudFront) |

## Tech Stack
- Frontend: React, TypeScript, Vite, Tailwind CSS
- Backend: Python 3.12+ Lambda functions
- Database: DynamoDB (Single Table Design)
- Authentication: AWS Cognito with Amplify
- Infrastructure: Terraform
- CI/CD: GitHub Actions (OIDC)

## Base Patterns
This project follows these patterns:
- rules/base/monorepo-structure.md: Component folder layout
- rules/cloud/aws/lambda/rest-api.md: Lambda handler structure
- rules/cloud/aws/dynamodb/single-table-design.md: DynamoDB key design
- rules/patterns/multi-tenancy.md: Tenant isolation via Cognito groups
- rules/cloud/aws/cognito/frontend-auth.md: Frontend auth flows
- rules/base/error-responses.md: Standardized error envelope
```

**.cursor/rules/entities.md**
```markdown
# Entity Definitions

## Overview
DynamoDB Single Table Design entities for MyApp.

## Entities

### Project
| Attribute | Type | Description |
|-----------|------|-------------|
| PK | String | `TENANT#{tenantId}#PROJECT#{projectId}` |
| SK | String | `PROJECT#{projectId}` |
| GSI1PK | String | `TENANT#{tenantId}` |
| GSI1SK | String | `PROJECT#{projectId}` |
| entityType | String | `Project` |
| tenantId | String | Tenant identifier |
| projectId | String | Project identifier (ULID) |
| name | String | Project name |
| description | String | Project description |
| status | String | `active`, `completed`, `archived` |
| createdAt | String | ISO 8601 timestamp |
| updatedAt | String | ISO 8601 timestamp |

**Access Patterns:**
- Get project: `PK = TENANT#{tenantId}#PROJECT#{projectId}`
- List tenant projects: `GSI1PK = TENANT#{tenantId}, GSI1SK begins_with PROJECT#`

### Task
| Attribute | Type | Description |
|-----------|------|-------------|
| PK | String | `TENANT#{tenantId}#PROJECT#{projectId}` |
| SK | String | `TASK#{taskId}` |
| GSI1PK | String | `TENANT#{tenantId}#USER#{assignee}` |
| GSI1SK | String | `TASK#{taskId}` |
| entityType | String | `Task` |
| tenantId | String | Tenant identifier |
| projectId | String | Parent project ID |
| taskId | String | Task identifier (ULID) |
| title | String | Task title |
| assignee | String | Assigned user ID |
| dueDate | String | ISO 8601 date |
| status | String | `pending`, `in_progress`, `done` |
| createdAt | String | ISO 8601 timestamp |
| updatedAt | String | ISO 8601 timestamp |

**Access Patterns:**
- Get task: `PK = TENANT#{tenantId}#PROJECT#{projectId}, SK = TASK#{taskId}`
- List project tasks: `PK = TENANT#{tenantId}#PROJECT#{projectId}, SK begins_with TASK#`
- List user's tasks: `GSI1PK = TENANT#{tenantId}#USER#{userId}`
```

**.cursor/rules/api-routes.md**
```markdown
# API Routes

## Overview
REST API endpoints for MyApp.

## Base URL
```
https://api.myapp.com/{stage}
```

## Authentication
All routes require Cognito JWT in `Authorization: Bearer {token}` header.
Tenant ID in URL is validated against user's `cognito:groups`.

## rest-projects Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/tenants/{tenantId}/projects` | List projects |
| POST | `/tenants/{tenantId}/projects` | Create project |
| GET | `/tenants/{tenantId}/projects/{projectId}` | Get project |
| PUT | `/tenants/{tenantId}/projects/{projectId}` | Update project |
| DELETE | `/tenants/{tenantId}/projects/{projectId}` | Delete project |

## rest-tasks Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/tenants/{tenantId}/projects/{projectId}/tasks` | List tasks |
| POST | `/tenants/{tenantId}/projects/{projectId}/tasks` | Create task |
| GET | `/tenants/{tenantId}/projects/{projectId}/tasks/{taskId}` | Get task |
| PUT | `/tenants/{tenantId}/projects/{projectId}/tasks/{taskId}` | Update task |
| DELETE | `/tenants/{tenantId}/projects/{projectId}/tasks/{taskId}` | Delete task |

## User Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/me` | Get current user profile |
| GET | `/me/tenants` | List user's tenants |
| GET | `/tenants/{tenantId}/me/tasks` | List tasks assigned to me |
```

## Automation Instruction

When generating a new project from a setup file:

1. **Read the setup file completely** before generating any code
2. **Create `.cursor/rules/` directory** if it doesn't exist
3. **Generate these rule files:**
   - `project-overview.md` - Always (include the component map)
   - `entities.md` - If DynamoDB entities are defined
   - `api-routes.md` - If REST APIs are defined
   - `component-map.md` - If the project has more than 3 components
   - Additional domain-specific rules as needed

4. **Reference, don't duplicate** - Point to base patterns rather than copying their content
5. **Focus on project-specific details** - What makes this project unique
6. **Use monorepo paths** - All directory references must use `{componentType}-{componentName}/` convention

## Benefits

- **Consistent AI assistance**: Future prompts have full context
- **Onboarding documentation**: New developers understand the structure
- **Living documentation**: Rules evolve with the project
- **Pattern compliance**: AI follows established conventions automatically
