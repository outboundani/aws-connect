---
description: Testing strategy covering test types, TDD, coverage targets, mocking strategy, and CI integration
tags: [testing, tdd, pytest, jest, coverage]
globs: ["**/test_*.py", "**/tests/**", "**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts"]
compatible_tools: [cursor, claude-code, copilot]
alwaysApply: true
---

# Testing Strategy

> Adapted from [PaulDuvall/centralized-rules](https://github.com/PaulDuvall/centralized-rules)

## Core Rule: Never Proceed with Failing Tests

All tests must pass before moving forward, marking tasks complete, or claiming work is done.

- If tests fail after writing code -- fix the code
- If tests fail after refactoring -- fix the refactoring
- If tests fail after adding features -- fix the features
- **Never** say "done" with failing tests

## What to Test

| Test | Don't Test |
|------|------------|
| Business logic and algorithms | Third-party library internals |
| Edge cases and boundary conditions | Framework code (unless customized) |
| Error handling paths | Auto-generated code |
| Integration points between components | Simple getters/setters with no logic |
| Critical user workflows (E2E) | |

## Test Types

| Type | Purpose | Speed | When to Use |
|------|---------|-------|-------------|
| **Unit** | Test individual functions in isolation | Fast (<100ms) | Pure logic, algorithms, data transformations |
| **Integration** | Test components working together | Moderate (<5s) | DB operations, API calls, Lambda handlers |
| **E2E** | Test complete user workflows | Slow (>1s) | Critical user journeys, acceptance criteria |

### Testing Pyramid

```
         ┌─────────┐
         │   E2E   │  10%: Few, slow, high confidence
         └─────────┘
      ┌───────────────┐
      │  Integration  │  20%: Some, moderate speed
      └───────────────┘
 ┌──────────────────────┐
 │        Unit          │  70%: Many, fast, focused
 └──────────────────────┘
```

## Test Structure Pattern (AAA)

```python
def test_tenant_authorization_rejects_wrong_tenant():
    # ARRANGE - Set up test data
    event = make_api_event(
        user_groups=["tenant:abc", "role:user"],
        path_params={"tenantId": "xyz"}
    )

    # ACT - Perform the action
    with pytest.raises(ForbiddenError):
        authorize_tenant_access(event)

    # ASSERT is implicit (the exception was raised)
```

## Test Naming

**Pattern**: `test_<what>_<condition>_<expected_result>`

| Good | Bad |
|------|-----|
| `test_authorize_tenant_access_wrong_tenant_raises_forbidden` | `test_function_1` |
| `test_create_form_missing_title_returns_400` | `test_forms` |
| `test_websocket_connect_valid_jwt_stores_connection` | `test_it_works` |

## TDD: Red-Green-Refactor

1. **RED**: Write a failing test that describes the desired behavior
2. **GREEN**: Write the minimal code to make it pass
3. **REFACTOR**: Improve the code while keeping tests green

## When to Mock vs Use Real Dependencies

| Mock | Use Real |
|------|----------|
| External API calls | Code you own (in integration tests) |
| DynamoDB operations (unit tests) | Simple data structures |
| S3 operations | Pure functions with no side effects |
| Time-dependent operations | DynamoDB operations (integration tests with moto) |
| Third-party services | |

## Coverage Targets

| Project Stage | Minimum | Goal |
|--------------|---------|------|
| MVP/POC | 40% | 50% |
| Pre-Production | 60% | 70% |
| Production | 80% | 90%+ |

### Running Coverage

```bash
# Python (pytest + coverage)
pytest --cov=backend --cov-report=html --cov-report=term

# JavaScript (Jest)
jest --coverage

# TypeScript (Vitest)
vitest run --coverage
```

## Testing in CI/CD

| Stage | Tests | Duration |
|-------|-------|----------|
| Pre-commit | Fast unit tests | <10s |
| PR/Merge | Full unit + integration | <5min |
| Post-merge | Complete suite | <15min |

## Test Data and Fixtures

### pytest Fixtures (Python)

```python
@pytest.fixture
def api_event():
    """Create mock API Gateway event."""
    return {
        "requestContext": {
            "authorizer": {
                "claims": {
                    "sub": "user-123",
                    "cognito:groups": ["tenant:abc", "role:user"]
                }
            }
        },
        "pathParameters": {"tenantId": "abc"},
        "body": None
    }

@pytest.fixture
def dynamodb_table():
    """Create mock DynamoDB table for testing."""
    with mock_dynamodb():
        dynamodb = boto3.resource("dynamodb", region_name="us-east-1")
        table = dynamodb.create_table(
            TableName="test-table",
            KeySchema=[
                {"AttributeName": "PK", "KeyType": "HASH"},
                {"AttributeName": "SK", "KeyType": "RANGE"}
            ],
            AttributeDefinitions=[
                {"AttributeName": "PK", "AttributeType": "S"},
                {"AttributeName": "SK", "AttributeType": "S"}
            ],
            BillingMode="PAY_PER_REQUEST"
        )
        table.wait_until_exists()
        yield table
```

## Handling Flaky Tests

| Cause | Solution |
|-------|----------|
| Race conditions | Use synchronization primitives |
| Time-dependent logic | Mock time with `freeze_time` |
| External dependencies | Mock external services |
| Shared state | Isolate with fixtures and cleanup |

## Critical Checklist

**Before committing:**
- [ ] All tests pass locally
- [ ] New features have tests
- [ ] Bug fixes have regression tests
- [ ] Coverage meets minimum threshold
- [ ] No skipped tests without justification

**Before deploying:**
- [ ] All CI tests pass
- [ ] Integration tests pass
- [ ] No flaky tests failing intermittently
