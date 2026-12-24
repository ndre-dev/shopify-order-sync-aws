import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { fromWebhookPayload, type OrderRecord, type WebhookOrderPayload } from '../lib/order';
import { upsertOrder, type UpsertResult } from '../lib/orders-repo';
import { emitMetrics } from '../lib/metrics';
import { requireEnv } from '../lib/secrets';
import type { QueueMessage } from './webhook';

export interface WorkerDeps {
  upsert: (record: OrderRecord) => Promise<UpsertResult>;
  log?: (line: string) => void;
}

/**
 * Reads queued webhooks and writes orders to DynamoDB.
 * Failed messages are reported one by one, so SQS retries only those.
 * After three failed attempts a message moves to the dead-letter queue.
 */
export function createWorkerHandler(deps: WorkerDeps) {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
    const counts = { synced: 0, stale: 0 };

    for (const record of event.Records) {
      try {
        const message = JSON.parse(record.body) as QueueMessage;
        if (!message.topic.startsWith('orders/')) {
          console.log(JSON.stringify({ msg: 'skipped non-order topic', topic: message.topic }));
          continue;
        }
        const order = fromWebhookPayload(JSON.parse(message.payload) as WebhookOrderPayload, message.shop);
        const result = await deps.upsert(order);
        if (result === 'stale') counts.stale++;
        else counts.synced++;
        console.log(
          JSON.stringify({ msg: 'order synced', result, shop: order.shop, orderId: order.orderId, name: order.name }),
        );
      } catch (error) {
        console.error(
          JSON.stringify({ msg: 'failed to process message', messageId: record.messageId, error: String(error) }),
        );
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    emitMetrics(
      { OrdersSynced: counts.synced, StaleDeliveries: counts.stale, FailedMessages: batchItemFailures.length },
      deps.log,
    );
    return { batchItemFailures };
  };
}

let realHandler: ReturnType<typeof createWorkerHandler> | undefined;

export const handler = (event: SQSEvent) => {
  if (!realHandler) {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const tableName = requireEnv('TABLE_NAME');
    realHandler = createWorkerHandler({ upsert: (record) => upsertOrder(doc, tableName, record) });
  }
  return realHandler(event);
};
