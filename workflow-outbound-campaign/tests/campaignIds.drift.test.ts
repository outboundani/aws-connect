import { readFileSync } from "fs";
import { join } from "path";
import {
  inboundCampaignId,
  outboundCampaignId,
  INBOUND_CAMPAIGN_SUFFIX,
  OUTBOUND_CAMPAIGN_SUFFIX,
} from "../src/common/campaignIds";

// This module is duplicated verbatim in each self-contained workflow component
// so both handlers derive OutboundIQ campaign ids identically. This guard fails
// if the two copies ever drift. It lives in both components because CI only runs
// a component's job when that component changes.
const OWN = join(__dirname, "..", "src", "common", "campaignIds.ts");
const SIBLING = join(
  __dirname,
  "..",
  "..",
  "workflow-outboundiq-number-import",
  "src",
  "common",
  "campaignIds.ts",
);

function normalize(contents: string): string {
  return contents.replace(/\r\n/g, "\n");
}

describe("campaignIds", () => {
  it("derives inbound/outbound ids from the shared suffixes", () => {
    expect(inboundCampaignId("abc")).toBe(`abc${INBOUND_CAMPAIGN_SUFFIX}`);
    expect(outboundCampaignId("abc")).toBe(`abc${OUTBOUND_CAMPAIGN_SUFFIX}`);
    expect(inboundCampaignId("abc")).toBe("abc-inbound");
    expect(outboundCampaignId("abc")).toBe("abc-outbound");
  });

  it("stays byte-identical to the number-import copy (no drift)", () => {
    const own = normalize(readFileSync(OWN, "utf8"));
    const sibling = normalize(readFileSync(SIBLING, "utf8"));
    expect(own).toBe(sibling);
  });
});
