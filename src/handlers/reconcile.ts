import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { toCsv } from '../lib/csv';
import { fromGraphqlNode, type GraphqlOrderNode, type OrderRecord } from '../lib/order';
import { upsertOrder, type UpsertResult } from '../lib/orders-repo';
import { createSecretsLoader, requireEnv, type ShopifySecrets } from '../lib/secrets';
import { fetchOrdersUpdatedSince, getAccessTokenWithClientCredentials } from '../lib/shopify-admin';

export interface ReconcileDeps {
  getSecrets: () => Promise<ShopifySecrets>;
  fetchOrders: (secrets: ShopifySecrets, sinceIso: string) => Promise<GraphqlOrderNode[]>;
  upsert: (record: OrderRecord) => Promise<UpsertResult>;
  putReport: (key: string, csv: string) => Promise<void>;
  lookbackHours: number;
  now?: () => Date;
}

export interface ReconcileSummary {
  since: string;
  fetched: number;
  created: number;
  updated: number;
  stale: number;
  reportKey: string;
}

/**
 * Safety net for missed webhooks. Pulls every order updated in the lookback window
 * from the Admin API, fills any gaps in DynamoDB and writes a CSV report to S3.
 * "created" counts orders the webhooks missed.
 */
export function createReconcileHandler(deps: ReconcileDeps) {
  return async (): Promise<ReconcileSummary> => {
    const now = (deps.now ?? (() => new Date()))();
    const since = new Date(now.getTime() - deps.lookbackHours * 3600 * 1000).toISOString();
    const secrets = await deps.getSecrets();
    const nodes = await deps.fetchOrders(secrets, since);

    const counts = { created: 0, updated: 0, stale: 0 };
    const records: OrderRecord[] = [];
    for (const node of nodes) {
      const record = fromGraphqlNode(node, secrets.shopDomain, now);
      records.push(record);
      counts[await deps.upsert(record)]++;
    }

    const reportKey = `reports/${now.toISOString().slice(0, 10)}/orders-${now.toISOString().replace(/[:.]/g, '-')}.csv`;
    await deps.putReport(reportKey, toCsv(records));

    const summary: ReconcileSummary = { since, fetched: nodes.length, ...counts, reportKey };
    console.log(JSON.stringify({ msg: 'reconcile finished', ...summary }));
    return summary;
  };
}

/** Prefers a fresh 24-hour token from the client credentials grant; falls back to a fixed token. */
export async function resolveAdminToken(
  secrets: ShopifySecrets,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (secrets.clientId && secrets.clientSecret) {
    const { accessToken } = await getAccessTokenWithClientCredentials(
      { shopDomain: secrets.shopDomain, clientId: secrets.clientId, clientSecret: secrets.clientSecret },
      fetchImpl,
    );
    return accessToken;
  }
  if (secrets.adminToken && secrets.adminToken !== 'set-me') return secrets.adminToken;
  throw new Error('No Shopify credentials: set clientId and clientSecret (or adminToken) in the secret');
}

let realHandler: ReturnType<typeof createReconcileHandler> | undefined;

export const handler = () => {
  if (!realHandler) {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const s3 = new S3Client({});
    const tableName = requireEnv('TABLE_NAME');
    const bucket = requireEnv('BUCKET_NAME');
    const apiVersion = requireEnv('SHOPIFY_API_VERSION');
    realHandler = createReconcileHandler({
      getSecrets: createSecretsLoader(requireEnv('SECRET_ARN')),
      fetchOrders: async (secrets, sinceIso) => {
        const adminToken = await resolveAdminToken(secrets);
        return fetchOrdersUpdatedSince({ shopDomain: secrets.shopDomain, adminToken, apiVersion }, sinceIso);
      },
      upsert: (record) => upsertOrder(doc, tableName, record),
      putReport: async (key, csv) => {
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: csv, ContentType: 'text/csv' }));
      },
      lookbackHours: Number(process.env.LOOKBACK_HOURS ?? '24'),
    });
  }
  return realHandler();
};
