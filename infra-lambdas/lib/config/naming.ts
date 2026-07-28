import { EnvironmentConfig } from "./environments";

/** `{env}-{project}-{resource}`, e.g. dev-connect-poc-post-call. */
export function resourceName(config: EnvironmentConfig, resource: string): string {
  return `${config.prefix}-${resource}`;
}

/** `/{env}/{project}/{key}` SSM parameter path. */
export function ssmParamPath(config: EnvironmentConfig, key: string): string {
  return `/${config.envName}/${config.projectName}/${key}`;
}

/** Prefix passed to Lambdas so they can read runtime SSM params: `/{env}/{project}`. */
export function ssmParamPrefix(config: EnvironmentConfig): string {
  return `/${config.envName}/${config.projectName}`;
}
