import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { OrderRecord } from './order';

export type UpsertResult = 'created' | 'updated' | 'stale';

/**
 * Idempotent write. Shopify can deliver a webhook more than once and out of order,
 * so only write when the incoming version is newer than the stored one. Same version = "stale", no write.
 */
export async function upsertOrder(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  tableName: string,
  record: OrderRecord,
): Promise<UpsertResult> {
  try {
    const result = await doc.send(
      new PutCommand({
        TableName: tableName,
        Item: record,
        ConditionExpression: 'attribute_not_exists(orderId) OR updatedAt < :updatedAt',
        ExpressionAttributeValues: { ':updatedAt': record.updatedAt },
        ReturnValues: 'ALL_OLD',
      }),
    );
    return result.Attributes ? 'updated' : 'created';
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return 'stale';
    throw error;
  }
}
