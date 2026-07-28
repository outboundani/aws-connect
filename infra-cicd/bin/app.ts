#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { CicdStack } from "../lib/stacks/cicd-stack";
import { getCicdSettings } from "../lib/config/settings";

const app = new App();
Tags.of(app).add("aws-apn-id", "pc:4clxv3gtkl5hkeppjsamdk6ee");

const settings = getCicdSettings(app);

new CicdStack(app, `dev-${settings.projectName}-cicd`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
  },
  settings,
  description: "GitHub OIDC provider + scoped deploy role for the OutboundIQ POC.",
});
