import { describe, expect, it } from 'vitest';
import { signShopifyBody, verifyShopifyHmac } from '../src/lib/hmac';
import { rawBodyFromEvent } from '../src/lib/http';

const secret = 'test-secret';
const body = Buffer.from('{"id":1,"name":"#1001"}');

describe('verifyShopifyHmac', () => {
  it('accepts a body signed with the right secret', () => {
    expect(verifyShopifyHmac(body, signShopifyBody(body, secret), secret)).toBe(true);
  });

  it('rejects a body signed with a different secret', () => {
    expect(verifyShopifyHmac(body, signShopifyBody(body, 'other'), secret)).toBe(false);
  });

  it('rejects a tampered body', () => {
    const header = signShopifyBody(body, secret);
    expect(verifyShopifyHmac(Buffer.from('{"id":1,"name":"#9999"}'), header, secret)).toBe(false);
  });

  it('rejects missing or malformed headers', () => {
    expect(verifyShopifyHmac(body, undefined, secret)).toBe(false);
    expect(verifyShopifyHmac(body, 'not-a-signature', secret)).toBe(false);
  });

  it('rejects re-serialised JSON, which is why we verify raw bytes', () => {
    const raw = Buffer.from('{ "id": 1, "name": "#1001" }');
    const header = signShopifyBody(raw, secret);
    const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
    expect(verifyShopifyHmac(reserialised, header, secret)).toBe(false);
  });
});

describe('rawBodyFromEvent', () => {
  it('decodes base64 bodies from API Gateway', () => {
    const event = { body: body.toString('base64'), isBase64Encoded: true };
    expect(rawBodyFromEvent(event).equals(body)).toBe(true);
  });

  it('passes plain bodies through', () => {
    const event = { body: body.toString('utf8'), isBase64Encoded: false };
    expect(rawBodyFromEvent(event).equals(body)).toBe(true);
  });
});
