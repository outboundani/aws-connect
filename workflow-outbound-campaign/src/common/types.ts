import { z } from "zod";

/**
 * OutboundIQ Assignment API (`POST /assignment`) request payload.
 * See https://docs.outboundiq.cloud/reference/assignment/
 */
export const AssignAniRequestSchema = z.object({
  prospect_phone: z.string().min(10).max(15),
  prospect_zip: z.string().optional(),
  dialer_campaign: z.string().optional(),
  real_time: z.boolean().optional(),
  e164: z.boolean().optional(),
});
export type AssignAniRequest = z.infer<typeof AssignAniRequestSchema>;

/** OutboundIQ Assignment API success/failure response. */
export const AssignAniResponseSchema = z.object({
  success: z.boolean(),
  ani: z.string().optional(),
  message: z.string().optional(),
});
export type AssignAniResponse = z.infer<typeof AssignAniResponseSchema>;

/**
 * OutboundIQ Dials API (`POST /dials`) request payload.
 * See https://docs.outboundiq.cloud/reference/dials/
 */
export const PostDialRequestSchema = z.object({
  campaign_id: z.string(),
  campaign_name: z.string(),
  agent_name: z.string(),
  from_number: z.string(),
  disposition_name: z.string(),
  to_number: z.string(),
  datetime: z.string(),
  call_direction: z.string(),
  zip: z.string(),
  sys_created_date_original: z.string(),
  total_dial_attempts: z.union([z.string(), z.number()]),
  skill_name: z.string(),
  lead_source: z.string(),
  dial_id: z.string().optional(),
});
export type PostDialRequest = z.infer<typeof PostDialRequestSchema>;

/** OutboundIQ Dials API response. */
export const PostDialResponseSchema = z.object({
  message: z.string(),
});
export type PostDialResponse = z.infer<typeof PostDialResponseSchema>;
