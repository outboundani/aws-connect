#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { ConnectAdminStack } from "../lib/stacks/connect-admin-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");

const envName = app.node.tryGetContext("environment") ?? "dev";
const config = getEnvironmentConfig(envName);

new ConnectAdminStack(app, `${config.prefix}-connect-admin`, {
  env: config.awsEnv,
  config,
  description:
    "Amazon Connect admin objects (hours, queue, routing/security profiles, sample agent).",
});
