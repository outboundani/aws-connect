import { Environment } from "aws-cdk-lib";

export interface EnvironmentConfig {
  envName: string;
  projectName: string;
  prefix: string;
  awsEnv: Environment;
  logRetentionDays: number;
  lambdaMemoryMb: number;
  enableXray: boolean;
  /** Optional email subscribed to the alarm SNS topic. */
  alarmSnsEmail?: string;
  /**
   * A supplied `ALARM_SNS_EMAIL` that was rejected as malformed. The stack warns
   * and reports it rather than handing it to SNS, which would fail the deploy.
   */
  alarmSnsEmailRejected?: string;
}

const PROJECT_NAME = "connect-poc";

// One address, no whitespace. Also rejects comma/semicolon-separated lists,
// since `[^\s@]` excludes the second `@` such a value would contain.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Splits `ALARM_SNS_EMAIL` into a usable address and a rejected one. The value
 * comes from a GitHub Actions variable an operator types by hand, and an
 * `AWS::SNS::Subscription` with a malformed endpoint fails the stack. Since the
 * subscription is an optional convenience, a bad value is dropped (and surfaced)
 * instead of blocking the deploy.
 */
export function resolveAlarmSnsEmail(raw: string | undefined): {
  alarmSnsEmail?: string;
  alarmSnsEmailRejected?: string;
} {
  const value = raw?.trim();
  if (!value) return {};
  return EMAIL_PATTERN.test(value) ? { alarmSnsEmail: value } : { alarmSnsEmailRejected: value };
}

// NOTE: account/region are TBD placeholders for this POC. They resolve from the
// CDK default environment (CDK_DEFAULT_ACCOUNT / CDK_DEFAULT_REGION set by the
// CLI from your AWS credentials) when not hardcoded here. To pin them, replace
// `process.env.CDK_DEFAULT_ACCOUNT` with the target account id.
const configs: Record<string, EnvironmentConfig> = {
  dev: {
    envName: "dev",
    projectName: PROJECT_NAME,
    prefix: `dev-${PROJECT_NAME}`,
    awsEnv: {
      account: process.env.CDK_DEFAULT_ACCOUNT,
      region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
    },
    logRetentionDays: 7,
    lambdaMemoryMb: 256,
    enableXray: true,
    // Set to create the alarm subscription at deploy time instead of running
    // `aws sns subscribe` by hand. The pipeline passes the ALARM_SNS_EMAIL
    // repository variable; leaving it unset only means no subscriber.
    ...resolveAlarmSnsEmail(process.env.ALARM_SNS_EMAIL),
  },
};

export function getEnvironmentConfig(envName: string): EnvironmentConfig {
  const config = configs[envName];
  if (!config) {
    throw new Error(`Unknown environment: ${envName}. Valid: ${Object.keys(configs).join(", ")}`);
  }
  return config;
}
