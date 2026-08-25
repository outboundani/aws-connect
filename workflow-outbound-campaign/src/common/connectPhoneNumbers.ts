import { ConnectClient, ListPhoneNumbersV2Command } from "@aws-sdk/client-connect";
import type { Logger } from "./logger";

/**
 * Amazon Connect validates `PhoneNumberPrefix` against this pattern. A `+1`
 * E.164 number fits it exactly; a longer subscriber number (`+44...`) does not
 * and is rejected, so those are never sent.
 */
const PREFIX_PATTERN = /^\+?[0-9]{1,11}$/;

/**
 * Bounds the lookup well below Amazon Connect's 8s flow-invoke limit. The ANI
 * itself is already in hand by this point, so a slow Connect API must cost the
 * dial its ARN rather than the whole invocation.
 */
const LOOKUP_TIMEOUT_MS = 1000;

/** A full number is its own longest prefix, so matches are few. */
const MAX_RESULTS = 10;

let connectClient: ConnectClient | undefined;

function connect(): ConnectClient {
  connectClient ??= new ConnectClient({});
  return connectClient;
}

/**
 * Claimed numbers are a small, stable pool, so each resolution is reused for the
 * lifetime of the execution environment. Failures are cached too: a number that
 * is not claimed on this instance costs one call per execution environment
 * rather than one per dial, and Connect throttling is this pipeline's first
 * scaling limit.
 */
const arnCache = new Map<string, string>();

/** Clears the resolved-ARN cache. Intended for tests. */
export function resetPhoneNumberArnCache(): void {
  arnCache.clear();
}

/**
 * Resolves an E.164 number claimed on the instance to its phone-number ARN,
 * which is the form a campaign flow's dial request needs (`SourceEndpoint` takes
 * `CONNECT_PHONENUMBER_ARN`; the whisper flow's caller ID takes E.164 and needs
 * none of this).
 *
 * Returns an empty string whenever the ARN cannot be established, which callers
 * pass through to the flow as "no override" so the dial falls back to the
 * configured source number.
 */
export async function resolvePhoneNumberArn(
  instanceId: string,
  phoneNumber: string,
  log: Logger,
): Promise<string> {
  const key = `${instanceId}:${phoneNumber}`;
  const hit = arnCache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  const arn = await lookup(instanceId, phoneNumber, log);
  arnCache.set(key, arn);
  return arn;
}

async function lookup(instanceId: string, phoneNumber: string, log: Logger): Promise<string> {
  if (!PREFIX_PATTERN.test(phoneNumber)) {
    log.warning("ani is too long to look up by prefix", { phone_number: phoneNumber });
    return "";
  }

  try {
    const result = await connect().send(
      new ListPhoneNumbersV2Command({
        InstanceId: instanceId,
        PhoneNumberPrefix: phoneNumber,
        MaxResults: MAX_RESULTS,
      }),
      { abortSignal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) },
    );
    // Prefix match, not exact: taking the first entry could return a different
    // claimed number and present the wrong caller ID.
    const arn = result.ListPhoneNumbersSummaryList?.find(
      (summary) => summary.PhoneNumber === phoneNumber,
    )?.PhoneNumberArn;

    if (!arn) {
      // Warning rather than debug: from the flow's perspective this is
      // indistinguishable from OutboundIQ assigning nothing.
      log.warning("assigned ani is not claimed on this instance in this region", {
        phone_number: phoneNumber,
      });
      return "";
    }
    return arn;
  } catch (error) {
    log.warning("could not resolve the assigned ani to a phone-number arn", {
      phone_number: phoneNumber,
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}
