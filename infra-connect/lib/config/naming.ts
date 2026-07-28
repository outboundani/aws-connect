import { EnvironmentConfig } from "./environments";

/** `{env}-{project}-{resource}`, e.g. dev-connect-poc-instance. */
export function resourceName(config: EnvironmentConfig, resource: string): string {
  return `${config.prefix}-${resource}`;
}

/** `/{env}/{project}/{key}` SSM parameter path. */
export function ssmParamPath(config: EnvironmentConfig, key: string): string {
  return `/${config.envName}/${config.projectName}/${key}`;
}
