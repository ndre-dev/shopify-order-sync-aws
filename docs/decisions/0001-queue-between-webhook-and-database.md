# 1. Put a queue between the webhook and the database

Status: accepted

## Context

Shopify expects a 2xx response within a few seconds. If it does not get one, it retries, and after repeated failures it can remove the webhook subscription. Traffic is spiky: a product launch or a sale sends many orders at once. Database writes can be slow or throttled.

## Decision

The webhook Lambda only verifies the signature and puts the raw message on an SQS queue. A separate worker Lambda reads the queue and writes to DynamoDB.

## Consequences

- The endpoint answers in about 70 ms (p95 79 ms in the load test), whatever the database does.
- SQS absorbs spikes. The worker processes at its own pace.
- Failed messages retry on their own. After three failures they go to a dead-letter queue, and an alarm fires.
- The worker reports failures per message (partial batch response), so one bad message does not make SQS retry the whole batch.
- There is now a small delay before an order is stored (p95 136 ms in the load test).
