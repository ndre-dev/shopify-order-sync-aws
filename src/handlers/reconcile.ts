import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { toCsv } from '../lib/csv';
import { emitMetrics } from '../lib/metrics';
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
  log?: (line: string) => void;
}

/** Orders newer than this may still be in the queue, so they don't count as missed. */
export const MISSED_GRACE_MS = 10 * 60 * 1000;

export interface ReconcileSummary {
  since: string;
  fetched: number;
  created: number;
  updated: number;
  stale: number;
  /** Orders the webhooks never delivered: created by reconcile and older than the grace period. */
  missed: number;
  reportKey: string;
}

/**
 * Safety net for missed webhooks. Pulls every order updated in the lookback window
 * from the Admin API, fills any gaps in DynamoDB and writes a CSV report to S3.
 * "missed" counts orders the webhooks never delivered and feeds the MissedOrders alarm.
 */
export function createReconcileHandler(deps: ReconcileDeps) {
  return async (): Promise<ReconcileSummary> => {
    const now = (deps.now ?? (() => new Date()))();
    const since = new Date(now.getTime() - deps.lookbackHours * 3600 * 1000).toISOString();
    const secrets = await deps.getSecrets();
    const nodes = await deps.fetchOrders(secrets, since);

    const counts = { created: 0, updated: 0, stale: 0 };
    let missed = 0;
    const graceCutoff = new Date(now.getTime() - MISSED_GRACE_MS).toISOString();
    const records: OrderRecord[] = [];
    for (const node of nodes) {
      const record = fromGraphqlNode(node, secrets.shopDomain, now);
      records.push(record);
      const result = await deps.upsert(record);
      counts[result]++;
      if (result === 'created' && record.createdAt <= graceCutoff) missed++;
    }

    const reportKey = `reports/${now.toISOString().slice(0, 10)}/orders-${now.toISOString().replace(/[:.]/g, '-')}.csv`;
    await deps.putReport(reportKey, toCsv(records));

    const summary: ReconcileSummary = { since, fetched: nodes.length, ...counts, missed, reportKey };
    const log = deps.log ?? console.log;
    log(JSON.stringify({ msg: 'reconcile finished', ...summary }));
    emitMetrics({ OrdersFetched: summary.fetched, MissedOrders: missed }, log, now);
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
