#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { CampaignStack } from "../lib/stacks/campaign-stack";
import { getEnvironmentConfig } from "../lib/config/environments";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");

const envName = app.node.tryGetContext("environment") ?? "dev";
const config = getEnvironmentConfig(envName);

new CampaignStack(app, `${config.prefix}-campaign`, {
  env: config.awsEnv,
  config,
  description: "OutboundIQ outbound campaign: contact flows, contact list, agentless campaign.",
});
