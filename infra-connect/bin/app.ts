#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { ConnectStack } from "../lib/stacks/connect-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");

const envName = app.node.tryGetContext("environment") ?? "dev";
const config = getEnvironmentConfig(envName);

new ConnectStack(app, `${config.prefix}-connect`, {
  env: config.awsEnv,
  config,
  description: "Amazon Connect instance (outbound enabled) for the OutboundIQ POC.",
});
