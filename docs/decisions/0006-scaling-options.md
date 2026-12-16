# 6. What would change at higher volume

Status: proposed

These are not built. They are the next steps if a store's volume or risk grows.

- **Shopify's Amazon EventBridge destination.** Shopify can deliver webhooks straight to an EventBridge partner event bus. That removes the public endpoint, the signature check and the API Gateway throttle. A rule sends events to SQS. This is the first change for a high-volume store.
- **Replay protection and deduplication.** Reject deliveries whose `X-Shopify-Triggered-At` is too old. Store `X-Shopify-Webhook-Id` with a short TTL and skip repeats before any work is done.
- **Lambda concurrency.** New accounts can have a limit of 10 concurrent Lambdas. Request the normal limit, then use reserved concurrency for the webhook receiver.
- **Large reconciles.** For stores with many orders a day, use Admin API bulk operations instead of paginated queries, and Step Functions if the job can run longer than 15 minutes.
- **Many stores.** One secret per shop, and a shop ID in every metric as a dimension.
- **Observability.** Powertools for AWS Lambda for structured logs, metrics and X-Ray tracing.
- **Environments.** Separate dev and prod stacks, point-in-time recovery on the prod table, and resource tags for cost tracking.
