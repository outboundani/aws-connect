/**
 * Canonical OutboundIQ campaign-id derivation shared across the workflow
 * handlers. The `-inbound`/`-outbound` suffixes are defined here ONCE so the
 * ani-lookup and number-import handlers cannot drift. This file is duplicated
 * verbatim in each self-contained workflow component; a drift-guard test fails
 * if the copies ever differ.
 */

export const INBOUND_CAMPAIGN_SUFFIX = "-inbound";
export const OUTBOUND_CAMPAIGN_SUFFIX = "-outbound";

/** OutboundIQ inbound campaign id derived from a Connect instance id. */
export function inboundCampaignId(instanceId: string): string {
  return `${instanceId}${INBOUND_CAMPAIGN_SUFFIX}`;
}

/** OutboundIQ outbound campaign id derived from a Connect instance id. */
export function outboundCampaignId(instanceId: string): string {
  return `${instanceId}${OUTBOUND_CAMPAIGN_SUFFIX}`;
}
