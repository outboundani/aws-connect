# infra-connect-admin

CDK app for Amazon Connect administration objects. Depends on [`infra-connect`](../infra-connect/) (reads the instance ARN from SSM).

## What it creates

- **Hours of operation** (Mon-Fri 09:00-17:00 ET)
- **Queue** `dev-connect-poc-queue`
- **Routing profile** (VOICE, concurrency 1) with the queue as default outbound
- **Security profile** (`BasicAgentAccess`, `OutboundCallAccess`)
- **Sample agent** — created only when a password is supplied (see below)
- SSM output: `/dev/connect-poc/connect/queue-arn`

> The outbound campaign is agentless, so the queue and agent exist per the project brief but are not used for live call routing.

## Sample agent password

`CONNECT_MANAGED` users require a password. To avoid hardcoding credentials, the sample agent is created only when a password is provided:

```bash
npx cdk deploy --context environment=dev --context agentPassword='S0me-Strong-Passw0rd!'
# or
SAMPLE_AGENT_PASSWORD='S0me-Strong-Passw0rd!' npx cdk deploy --context environment=dev
```

Without it, all other resources deploy and an info annotation notes the agent was skipped.

## Commands

```bash
npm install
npm run typecheck && npm run lint && npm test
npx cdk deploy --context environment=dev
```

## Depends on

- [`infra-connect`](../infra-connect/) — instance ARN via `/dev/connect-poc/connect/instance-arn`.
