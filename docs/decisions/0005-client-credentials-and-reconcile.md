# 5. Reconcile nightly, with tokens from the client credentials grant

Status: accepted

## Context

Webhooks can be missed: the endpoint can be down, a deploy can fail, or Shopify can drop a subscription after repeated failures. Missed orders are silent unless something looks for them. Looking for them needs Admin API access. A long-lived access token stored in a secret is a standing risk if it leaks.

## Decision

- An EventBridge rule runs a reconcile Lambda at 02:00 UTC. It fetches every order updated in the last 48 hours (paginated, with retry and backoff on rate limits). It writes any missing orders and saves a CSV report to S3.
- The app is a Dev Dashboard app installed on the store. On each run the Lambda exchanges the app's client ID and secret for an Admin API token that lasts 24 hours (the OAuth client credentials grant). No long-lived token is stored.
- The job publishes a `MissedOrders` metric. An alarm fires if it is above zero, and a second alarm fires if the job itself fails.
- The 48-hour window overlaps the previous run, so one failed or late night loses nothing.
- Orders created in the last 10 minutes do not count as missed, because they may still be in the queue.

## Consequences

- Missed webhooks are found and repaired within a day, and someone is told.
- A leaked token is useless within 24 hours. The client secret stays in Secrets Manager.
- The client credentials grant only works for stores in the same Shopify organization as the app. A public app for other merchants would use OAuth instead.
- Reading orders needs Shopify's protected customer data access (level 1). The query reads no personal fields.
