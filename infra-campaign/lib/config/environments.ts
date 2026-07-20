import { Environment } from "aws-cdk-lib";

export interface EnvironmentConfig {
  envName: string;
  projectName: string;
  prefix: string;
  awsEnv: Environment;
}

const PROJECT_NAME = "connect-poc";

// account/region resolve from the CDK default environment (CLI credentials).
const configs: Record<string, EnvironmentConfig> = {
  dev: {
    envName: "dev",
    projectName: PROJECT_NAME,
    prefix: `dev-${PROJECT_NAME}`,
    awsEnv: {
      account: process.env.CDK_DEFAULT_ACCOUNT,
      region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
    },
  },
};

export function getEnvironmentConfig(envName: string): EnvironmentConfig {
  const config = configs[envName];
  if (!config) {
    throw new Error(`Unknown environment: ${envName}. Valid: ${Object.keys(configs).join(", ")}`);
  }
  return config;
}
