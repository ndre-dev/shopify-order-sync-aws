/**
 * CloudWatch Embedded Metric Format: a JSON log line that CloudWatch turns into metrics.
 * No SDK call and no extra IAM permission needed.
 */
export const METRIC_NAMESPACE = 'ShopifyOrderSync';
export const METRIC_DIMENSIONS = { Service: 'order-sync' } as const;

export function emitMetrics(
  metrics: Record<string, number>,
  log: (line: string) => void = console.log,
  now: Date = new Date(),
): void {
  log(
    JSON.stringify({
      _aws: {
        Timestamp: now.getTime(),
        CloudWatchMetrics: [
          {
            Namespace: METRIC_NAMESPACE,
            Dimensions: [Object.keys(METRIC_DIMENSIONS)],
            Metrics: Object.keys(metrics).map((name) => ({ Name: name, Unit: 'Count' })),
          },
        ],
      },
      ...METRIC_DIMENSIONS,
      ...metrics,
    }),
  );
}
