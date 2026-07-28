import { Construct } from "constructs";
import { Duration } from "aws-cdk-lib";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { EnvironmentConfig } from "../config/environments";
import { resourceName } from "../config/naming";

export interface QueueWithDlqProps {
  config: EnvironmentConfig;
  /** Resource suffix, e.g. "post-call". */
  name: string;
  /** Deliveries before a message is routed to the DLQ. */
  maxReceiveCount?: number;
  /** DLQ message retention. */
  dlqRetention?: Duration;
  visibilityTimeout?: Duration;
}

/** SQS queue with an attached dead-letter queue. */
export class QueueWithDlq extends Construct {
  public readonly queue: sqs.Queue;
  public readonly deadLetterQueue: sqs.Queue;

  constructor(scope: Construct, id: string, props: QueueWithDlqProps) {
    super(scope, id);

    this.deadLetterQueue = new sqs.Queue(this, "Dlq", {
      queueName: resourceName(props.config, `${props.name}-dlq`),
      retentionPeriod: props.dlqRetention ?? Duration.days(14),
      enforceSSL: true,
    });

    this.queue = new sqs.Queue(this, "Queue", {
      queueName: resourceName(props.config, props.name),
      visibilityTimeout: props.visibilityTimeout ?? Duration.seconds(180),
      enforceSSL: true,
      deadLetterQueue: {
        maxReceiveCount: props.maxReceiveCount ?? 3,
        queue: this.deadLetterQueue,
      },
    });
  }
}
