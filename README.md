# Shopify order sync on AWS

[![CI](https://github.com/ndre-dev/shopify-order-sync-aws/actions/workflows/ci.yml/badge.svg)](https://github.com/ndre-dev/shopify-order-sync-aws/actions/workflows/ci.yml)

This project receives Shopify order webhooks and stores the orders in DynamoDB. A nightly job pulls the last 48 hours of orders from the Admin API, fills any gaps, and writes a CSV report to S3. The infrastructure is TypeScript, deployed with AWS CDK.

## Why this exists

I built this in December 2026 to learn AWS infrastructure hands-on. My background is Shopify apps and backends on other platforms, so the Shopify parts reflect real experience and the AWS parts are new. I used Claude Code while building it. Each design decision is written up in [docs/decisions](docs/decisions), and I'm happy to chat through any of them. It runs against a real Shopify development store, has alarms and CI/CD, and has been load tested. It has not handled production traffic.

## Architecture

```
Shopify ──webhook──▶ API Gateway (HTTP API, throttled)
                          │
                          ▼
                    Webhook Lambda ── verifies HMAC on the raw body, answers 200 fast
                          │
                          ▼
                     SQS queue ──(3 failed attempts)──▶ dead-letter queue ──▶ CloudWatch alarm ──▶ SNS email
                          │
                          ▼
                    Worker Lambda ── idempotent upsert, partial batch failures
                          │
                          ▼
                 DynamoDB  (PK shop, SK orderId)
                          ▲
                          │
EventBridge (02:00 UTC) ──▶ Reconcile Lambda ── Admin GraphQL API (paginated, retries 429/THROTTLED)
                                      │
                                      ▼
                              S3 reports/YYYY-MM-DD/*.csv

Secrets Manager holds the webhook secret, the shop domain and the app's client credentials.
```

## Real run

Two orders placed in a Shopify development store on December 16, 2026. Order #1001 arrived by webhook about 4 seconds after checkout. For #1002 the webhook was switched off first, and the reconcile job found and stored it:

```
$ aws lambda invoke --function-name <ReconcileFunctionName> out.json && cat out.json
{"fetched":2,"created":1,"updated":0,"stale":1,"reportKey":"reports/2026-12-16/orders-...csv"}
```

This output is from the version of that day. The job now also returns `since` and `missed`, the number of orders the webhooks never delivered.

| Order | Total | Status | Stored by |
|---|---|---|---|
| #1001 | £2,085.90 | paid | webhook |
| #1002 | £1,625.00 | paid | reconcile |

## Results

Load test on December 16, 2026 (details in [docs/load-test.md](docs/load-test.md)):

- 1,000 orders at 16 per second: 1,000 stored, 0 lost, 0 in the dead-letter queue.
- Webhook response p95 79 ms. Webhook to DynamoDB p95 136 ms.
- A burst at 100 per second gets HTTP 429 for more than half the requests. That is the throttle working as set. Shopify retries failed deliveries, and the reconcile job catches anything still missing. A real flash sale needs a higher throttle (see [docs/load-test.md](docs/load-test.md)).

## Monitoring

Four CloudWatch alarms notify one SNS topic (email optional):

| Alarm | Fires when |
|---|---|
| `DeadLetterQueueNotEmpty` | An order failed processing three times |
| `WebhooksMissingOrders` | The nightly reconcile found orders the webhooks never delivered |
| `ReconcileFailing` | The reconcile job itself failed |
| `WorkerFallingBehind` | The oldest queued order has waited more than 5 minutes |

The Lambdas publish metrics with CloudWatch Embedded Metric Format, which needs no extra IAM permission. A `ShopifyOrderSync` dashboard shows synced orders, endpoint status codes, queue depth and age, errors and missed orders.

## CI/CD

GitHub Actions runs the type check, ESLint, a Prettier check, the tests and `cdk synth` on every push and pull request. Pushes to `main` then deploy the stack.

- No AWS keys are stored in GitHub. The workflow gets temporary credentials through OpenID Connect (OIDC).
- The deploy role trusts only this repository's `main` branch, matched on GitHub's immutable owner and repository IDs.
- The role itself can only assume the CDK bootstrap roles. Those roles do the deploy and are broad by default. A production account would narrow the bootstrap execution policy.
- The role lives in its own stack (`ShopifyOrderSyncGitHubOidc`), so a bad app deploy cannot lock CI out.

## Design decisions

Each decision has a short record in [docs/decisions](docs/decisions). In summary:

- **Queue between the webhook and the database.** Shopify expects a 2xx within a few seconds and retries on failure. The webhook Lambda only verifies and queues. The worker does the slow work at its own pace, and SQS buffers bursts.
- **Verify the raw bytes.** The HMAC covers the exact body Shopify sent. API Gateway can base64-encode it, so the handler decodes first and never re-serialises the JSON. A test proves that re-serialised JSON fails verification.
- **Idempotent writes.** Shopify can deliver a webhook more than once, and out of order. The worker writes only if the incoming `updatedAt` is newer than the stored one (a DynamoDB condition expression). A repeat of the same version returns `stale` and writes nothing. Timestamps are stored in UTC so string comparison is correct.
- **Partial batch failures.** The worker reports failed messages one by one. SQS retries only those, and moves a message to the dead-letter queue after three attempts. An alarm fires when the dead-letter queue is not empty.
- **Reconcile as a safety net.** Webhooks can be missed: an endpoint can be down, or Shopify can remove a subscription after repeated failures. The nightly job repairs the table from the Admin API. It looks back 48 hours, so one failed night is still covered. Its `created` count is the number of orders the webhooks missed. Orders the webhooks already stored come back as `stale`.
- **One shape for both paths.** Webhooks and GraphQL name things differently (`total_price` vs `currentTotalPriceSet`, `partial` vs `PARTIALLY_FULFILLED`). Both map to the same record: the current total after refunds, GraphQL status words, and the currency's own decimal places.
- **DynamoDB, keyed by shop.** The partition key is the shop domain, so the table can hold several stores. This deployment has one shop and one secret. More stores would need one secret per shop. It uses on-demand billing, so an idle table costs nothing.
- **Least privilege.** Each Lambda gets only the grants it needs. Only the webhook and reconcile functions can read the secret.
- **Safe until configured.** The stack deploys a placeholder secret. The webhook rejects every request until the real signing key is set, because the placeholder is public in this repo.
- **Data handling.** Stored orders hold no personal fields. The queue does carry the full webhook payload, which includes customer details, for up to 4 days (14 days in the dead-letter queue).
- **Cost guard.** The public endpoint has a throttle (20 requests per second, burst 50). Log groups keep one week of logs. Reports expire after 30 days.

## Cost

At demo volume, everything except Secrets Manager stays inside the AWS free tier. Secrets Manager costs about $0.40 a month per secret, and new secrets have a free trial. Run `npm run destroy` when you finish.

## Setup

You need Node 22, the AWS CLI, an AWS account and a Shopify development store.

1. Create an AWS profile and select it. The stack deploys to `eu-north-1`:
   ```bash
   aws configure sso --profile my-profile
   export AWS_PROFILE=my-profile
   ```
2. Check that the profile points to the right account:
   ```bash
   npm run whoami
   ```
3. Install and test:
   ```bash
   npm install
   npm test
   ```
4. Bootstrap CDK once per account and region, then deploy:
   ```bash
   npm run bootstrap
   npm run deploy
   ```
   For CI, also deploy the OIDC stack once with `npm run deploy:oidc`. Then add its `DeployRoleArn` output as the GitHub secret `AWS_DEPLOY_ROLE_ARN`.
   The stack outputs go to `cdk-outputs.json`. To get alarm emails, deploy with `npm run deploy -- -c alertEmail=you@example.com`. Use the same value in CI (GitHub secret `ALERT_EMAIL`), or a CI deploy removes the subscription.
5. Put the real values into the secret. Write them to a local `secret.json` first (it is in `.gitignore`), then delete the file:
   ```bash
   aws secretsmanager put-secret-value --region eu-north-1 \
     --secret-id <SecretName from cdk-outputs.json> \
     --secret-string file://secret.json
   ```
   `secret.json` holds `{"webhookSecret": "...", "shopDomain": "your-store.myshopify.com", "clientId": "...", "clientSecret": "..."}`.
6. In the Shopify admin, create an `Order creation` webhook (JSON) that points to `WebhookUrl`.
   - A webhook created under Settings > Notifications > Webhooks is signed with the key shown on that page.
   - A webhook registered by an app is signed with the app's client secret.
   - Use the matching value as `webhookSecret`.
7. For the reconcile job, create an app in the Shopify Dev Dashboard:
   - Set the `read_orders` scope, release a version, and install the app on your dev store.
   - The store must belong to the same organization as the app (create it from the Dev Dashboard's Dev stores page).
   - Put the app's client ID and client secret in the secret as `clientId` and `clientSecret`.
   - On each run, the reconcile job exchanges them for a 24-hour Admin API token (the client credentials grant). No long-lived token is stored.

## Load test

```bash
npm run load-test -- --count 1000 --rate 16
```

The script reads the signing key from Secrets Manager and sends signed webhooks at a fixed rate. It waits for the queue to drain and checks every order in DynamoDB, then reports latency percentiles. It uses its own shop partition and deletes its rows at the end.

## Try it

Send a signed test webhook, then a forged one:

```bash
export SHOP_DOMAIN=your-store.myshopify.com SHOPIFY_WEBHOOK_SECRET=<webhookSecret>
npm run send-test-webhook
npm run send-test-webhook -- --bad-signature
```

The first returns `200 ok`. The second returns `401 invalid signature`.

Run the reconcile job now instead of waiting for 02:00:

```bash
aws lambda invoke --region eu-north-1 \
  --function-name <ReconcileFunctionName> reconcile-output.json && cat reconcile-output.json
```

## Tests

`npm test` runs 44 Vitest tests:

- HMAC verification, including base64 bodies and tampered or re-serialised bodies, and rejection while the placeholder secret is in place.
- Webhook, worker and reconcile handlers with injected dependencies.
- Idempotent upserts, retry with backoff on rate limits, and the client credentials token exchange.
- Webhook and GraphQL records agreeing on totals, status words and currency decimals.
- Metrics: missed-order counting with a grace period, and the Embedded Metric Format output.
- CDK assertions: dead-letter queue redrive, partial batch failures, worker concurrency cap, schedule, alarms, dashboard, throttling, the S3 public access block, and the OIDC role trusting only `main`.

## Tear down

```bash
npm run destroy
```

The stack deletes the table, the bucket and its objects, the queues and the secret.

## License

[MIT](LICENSE)
