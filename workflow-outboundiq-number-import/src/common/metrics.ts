export type MetricUnit = "Count" | "Milliseconds" | "Seconds" | "None";

const DEFAULT_NAMESPACE = "OutboundIQ/NumberImport";

/**
 * Emits a single CloudWatch Embedded Metric Format (EMF) log line. EMF lets
 * Lambda publish custom metrics for free by writing structured JSON to stdout;
 * CloudWatch extracts the metric asynchronously.
 */
export function emitMetric(
  metricName: string,
  value: number,
  unit: MetricUnit = "Count",
  dimensions: Record<string, string> = {},
  namespace: string = DEFAULT_NAMESPACE,
): void {
  const dimensionKeys = Object.keys(dimensions);
  const emf = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: dimensionKeys.length > 0 ? [dimensionKeys] : [],
          Metrics: [{ Name: metricName, Unit: unit }],
        },
      ],
    },
    ...dimensions,
    [metricName]: value,
  };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(emf));
}

/** Builds the standard dimension set (Environment/Component/Handler). */
export function standardDimensions(handler: string): Record<string, string> {
  return {
    Environment: process.env.ENVIRONMENT ?? "unknown",
    Component: process.env.COMPONENT_NAME ?? "workflow-outboundiq-number-import",
    Handler: handler,
  };
}
