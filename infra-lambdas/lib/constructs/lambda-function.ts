import { Construct } from "constructs";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import { EnvironmentConfig } from "../config/environments";
import { resourceName } from "../config/naming";

const COMPONENT_TYPE = "workflow";

/**
 * AWS SDK clients taken from the Node.js 20 runtime instead of the bundle.
 * `@aws-sdk/client-connect` is deliberately absent: the handlers read
 * `DescribeContact` response fields added to the API in 2024 or later, and the
 * SDK minor version in the runtime is chosen by AWS, not by us. A v3
 * deserializer silently drops response members its model does not know, so an
 * older runtime SDK would return contacts with no phone numbers and every dial
 * would be skipped. Bundling the Connect client pins the model to this repo's
 * lockfile.
 */
const RUNTIME_PROVIDED_MODULES = [
  "@aws-sdk/client-sqs",
  "@aws-sdk/client-ssm",
  "@aws-sdk/client-secrets-manager",
];

export interface CampaignLambdaProps {
  config: EnvironmentConfig;
  /** kebab-case handler name, e.g. "ani-lookup". */
  handlerName: string;
  /** Workflow component that owns the handler; sets the COMPONENT_NAME env var. */
  componentName?: string;
  /** Path to the handler .ts entry file (absolute or relative to cwd). */
  entry: string;
  /** Monorepo root that both this app and the handler entry live under. */
  projectRoot: string;
  /** Lockfile of the component that owns the handler code. */
  depsLockFilePath: string;
  timeout?: Duration;
  memorySize?: number;
  environment?: Record<string, string>;
}

/**
 * L3 wrapper around NodejsFunction (esbuild-bundled) with project conventions:
 * naming, log group with env-specific retention, X-Ray tracing, and the shared
 * logging/metrics context env vars. The shared `src/common` code is bundled
 * automatically by esbuild via the handler's imports.
 */
export class CampaignLambda extends Construct {
  public readonly function: NodejsFunction;

  constructor(scope: Construct, id: string, props: CampaignLambdaProps) {
    super(scope, id);

    const funcName = resourceName(props.config, `${COMPONENT_TYPE}-${props.handlerName}`);

    const logGroup = new logs.LogGroup(this, "LogGroup", {
      logGroupName: `/aws/lambda/${funcName}`,
      retention: props.config.logRetentionDays,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.function = new NodejsFunction(this, "Function", {
      functionName: funcName,
      entry: props.entry,
      projectRoot: props.projectRoot,
      depsLockFilePath: props.depsLockFilePath,
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: props.timeout ?? Duration.seconds(30),
      memorySize: props.memorySize ?? props.config.lambdaMemoryMb,
      tracing: props.config.enableXray ? lambda.Tracing.ACTIVE : lambda.Tracing.DISABLED,
      logGroup,
      bundling: {
        format: OutputFormat.CJS,
        target: "node20",
        minify: false,
        sourceMap: true,
        externalModules: RUNTIME_PROVIDED_MODULES,
      },
      environment: {
        ENVIRONMENT: props.config.envName,
        PROJECT_NAME: props.config.projectName,
        COMPONENT_NAME: props.componentName ?? "workflow-outbound-campaign",
        HANDLER_NAME: props.handlerName,
        LOG_LEVEL: props.config.envName === "prod" ? "INFO" : "DEBUG",
        NODE_OPTIONS: "--enable-source-maps",
        ...props.environment,
      },
    });
  }
}
