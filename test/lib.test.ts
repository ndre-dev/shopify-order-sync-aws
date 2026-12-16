import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { toCsv } from '../src/lib/csv';
import { fromWebhookPayload, type OrderRecord } from '../src/lib/order';
import { upsertOrder } from '../src/lib/orders-repo';
import { adminGraphql, fetchOrdersUpdatedSince } from '../src/lib/shopify-admin';
import fixture from './fixtures/orders-create.json';

const record: OrderRecord = fromWebhookPayload(fixture, 'demo-store.myshopify.com', new Date('2026-12-16T16:00:00Z'));

describe('upsertOrder', () => {
  it('returns created when nothing was stored before', async () => {
    const doc = { send: vi.fn().mockResolvedValue({}) };
    expect(await upsertOrder(doc, 'Orders', record)).toBe('created');
    const input = doc.send.mock.calls[0][0].input;
    expect(input.ConditionExpression).toBe('attribute_not_exists(orderId) OR updatedAt < :updatedAt');
  });

  it('returns updated when it replaced an older version', async () => {
    const doc = { send: vi.fn().mockResolvedValue({ Attributes: { orderId: '1' } }) };
    expect(await upsertOrder(doc, 'Orders', record)).toBe('updated');
  });

  it('returns stale when a newer version is already stored', async () => {
    const error = new ConditionalCheckFailedException({ message: 'stale', $metadata: {} });
    const doc = { send: vi.fn().mockRejectedValue(error) };
    expect(await upsertOrder(doc, 'Orders', record)).toBe('stale');
  });

  it('rethrows other errors so SQS can retry', async () => {
    const doc = { send: vi.fn().mockRejectedValue(new Error('throttled')) };
    await expect(upsertOrder(doc, 'Orders', record)).rejects.toThrow('throttled');
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const options = { shopDomain: 'demo-store.myshopify.com', adminToken: 'shpat_test', apiVersion: '2026-01' };

describe('adminGraphql', () => {
  it('retries 429 and THROTTLED responses with backoff', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(429, {}))
      .mockResolvedValueOnce(jsonResponse(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { ok: true } }));
    const sleep = vi.fn().mockResolvedValue(undefined);

    const data = await adminGraphql({ ...options, fetchImpl, sleep }, 'query { ok }', {});

    expect(data).toEqual({ ok: true });
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([500, 1000]);
  });

  it('gives up after maxAttempts', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(429, {}));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(adminGraphql({ ...options, fetchImpl, sleep, maxAttempts: 3 }, 'query { ok }', {})).rejects.toThrow(
      'after 3 attempts',
    );
  });
});

describe('fetchOrdersUpdatedSince', () => {
  it('follows pagination until the last page', async () => {
    const page = (ids: string[], next: string | null) =>
      jsonResponse(200, {
        data: { orders: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: ids.map((id) => ({ id })) } },
      });
    const fetchImpl = vi.fn().mockResolvedValueOnce(page(['a', 'b'], 'c1')).mockResolvedValueOnce(page(['c'], null));

    const nodes = await fetchOrdersUpdatedSince({ ...options, fetchImpl }, '2026-12-16T00:00:00.000Z');

    expect(nodes.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    const secondBody = JSON.parse(fetchImpl.mock.calls[1][1].body);
    expect(secondBody.variables).toMatchObject({ cursor: 'c1', query: "updated_at:>='2026-12-16T00:00:00.000Z'" });
  });
});

describe('toCsv', () => {
  it('writes a header and escapes commas and quotes', () => {
    const csv = toCsv([{ ...record, name: 'Order "A", gift' }]);
    const [header, row] = csv.trim().split('\n');
    expect(header.startsWith('shop,orderId,name')).toBe(true);
    expect(row).toContain('"Order ""A"", gift"');
  });
});
