#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { LambdasStack } from "../lib/stacks/lambdas-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");

const envName = app.node.tryGetContext("environment") ?? "dev";
const config = getEnvironmentConfig(envName);

new LambdasStack(app, `${config.prefix}-lambdas`, {
  env: config.awsEnv,
  config,
  description: "OutboundIQ campaign Lambdas: ANI lookup, post-call capture, reporting.",
});
