# 2. Use DynamoDB, keyed by shop and order ID

Status: accepted

## Context

The system stores one row per order and looks orders up by shop and order ID. It must handle bursts and cost nothing when idle. Postgres (for example RDS) would allow ad hoc queries and joins, but it needs a running instance, connection management from Lambda, and patching.

## Decision

Use a DynamoDB table with on-demand billing. The partition key is `shop` and the sort key is `orderId`.

## Consequences

- No servers and no connection pools. Lambda talks to DynamoDB over HTTPS.
- An idle table costs nothing. Capacity scales with traffic.
- One table supports many stores, because each shop is its own partition.
- Conditional writes give idempotency (see decision 4).
- Reporting queries ("orders by day across all shops") need a secondary index or an export to S3 and Athena. That is a deliberate trade-off for this workload.
