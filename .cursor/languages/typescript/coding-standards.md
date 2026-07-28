---
description: TypeScript 5.0+ coding standards covering strict mode, type safety, naming, error handling, and linting
tags: [typescript, coding-standards, type-safety, eslint]
globs: ["**/*.ts", "**/*.tsx"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: false
---

# TypeScript Coding Standards

> Adapted from [PaulDuvall/centralized-rules](https://github.com/PaulDuvall/centralized-rules)

## Type Safety

- **Enable `strict: true`** in tsconfig.json
- **Explicit types for function parameters and return types**
- **Avoid `any`** -- use `unknown` if type is truly unknown
- **Prefer interfaces for objects, types for unions/intersections**
- Use type inference where obvious (e.g., `const count = 5`)

```typescript
function processData(items: number[]): number[] {
  return items.map(x => x * 2);
}

interface User {
  id: string;
  email: string;
  age?: number;
}
```

## Code Structure

- **Max 25 lines per function** (100 lines hard limit for components)
- **Max 300-500 lines per file**
- **Single Responsibility Principle**
- JSDoc for public APIs

```typescript
/**
 * Validates user input data.
 * @param data - User input object
 * @returns True if valid
 * @throws {ValidationError} If data structure is invalid
 */
function validateInput(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) {
    throw new ValidationError('Invalid data structure');
  }
  return true;
}
```

## Error Handling

- Use custom error classes
- Catch specific error types
- Include actionable messages

```typescript
class DataProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataProcessingError';
  }
}

async function processFile(filePath: string): Promise<Data> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DataProcessingError(`Invalid JSON in ${filePath}: ${error.message}`);
    }
    throw new DataProcessingError(`Failed to read file: ${filePath}`);
  }
}
```

## Naming Conventions

| Element | Convention | Example |
|---------|------------|---------|
| Variables/functions | `camelCase` | `userId`, `getUser()` |
| Classes/interfaces | `PascalCase` | `UserService`, `AuthContextType` |
| Constants | `UPPER_SNAKE_CASE` | `MAX_RETRIES`, `API_BASE_URL` |
| Private members | `#private` | `#cache`, `#validate()` |
| Booleans | `is`, `has`, `should` | `isActive`, `hasAccess` |

## Import Organization

```typescript
// Node.js built-ins
import * as fs from 'fs/promises';

// Third-party packages
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';

// Local imports
import { config } from '@/config';
import { User } from './types';
```

## String Interpolation

Use template literals exclusively:

```typescript
const message = `Hello, ${name}!`;
const url = `${API_BASE}/tenants/${tenantId}/resources`;
```

## Security

**Never hardcode secrets:**
```typescript
const API_KEY = process.env.API_KEY;
if (!API_KEY) throw new Error('API_KEY not set');
```

**Validate input with Zod:**
```typescript
const UserSchema = z.object({
  email: z.string().email(),
  age: z.number().int().positive().optional(),
  role: z.enum(['admin', 'user', 'guest']),
});
type User = z.infer<typeof UserSchema>;
```

**Avoid `eval` and `new Function()`.**

## tsconfig.json (Recommended)

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "strict": true,
    "noImplicitAny": true,
    "strictNullChecks": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noImplicitReturns": true,
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true
  }
}
```

## Linting and Formatting

Every TypeScript/JavaScript component **must** include ESLint and pass with zero warnings in CI (see `rules/base/code-quality.md`).

### ESLint Configuration (`eslint.config.js`)

Use the flat config format (ESLint 9+):

```javascript
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/explicit-function-return-type": "warn",
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    ignores: ["dist/", "build/", "node_modules/", "*.config.js"],
  },
);
```

For React components, add `eslint-plugin-react-hooks`:

```javascript
import reactHooks from "eslint-plugin-react-hooks";

// Add to the config array:
{
  plugins: { "react-hooks": reactHooks },
  rules: {
    ...reactHooks.configs.recommended.rules,
  },
}
```

### Prettier Configuration (`.prettierrc`)

```json
{
  "semi": true,
  "singleQuote": false,
  "tabWidth": 2,
  "trailingComma": "all",
  "printWidth": 100
}
```

### Required `package.json` Scripts

Every TS/JS component must expose these scripts:

```json
{
  "scripts": {
    "lint": "eslint src/ --ext .ts,.tsx",
    "lint:fix": "eslint src/ --ext .ts,.tsx --fix",
    "format": "prettier --write src/",
    "format:check": "prettier --check src/",
    "typecheck": "tsc --noEmit"
  }
}
```

### Running Locally

```bash
npm run format        # Auto-fix formatting
npm run lint          # Check for lint errors
npm run typecheck     # Check for type errors
```

Run all three before every commit. CI runs `format:check`, `lint`, and `typecheck` -- all must pass.

## Modern Features to Prefer

- **Optional chaining:** `user?.profile?.email`
- **Nullish coalescing:** `config.timeout ?? DEFAULT_TIMEOUT`
- **Destructuring:** `const { firstName, email } = user`
- **Spread operator:** `const updated = { ...user, isActive: true }`
- **Type guards:** `function isString(v: unknown): v is string { return typeof v === 'string'; }`
- **Discriminated unions:** `type Result = { success: true; data: T } | { success: false; error: string }`
