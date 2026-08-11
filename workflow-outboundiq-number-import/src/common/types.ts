import { z } from "zod";

/**
 * OutboundIQ Create/Update ANI API (`POST`/`PUT /custom/anis`) request payload.
 * See https://docs.outboundiq.cloud/reference/custom/
 *
 * Only USA/Canada (`+1`) and UK (`+44`) are supported regions. `number` is the
 * subscriber number WITHOUT the country code.
 */
export const CreateAniRequestSchema = z.object({
  country_code: z.enum(["+1", "+44"]),
  number: z.string().min(1),
  inbound_group_id: z.string().min(1),
  is_branded: z.boolean().optional(),
  brand_name: z.string().optional(),
  carrier_id: z.string().optional(),
});
export type CreateAniRequest = z.infer<typeof CreateAniRequestSchema>;

/**
 * OutboundIQ Create/Update Campaign API (`POST`/`PUT /custom/campaigns`) payload.
 * `id` is the caller's internal identifier; `inbound_pool_id` optionally links an
 * Outbound campaign to an Inbound pool/campaign.
 */
export const CampaignRequestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(["Inbound", "Outbound", "Blended"]),
  inbound_pool_id: z.string().optional(),
});
export type CampaignRequest = z.infer<typeof CampaignRequestSchema>;

/**
 * OutboundIQ Create/Update Dispo API (`POST`/`PUT /custom/dispos`) payload.
 * `id` is the caller's internal identifier; `name` is what `POST /dials` matches
 * on via `disposition_name`. The values themselves live in `common/dispositions`.
 */
export const DispositionRequestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(["System", "Agent"]),
  contact: z.boolean(),
  success: z.boolean(),
});
export type DispositionRequest = z.infer<typeof DispositionRequestSchema>;
