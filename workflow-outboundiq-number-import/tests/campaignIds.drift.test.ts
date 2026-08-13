import { readFileSync } from "fs";
import { join } from "path";
import {
  inboundCampaignId,
  inboundCampaignName,
  outboundCampaignId,
  outboundCampaignName,
  INBOUND_CAMPAIGN_SUFFIX,
  INBOUND_CAMPAIGN_NAME_SUFFIX,
  OUTBOUND_CAMPAIGN_SUFFIX,
  OUTBOUND_CAMPAIGN_NAME_SUFFIX,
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
  "workflow-outbound-campaign",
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

  // These are the names this handler registers the campaigns under, and the
  // names post-call must reproduce for OutboundIQ to match a reported dial.
  it("derives inbound/outbound names from the shared suffixes", () => {
    expect(inboundCampaignName("acme-dev")).toBe(`acme-dev${INBOUND_CAMPAIGN_NAME_SUFFIX}`);
    expect(outboundCampaignName("acme-dev")).toBe(`acme-dev${OUTBOUND_CAMPAIGN_NAME_SUFFIX}`);
    expect(inboundCampaignName("acme-dev")).toBe("acme-dev Inbound");
    expect(outboundCampaignName("acme-dev")).toBe("acme-dev Outbound");
  });

  it("stays byte-identical to the outbound-campaign copy (no drift)", () => {
    const own = normalize(readFileSync(OWN, "utf8"));
    const sibling = normalize(readFileSync(SIBLING, "utf8"));
    expect(own).toBe(sibling);
  });
});
