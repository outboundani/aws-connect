import {
  ConnectClient,
  DescribeContactCommand,
  GetContactAttributesCommand,
  UpdateContactAttributesCommand,
} from "@aws-sdk/client-connect";
import type { Logger } from "./logger";

/**
 * Contact attribute the ani-lookup handler writes and the post-call handler
 * reads back. Amazon Connect contact events never carry phone numbers, and the
 * queue's configured caller ID (the `SystemEndpoint` on the contact) is not the
 * per-prospect ANI the whisper flow actually presents, so the assigned ANI is
 * recorded on the contact to make it recoverable after the call.
 */
export const ASSIGNED_ANI_ATTRIBUTE = "outbound_ani";
export const ASSIGNED_ANI_STATUS_ATTRIBUTE = "outbound_ani_status";

/**
 * How long the ani-lookup handler waits for the attribute write. That handler
 * runs inside Amazon Connect's 8s flow-invoke limit, so the write is capped well
 * below it: a slow Connect API must cost the call nothing.
 */
const ATTRIBUTE_WRITE_TIMEOUT_MS = 700;

let connectClient: ConnectClient | undefined;

function connect(): ConnectClient {
  connectClient ??= new ConnectClient({});
  return connectClient;
}

/** Post-call view of a contact, assembled from the Connect APIs. */
export interface ContactDetails {
  /** `CustomerEndpoint` — the number that was dialed. */
  customerNumber?: string;
  /** `SystemEndpoint` — the outbound caller ID configured on the queue. */
  systemNumber?: string;
  answeringMachineDetectionStatus?: string;
  disconnectReason?: string;
  tags: Record<string, string>;
  attributes: Record<string, string>;
}

export interface ContactRef {
  instanceId: string;
  contactId: string;
  /** Attributes are keyed on the initial contact, not the current segment. */
  initialContactId: string;
}

/**
 * Fetches the contact fields OutboundIQ needs to attribute a dial. Amazon
 * Connect contact events omit phone numbers, so `DescribeContact` is the only
 * source for them and a failure here is fatal to the record (the caller retries
 * via EventBridge). Contact attributes only fill optional fields, so a failure
 * fetching them degrades quality rather than dropping the dial.
 */
export async function fetchContactDetails(ref: ContactRef, log: Logger): Promise<ContactDetails> {
  // Concurrent: neither read depends on the other, and fetchContactAttributes
  // never rejects, so a DescribeContact failure still surfaces on its own.
  const [contact, attributes] = await Promise.all([
    connect().send(
      new DescribeContactCommand({ InstanceId: ref.instanceId, ContactId: ref.contactId }),
    ),
    fetchContactAttributes(ref.instanceId, ref.initialContactId, log),
  ]);

  return {
    customerNumber: contact.Contact?.CustomerEndpoint?.Address,
    systemNumber: contact.Contact?.SystemEndpoint?.Address,
    answeringMachineDetectionStatus: contact.Contact?.AnsweringMachineDetectionStatus,
    disconnectReason: contact.Contact?.DisconnectReason,
    tags: contact.Contact?.Tags ?? {},
    attributes,
  };
}

async function fetchContactAttributes(
  instanceId: string,
  initialContactId: string,
  log: Logger,
): Promise<Record<string, string>> {
  try {
    const result = await connect().send(
      new GetContactAttributesCommand({
        InstanceId: instanceId,
        InitialContactId: initialContactId,
      }),
    );
    return result.Attributes ?? {};
  } catch (error) {
    // Warning, not debug: this failure is indistinguishable from a contact that
    // never recorded an ANI, so at the default INFO level it would silently
    // masquerade as one.
    log.warning("could not read contact attributes", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * Records the ANI assigned by OutboundIQ on the contact so the post-call
 * handler can report the number that was actually presented. Bounded by
 * `ATTRIBUTE_WRITE_TIMEOUT_MS`; the caller is expected to treat any rejection
 * as non-fatal and still return its ANI to the flow.
 */
export async function recordAssignedAni(
  instanceId: string,
  initialContactId: string,
  ani: string,
  status: string,
): Promise<void> {
  await connect().send(
    new UpdateContactAttributesCommand({
      InstanceId: instanceId,
      InitialContactId: initialContactId,
      Attributes: {
        [ASSIGNED_ANI_ATTRIBUTE]: ani,
        [ASSIGNED_ANI_STATUS_ATTRIBUTE]: status,
      },
    }),
    { abortSignal: AbortSignal.timeout(ATTRIBUTE_WRITE_TIMEOUT_MS) },
  );
}
