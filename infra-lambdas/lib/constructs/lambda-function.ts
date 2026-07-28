import { Construct } from "constructs";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import { EnvironmentConfig } from "../config/environments";
import { resourceName } from "../config/naming";

const COMPONENT_TYPE = "workflow";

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
        // @aws-sdk/* is provided by the Node.js 20 Lambda runtime.
        externalModules: ["@aws-sdk/*"],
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
