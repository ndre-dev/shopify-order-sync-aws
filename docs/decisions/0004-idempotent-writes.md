# 4. Make writes idempotent with a version check

Status: accepted

## Context

Shopify delivers webhooks at least once, and not always in order. The same order can also arrive from two paths: the webhook and the nightly reconcile. A blind write could store an older version over a newer one, or count a repeat delivery as new data.

## Decision

Every write is a conditional put: write only if the order does not exist, or if the incoming `updatedAt` is newer than the stored one. Timestamps are stored in UTC so that string comparison is correct. A write that fails the condition returns `stale` and changes nothing.

## Consequences

- Repeat deliveries and out-of-order deliveries are safe.
- The result (`created`, `updated` or `stale`) is a useful signal. The reconcile job uses `created` to count orders the webhooks missed.
- Two different updates with the same `updatedAt` second would keep the first one. Shopify's timestamps make this unlikely, and the next real update corrects it.
