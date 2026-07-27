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
}

const PROJECT_NAME = "connect-poc";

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
    alarmSnsEmail: process.env.ALARM_SNS_EMAIL || undefined,
  },
};

export function getEnvironmentConfig(envName: string): EnvironmentConfig {
  const config = configs[envName];
  if (!config) {
    throw new Error(`Unknown environment: ${envName}. Valid: ${Object.keys(configs).join(", ")}`);
  }
  return config;
}
