# 3. Verify the Shopify signature on the raw request bytes

Status: accepted

## Context

Shopify signs each webhook with HMAC-SHA256 over the exact body it sent. API Gateway can deliver that body base64-encoded. If the code parses the JSON and serialises it again, the bytes change (whitespace, key order, number format), and valid webhooks fail.

## Decision

The webhook Lambda decodes the body if API Gateway encoded it. It computes the HMAC over those raw bytes and compares it in constant time (`timingSafeEqual`). It parses nothing before that check.

## Consequences

- Forged or tampered requests get a 401 and never reach the queue.
- A unit test proves that re-serialised JSON fails verification, so a later refactor cannot break this unnoticed.
- The signing secret lives in Secrets Manager. The Lambda caches it for five minutes, so a rotated key takes effect within five minutes.
