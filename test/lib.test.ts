import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { toCsv } from '../src/lib/csv';
import { fromWebhookPayload, money, type OrderRecord } from '../src/lib/order';
import { upsertOrder } from '../src/lib/orders-repo';
import { adminGraphql, fetchOrdersUpdatedSince, getAccessTokenWithClientCredentials } from '../src/lib/shopify-admin';
import { resolveAdminToken } from '../src/handlers/reconcile';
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
      .mockResolvedValueOnce(
        jsonResponse(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }),
      )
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
        data: {
          orders: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: ids.map((id) => ({ id })) },
        },
      });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(page(['a', 'b'], 'c1'))
      .mockResolvedValueOnce(page(['c'], null));

    const nodes = await fetchOrdersUpdatedSince({ ...options, fetchImpl }, '2026-12-16T00:00:00.000Z');

    expect(nodes.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    const secondBody = JSON.parse(fetchImpl.mock.calls[1][1].body);
    expect(secondBody.variables).toMatchObject({ cursor: 'c1', query: "updated_at:>='2026-12-16T00:00:00Z'" });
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

describe('client credentials grant', () => {
  const creds = { shopDomain: 'demo-store.myshopify.com', clientId: 'cid', clientSecret: 'csecret' };

  it('posts a form-encoded client_credentials request and returns the token', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { access_token: 'tok', scope: 'read_orders', expires_in: 86399 }));

    const result = await getAccessTokenWithClientCredentials(creds, fetchImpl);

    expect(result).toEqual({ accessToken: 'tok', scope: 'read_orders', expiresIn: 86399 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://demo-store.myshopify.com/admin/oauth/access_token');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'cid',
      client_secret: 'csecret',
    });
  });

  it('throws a clear error when Shopify refuses (e.g. app not installed)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(400, { error: 'app_not_installed' }));
    await expect(getAccessTokenWithClientCredentials(creds, fetchImpl)).rejects.toThrow('app_not_installed');
  });

  it('resolveAdminToken prefers client credentials over a fixed token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { access_token: 'fresh' }));
    const token = await resolveAdminToken({ webhookSecret: 'w', ...creds, adminToken: 'old' }, fetchImpl);
    expect(token).toBe('fresh');
  });

  it('resolveAdminToken falls back to a fixed token, and rejects the placeholder', async () => {
    const fetchImpl = vi.fn();
    expect(await resolveAdminToken({ webhookSecret: 'w', shopDomain: 's', adminToken: 'shpat_x' }, fetchImpl)).toBe(
      'shpat_x',
    );
    await expect(
      resolveAdminToken({ webhookSecret: 'w', shopDomain: 's', adminToken: 'set-me' }, fetchImpl),
    ).rejects.toThrow('No Shopify credentials');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('money', () => {
  it('stores two decimal places whatever Shopify sends', () => {
    expect(money('1625.0')).toBe('1625.00');
    expect(money('2085.90')).toBe('2085.90');
    expect(money('7')).toBe('7.00');
    expect(money('1625', 'JPY')).toBe('1625');
    expect(() => money('abc')).toThrow('Invalid amount');
    expect(() => money('')).toThrow('Invalid amount');
  });
});

describe('webhook and GraphQL records agree', () => {
  it('uses the current total and GraphQL status words', () => {
    const record = fromWebhookPayload(
      {
        id: 1,
        name: '#1',
        created_at: '2026-12-16T10:00:00Z',
        updated_at: '2026-12-16T11:00:00Z',
        financial_status: 'partially_refunded',
        fulfillment_status: 'partial',
        total_price: '100.00',
        current_total_price: '80.0',
        currency: 'GBP',
      },
      'shop.myshopify.com',
    );
    expect(record).toMatchObject({
      totalPrice: '80.00',
      financialStatus: 'partially_refunded',
      fulfillmentStatus: 'partially_fulfilled',
    });
  });
});
