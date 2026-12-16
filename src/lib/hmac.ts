import { createHmac, timingSafeEqual } from 'node:crypto';

/** Signs a raw request body the way Shopify does: HMAC-SHA256, base64. */
export function signShopifyBody(rawBody: Buffer | string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}

/**
 * Checks the X-Shopify-Hmac-Sha256 header against the raw body bytes.
 * Always verify the raw bytes: parsing and re-serialising the JSON changes them.
 */
export function verifyShopifyHmac(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
): boolean {
  if (!header || !secret) return false;
  const expected = Buffer.from(signShopifyBody(rawBody, secret), 'base64');
  const received = Buffer.from(header, 'base64');
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}
