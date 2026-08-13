/**
 * Canonical OutboundIQ campaign-id and campaign-name derivation shared across
 * the workflow handlers. The `-inbound`/`-outbound` suffixes are defined here
 * ONCE so the ani-lookup and number-import handlers cannot drift. This file is
 * duplicated verbatim in each self-contained workflow component; a drift-guard
 * test fails if the copies ever differ.
 *
 * The names matter as much as the ids: number-import registers each campaign
 * under `<alias> Inbound`/`<alias> Outbound`, and OutboundIQ will accept a dial
 * carrying a `campaign_name` that matches nothing without ever surfacing it in
 * the dashboard. So post-call must report the same name number-import created,
 * which is only guaranteed if both derive it here.
 */

export const INBOUND_CAMPAIGN_SUFFIX = "-inbound";
export const OUTBOUND_CAMPAIGN_SUFFIX = "-outbound";

export const INBOUND_CAMPAIGN_NAME_SUFFIX = " Inbound";
export const OUTBOUND_CAMPAIGN_NAME_SUFFIX = " Outbound";

/** OutboundIQ inbound campaign id derived from a Connect instance id. */
export function inboundCampaignId(instanceId: string): string {
  return `${instanceId}${INBOUND_CAMPAIGN_SUFFIX}`;
}

/** OutboundIQ outbound campaign id derived from a Connect instance id. */
export function outboundCampaignId(instanceId: string): string {
  return `${instanceId}${OUTBOUND_CAMPAIGN_SUFFIX}`;
}

/** OutboundIQ inbound campaign name derived from a Connect instance alias. */
export function inboundCampaignName(instanceAlias: string): string {
  return `${instanceAlias}${INBOUND_CAMPAIGN_NAME_SUFFIX}`;
}

/** OutboundIQ outbound campaign name derived from a Connect instance alias. */
export function outboundCampaignName(instanceAlias: string): string {
  return `${instanceAlias}${OUTBOUND_CAMPAIGN_NAME_SUFFIX}`;
}
