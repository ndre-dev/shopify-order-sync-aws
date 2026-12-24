import type { APIGatewayProxyEventV2, SQSEvent } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { createReconcileHandler } from '../src/handlers/reconcile';
import { createWebhookHandler, type QueueMessage } from '../src/handlers/webhook';
import { createWorkerHandler } from '../src/handlers/worker';
import { signShopifyBody } from '../src/lib/hmac';
import type { GraphqlOrderNode, OrderRecord } from '../src/lib/order';
import fixture from './fixtures/orders-create.json';

const secrets = { webhookSecret: 'whsec', adminToken: 'shpat_test', shopDomain: 'demo-store.myshopify.com' };
const rawBody = JSON.stringify(fixture);

function webhookEvent(body: string, signature: string, base64 = false): APIGatewayProxyEventV2 {
  return {
    body: base64 ? Buffer.from(body).toString('base64') : body,
    isBase64Encoded: base64,
    headers: {
      'x-shopify-hmac-sha256': signature,
      'x-shopify-topic': 'orders/create',
      'x-shopify-shop-domain': secrets.shopDomain,
      'x-shopify-webhook-id': 'wh-123',
    },
  } as unknown as APIGatewayProxyEventV2;
}

describe('webhook handler', () => {
  it('queues a correctly signed webhook and returns 200', async () => {
    const sendToQueue = vi.fn().mockResolvedValue(undefined);
    const handler = createWebhookHandler({ getSecrets: async () => secrets, sendToQueue });

    const result = await handler(webhookEvent(rawBody, signShopifyBody(rawBody, secrets.webhookSecret), true));

    expect(result.statusCode).toBe(200);
    const message = JSON.parse(sendToQueue.mock.calls[0][0]) as QueueMessage;
    expect(message).toMatchObject({ topic: 'orders/create', shop: secrets.shopDomain, webhookId: 'wh-123' });
    expect(message.payload).toBe(rawBody);
  });

  it('rejects a bad signature with 401 and queues nothing', async () => {
    const sendToQueue = vi.fn();
    const handler = createWebhookHandler({ getSecrets: async () => secrets, sendToQueue });

    const result = await handler(webhookEvent(rawBody, signShopifyBody(rawBody, 'wrong')));

    expect(result.statusCode).toBe(401);
    expect(sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects everything while the secret is still the public placeholder', async () => {
    const sendToQueue = vi.fn();
    const handler = createWebhookHandler({
      getSecrets: async () => ({ ...secrets, webhookSecret: 'set-me' }),
      sendToQueue,
    });

    // Correctly signed with the placeholder, which anyone can read in this repo.
    const result = await handler(webhookEvent(rawBody, signShopifyBody(rawBody, 'set-me')));

    expect(result.statusCode).toBe(503);
    expect(sendToQueue).not.toHaveBeenCalled();
  });
});

function sqsEvent(bodies: string[]): SQSEvent {
  return { Records: bodies.map((body, i) => ({ messageId: `m${i}`, body })) } as unknown as SQSEvent;
}

const queued = (topic: string, payload: string): string =>
  JSON.stringify({ topic, shop: secrets.shopDomain, webhookId: 'wh', receivedAt: '', payload } satisfies QueueMessage);

describe('worker handler', () => {
  it('maps the order and upserts it', async () => {
    const upsert = vi.fn().mockResolvedValue('created');
    const result = await createWorkerHandler({ upsert })(sqsEvent([queued('orders/create', rawBody)]));

    expect(result.batchItemFailures).toEqual([]);
    const record = upsert.mock.calls[0][0] as OrderRecord;
    expect(record).toMatchObject({
      shop: secrets.shopDomain,
      orderId: '5123456789012',
      name: '#1001',
      updatedAt: '2026-12-16T15:15:02.000Z',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      totalPrice: '54.00',
      itemCount: 3,
      source: 'webhook',
    });
  });

  it('reports only the failed message so SQS retries just that one', async () => {
    const upsert = vi.fn().mockResolvedValue('created');
    const result = await createWorkerHandler({ upsert })(
      sqsEvent([queued('orders/create', rawBody), 'not json', queued('orders/updated', rawBody)]),
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
    expect(upsert).toHaveBeenCalledTimes(2);
  });

  it('emits synced, stale and failed counts as metrics', async () => {
    const lines: string[] = [];
    const upsert = vi.fn().mockResolvedValueOnce('created').mockResolvedValueOnce('stale');
    await createWorkerHandler({ upsert, log: (line) => lines.push(line) })(
      sqsEvent([queued('orders/create', rawBody), queued('orders/updated', rawBody), 'not json']),
    );
    const emf = JSON.parse(lines.find((line) => line.includes('"_aws"'))!);
    expect(emf).toMatchObject({ OrdersSynced: 1, StaleDeliveries: 1, FailedMessages: 1 });
  });

  it('skips topics that are not orders', async () => {
    const upsert = vi.fn();
    const result = await createWorkerHandler({ upsert })(sqsEvent([queued('products/update', '{}')]));

    expect(result.batchItemFailures).toEqual([]);
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('reconcile handler', () => {
  const node = (id: number, updatedAt: string): GraphqlOrderNode => ({
    id: `gid://shopify/Order/${id}`,
    name: `#${id}`,
    createdAt: updatedAt,
    updatedAt,
    displayFinancialStatus: 'PAID',
    displayFulfillmentStatus: 'UNFULFILLED',
    subtotalLineItemsQuantity: 1,
    currentTotalPriceSet: { shopMoney: { amount: '10.00', currencyCode: 'GBP' } },
  });

  it('counts only older created orders as missed and emits the metric', async () => {
    const now = new Date('2026-12-17T02:00:00Z');
    const lines: string[] = [];
    const summary = await createReconcileHandler({
      getSecrets: async () => secrets,
      fetchOrders: async () => [node(1, '2026-12-16T10:00:00Z'), node(2, '2026-12-17T01:58:00Z')],
      upsert: async () => 'created',
      putReport: async () => undefined,
      lookbackHours: 24,
      now: () => now,
      log: (line) => lines.push(line),
    })();

    // Order 2 is two minutes old and may still be in the queue, so it is not "missed".
    expect(summary).toMatchObject({ created: 2, missed: 1 });
    const emf = JSON.parse(lines.find((line) => line.includes('"_aws"'))!);
    expect(emf.MissedOrders).toBe(1);
    expect(emf._aws.CloudWatchMetrics[0]).toMatchObject({ Namespace: 'ShopifyOrderSync', Dimensions: [['Service']] });
  });

  it('fills gaps, counts results and writes a CSV report', async () => {
    const now = new Date('2026-12-17T02:00:00Z');
    const fetchOrders = vi.fn().mockResolvedValue([node(1, '2026-12-16T10:00:00Z'), node(2, '2026-12-16T11:00:00Z')]);
    const upsert = vi.fn().mockResolvedValueOnce('created').mockResolvedValueOnce('stale');
    const putReport = vi.fn().mockResolvedValue(undefined);

    const summary = await createReconcileHandler({
      getSecrets: async () => secrets,
      fetchOrders,
      upsert,
      putReport,
      lookbackHours: 24,
      now: () => now,
    })();

    expect(fetchOrders).toHaveBeenCalledWith(secrets, '2026-12-16T02:00:00.000Z');
    expect(summary).toMatchObject({ fetched: 2, created: 1, updated: 0, stale: 1 });
    const [key, csv] = putReport.mock.calls[0];
    expect(key).toMatch(/^reports\/2026-12-17\/orders-.*\.csv$/);
    expect(csv.split('\n')[1]).toContain('demo-store.myshopify.com,1,#1,');
  });
});
