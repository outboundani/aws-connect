import {
  ConnectClient,
  DescribeInstanceCommand,
  ListPhoneNumbersV2Command,
  type ListPhoneNumbersSummary,
} from "@aws-sdk/client-connect";
import {
  upsertAni,
  upsertCampaign,
  upsertDisposition,
  type UpsertOutcome,
} from "../../common/outboundiqClient";
import {
  inboundCampaignId,
  inboundCampaignName,
  outboundCampaignId,
  outboundCampaignName,
} from "../../common/campaignIds";
import { SYSTEM_DISPOSITIONS } from "../../common/dispositions";
import { AuthenticationError } from "../../common/errors";
import { Logger } from "../../common/logger";
import { emitMetric, standardDimensions } from "../../common/metrics";
import type { CampaignRequest, CreateAniRequest } from "../../common/types";

const HANDLER = "number-import";
const DIMENSIONS = standardDimensions(HANDLER);

/** Optional manual-invoke overrides. Empty `{}` uses the deploy-time defaults. */
export interface NumberImportEvent {
  /** Connect instance id to import; defaults to CONNECT_INSTANCE_ID. */
  instanceId?: string;
  /** When true, fetch and map numbers but do not write to the OutboundIQ API. */
  dryRun?: boolean;
}

export interface NumberImportSummary {
  fetched: number;
  created: number;
  updated: number;
  skipped: number;
  errors: number;
  campaignsEnsured: number;
  dispositionsCreated: number;
  dispositionsUpdated: number;
  dryRun: boolean;
}

let connectClient: ConnectClient | undefined;

function connect(): ConnectClient {
  connectClient ??= new ConnectClient({});
  return connectClient;
}

/**
 * Splits an E.164 number (e.g. `+15611234567`) into the OutboundIQ ANI
 * `country_code` (`+1` or `+44`) and subscriber `number` (without country code).
 * Returns `undefined` for regions OutboundIQ does not support.
 */
export function parseE164(
  phoneNumber: string,
): { country_code: "+1" | "+44"; number: string } | undefined {
  const trimmed = phoneNumber.trim();
  if (trimmed.startsWith("+1")) {
    return { country_code: "+1", number: trimmed.slice(2).replace(/\D/g, "") };
  }
  if (trimmed.startsWith("+44")) {
    return { country_code: "+44", number: trimmed.slice(3).replace(/\D/g, "") };
  }
  return undefined;
}

/** Resolves the Connect instance alias, falling back to the instance id. */
async function resolveInstanceAlias(instanceId: string, log: Logger): Promise<string> {
  const result = await connect().send(new DescribeInstanceCommand({ InstanceId: instanceId }));
  const alias = result.Instance?.InstanceAlias?.trim();
  if (!alias) {
    log.warning("instance has no alias; using instance id as the campaign name base");
    return instanceId;
  }
  return alias;
}

async function listAllNumbers(instanceId: string, log: Logger): Promise<ListPhoneNumbersSummary[]> {
  const numbers: ListPhoneNumbersSummary[] = [];
  let nextToken: string | undefined;
  do {
    const result = await connect().send(
      new ListPhoneNumbersV2Command({
        InstanceId: instanceId,
        MaxResults: 1000,
        NextToken: nextToken,
      }),
    );
    numbers.push(...(result.ListPhoneNumbersSummaryList ?? []));
    nextToken = result.NextToken;
  } while (nextToken);

  log.info("fetched claimed phone numbers", { count: numbers.length });
  return numbers;
}

/**
 * Upserts the disposition registry. Every entry is attempted even if some fail,
 * because a missing dispo only breaks the dials that resolve to that one name.
 * Counted into `summary.errors` so the invocation still fails at the end.
 */
async function ensureDispositions(
  summary: NumberImportSummary,
  dryRun: boolean,
  log: Logger,
): Promise<void> {
  if (dryRun) {
    log.info("dry-run: would upsert dispositions", {
      count: SYSTEM_DISPOSITIONS.length,
      names: SYSTEM_DISPOSITIONS.map((disposition) => disposition.name),
    });
    return;
  }

  for (const disposition of SYSTEM_DISPOSITIONS) {
    try {
      const outcome: UpsertOutcome = await upsertDisposition(disposition);
      if (outcome === "created") {
        summary.dispositionsCreated += 1;
        emitMetric("DispoCreated", 1, "Count", DIMENSIONS);
      } else {
        summary.dispositionsUpdated += 1;
        emitMetric("DispoUpdated", 1, "Count", DIMENSIONS);
      }
    } catch (error) {
      summary.errors += 1;
      log.error("failed to upsert disposition; dials resolving to it will be rejected", {
        disposition_id: disposition.id,
        disposition_name: disposition.name,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof AuthenticationError) {
        emitMetric("AuthFailure", 1, "Count", DIMENSIONS);
      } else {
        emitMetric("DispoError", 1, "Count", DIMENSIONS);
      }
    }
  }

  log.info("ensured dispositions", {
    created: summary.dispositionsCreated,
    updated: summary.dispositionsUpdated,
    expected: SYSTEM_DISPOSITIONS.length,
  });
}

export async function handler(event: NumberImportEvent = {}): Promise<NumberImportSummary> {
  const log = new Logger({ handler: HANDLER });
  const dryRun = event.dryRun ?? false;
  const summary: NumberImportSummary = {
    fetched: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    campaignsEnsured: 0,
    dispositionsCreated: 0,
    dispositionsUpdated: 0,
    dryRun,
  };
  log.info("number-import invoked", { dryRun });

  const instanceId = event.instanceId ?? process.env.CONNECT_INSTANCE_ID;
  if (!instanceId) {
    log.error(
      "no Connect instance id available (set CONNECT_INSTANCE_ID or pass instanceId); aborting import",
    );
    emitMetric("MissingInstanceId", 1, "Count", DIMENSIONS);
    // Throw so the invocation fails and the Lambda Errors alarm fires, rather
    // than returning a success payload that an operator has to read to notice.
    throw new Error(
      "no Connect instance id available (set CONNECT_INSTANCE_ID or pass instanceId)",
    );
  }

  const inboundGroupId = inboundCampaignId(instanceId);
  const outboundGroupId = outboundCampaignId(instanceId);

  // Ensure the OutboundIQ campaigns exist before importing ANIs; abort on failure
  // since ANI creates would otherwise be rejected for a missing campaign.
  try {
    const alias = await resolveInstanceAlias(instanceId, log);
    const inboundCampaign: CampaignRequest = {
      id: inboundGroupId,
      name: inboundCampaignName(alias),
      type: "Inbound",
    };
    const outboundCampaign: CampaignRequest = {
      id: outboundGroupId,
      name: outboundCampaignName(alias),
      type: "Outbound",
      inbound_pool_id: inboundGroupId,
    };

    if (dryRun) {
      log.info("dry-run: would ensure campaigns", { inboundCampaign, outboundCampaign });
    } else {
      await upsertCampaign(inboundCampaign);
      summary.campaignsEnsured += 1;
      await upsertCampaign(outboundCampaign);
      summary.campaignsEnsured += 1;
      emitMetric("CampaignEnsured", summary.campaignsEnsured, "Count", DIMENSIONS);
      log.info("ensured campaigns", { inboundGroupId, outboundGroupId });
    }
  } catch (error) {
    log.error("failed to ensure OutboundIQ campaigns; aborting import", {
      instance_id: instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    emitMetric("CampaignError", 1, "Count", DIMENSIONS);
    // Abort loudly: campaigns are a prerequisite for ANI creates.
    throw error instanceof Error ? error : new Error(String(error));
  }

  // OutboundIQ rejects a `POST /dials` whose disposition does not already exist,
  // so registering these is what makes the post-call pipeline work at all. They
  // gate dial reporting rather than the ANI creates below, so a failure is
  // counted and the import continues; the end-of-run throw still surfaces it.
  await ensureDispositions(summary, dryRun, log);

  let numbers: ListPhoneNumbersSummary[];
  try {
    numbers = await listAllNumbers(instanceId, log);
  } catch (error) {
    // Campaigns were already ensured at this point; surface the partial state.
    log.error("failed to list Connect phone numbers; aborting after campaigns ensured", {
      instance_id: instanceId,
      campaigns_ensured: summary.campaignsEnsured,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error instanceof Error ? error : new Error(String(error));
  }
  summary.fetched = numbers.length;
  emitMetric("NumbersFetched", numbers.length, "Count", DIMENSIONS);

  for (const entry of numbers) {
    const phoneNumber = entry.PhoneNumber;
    if (!phoneNumber) {
      summary.skipped += 1;
      continue;
    }

    const parsed = parseE164(phoneNumber);
    if (!parsed || !parsed.number) {
      log.warning("skipping unsupported phone number region", { phone_number: phoneNumber });
      summary.skipped += 1;
      emitMetric("AniSkipped", 1, "Count", DIMENSIONS);
      continue;
    }

    const ani: CreateAniRequest = {
      country_code: parsed.country_code,
      number: parsed.number,
      inbound_group_id: inboundGroupId,
    };

    if (dryRun) {
      log.info("dry-run: would upsert ANI", { ...ani });
      continue;
    }

    try {
      const outcome: UpsertOutcome = await upsertAni(ani);
      if (outcome === "created") {
        summary.created += 1;
        emitMetric("AniCreated", 1, "Count", DIMENSIONS);
      } else {
        summary.updated += 1;
        emitMetric("AniUpdated", 1, "Count", DIMENSIONS);
      }
    } catch (error) {
      summary.errors += 1;
      log.error("failed to upsert ANI", {
        phone_number: phoneNumber,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof AuthenticationError) {
        emitMetric("AuthFailure", 1, "Count", DIMENSIONS);
      } else {
        emitMetric("AniError", 1, "Count", DIMENSIONS);
      }
    }
  }

  log.info("number-import complete", { ...summary });

  // Surface partial failures as an invocation error (after logging the full
  // summary) so the Lambda Errors alarm fires; the per-ANI and per-disposition
  // error metrics above still record the granular counts.
  if (summary.errors > 0) {
    throw new Error(
      `number-import completed with ${summary.errors} error(s) across ${SYSTEM_DISPOSITIONS.length} disposition(s) and ${summary.fetched} number(s) fetched`,
    );
  }

  return summary;
}
