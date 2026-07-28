import type { SQSEvent, SQSBatchResponse, SQSRecord } from "aws-lambda";
import { postDial } from "../../common/outboundiqClient";
import { AuthenticationError } from "../../common/errors";
import { Logger } from "../../common/logger";
import { emitMetric, standardDimensions } from "../../common/metrics";
import { PostDialRequestSchema } from "../../common/types";

const HANDLER = "reporting";
const DIMENSIONS = standardDimensions(HANDLER);

/**
 * SQS consumer that posts queued dial records to the OutboundIQ Dials API.
 * Uses partial-batch-failure reporting: only records that fail are returned in
 * `batchItemFailures`, so SQS retries them individually (and eventually routes
 * to the DLQ after maxReceiveCount).
 */
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const log = new Logger({ handler: HANDLER });
  const batchItemFailures: { itemIdentifier: string }[] = [];
  let processed = 0;
  let failed = 0;

  for (const record of event.Records) {
    try {
      await processRecord(record, log);
      processed += 1;
    } catch (error) {
      failed += 1;
      batchItemFailures.push({ itemIdentifier: record.messageId });
      log.error("failed to report dial", {
        message_id: record.messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof AuthenticationError) {
        emitMetric("AuthFailure", 1, "Count", DIMENSIONS);
      } else {
        emitMetric("ApiError", 1, "Count", DIMENSIONS);
      }
    }
  }

  emitMetric("ItemsProcessed", processed, "Count", DIMENSIONS);
  emitMetric("ItemsFailed", failed, "Count", DIMENSIONS);
  log.info("reporting batch complete", { processed, failed });

  return { batchItemFailures };
}

async function processRecord(record: SQSRecord, log: Logger): Promise<void> {
  // Invalid JSON and schema-invalid payloads are both poison messages: they can
  // never succeed on retry, so drop them consistently (log + metric, do not add
  // to batchItemFailures). Only genuine downstream failures (API/network/auth)
  // propagate and get retried toward the DLQ.
  let body: unknown;
  try {
    body = JSON.parse(record.body);
  } catch (error) {
    dropMalformed(record, log, error instanceof Error ? error.message : String(error));
    return;
  }

  const parsed = PostDialRequestSchema.safeParse(body);
  if (!parsed.success) {
    dropMalformed(record, log, parsed.error.message);
    return;
  }

  const response = await postDial(parsed.data);
  log.info("dial reported", { dial_id: parsed.data.dial_id, message: response.message });
}

function dropMalformed(record: SQSRecord, log: Logger, detail: string): void {
  log.error("dropping malformed dial record", {
    message_id: record.messageId,
    detail,
  });
  emitMetric("MalformedResponse", 1, "Count", DIMENSIONS);
}
