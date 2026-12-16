# Load test results

Measured on December 16, 2026, in `eu-north-1`, with `npm run load-test`. The script sends signed `orders/create` webhooks at a fixed rate. It waits for the queue to drain, then checks every accepted order in DynamoDB. It uses a separate shop partition and deletes its rows afterwards.

The account had a Lambda concurrency limit of 10 (the default for a new account). The worker is capped at 2 concurrent runs, so the webhook receiver keeps most of that capacity.

## Steady load: 1,000 orders in about a minute

`npm run load-test -- --count 1000 --rate 16`

| Measure | Result |
|---|---|
| Webhooks sent | 1,000 at 16 per second (62.5 s) |
| HTTP 200 | 1,000 |
| Stored in DynamoDB | 1,000 |
| Lost | 0 |
| Dead-letter queue | 0 |
| Webhook response time | p50 66 ms, p95 79 ms, p99 162 ms |
| Webhook to DynamoDB | p50 79 ms, p95 136 ms, max 1.8 s |

## Burst above the throttle: 300 orders in 3 seconds

`npm run load-test -- --count 300 --rate 100`

| Measure | Result |
|---|---|
| HTTP 200 | 134 |
| HTTP 429 (API Gateway throttle, 20 per second, burst 50) | 162 |
| HTTP 503 (Lambda concurrency limit) | 4 |
| Accepted orders stored | 134 of 134 |
| Dead-letter queue | 0 |

The throttle works as designed. It protects the account and the bill from a flood. Shopify treats a non-2xx response as a failed delivery and retries it with backoff. The nightly reconcile is the final safety net for anything that still does not arrive.

## What changed because of the test

- A first smoke test returned one 503 at 10 requests per second. Cold starts took about 1.1 s, and the concurrency limit was briefly reached.
- The webhook function's memory went from 256 MB to 1,024 MB. More memory gives more CPU, so cold starts are shorter.
- After that change, the 1,000-order run had no errors.

## At higher volume

- Request a higher Lambda concurrency limit (Service Quotas). The usual default for an established account is 1,000.
- Raise the API Gateway throttle to match the store's real peak, for example a flash sale.
- Consider Shopify's Amazon EventBridge webhook destination. It removes the public endpoint entirely (see `docs/decisions/0006-scaling-options.md`).
