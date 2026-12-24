/**
 * Load test: sends signed orders/create webhooks at a fixed rate, waits for the queue to drain,
 * then checks every order reached DynamoDB and measures end-to-end latency.
 *
 *   npm run load-test -- --count 1000 --rate 16
 *   npm run load-test -- --count 200 --rate 100      # burst above the API throttle (expect 429s)
 *
 * Uses a separate shop partition (load-test.myshopify.com) and deletes this run's rows at the end
 * unless you pass --keep. Reads the signing key from Secrets Manager; never prints or stores it.
 * Uses your current AWS CLI credentials (set AWS_PROFILE to pick a profile).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { signShopifyBody } from '../src/lib/hmac';
import fixture from '../test/fixtures/orders-create.json';

const PROFILE = ['--region', 'eu-north-1', '--output', 'json'];
const SHOP = 'load-test.myshopify.com';

function aws<T>(args: string[]): T {
  return JSON.parse(
    execFileSync('aws', [...args, ...PROFILE], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) || '{}',
  ) as T;
}

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : Number(process.argv[index + 1]);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const count = arg('count', 1000);
  const rate = arg('rate', 16);
  const keep = process.argv.includes('--keep');
  const outputs = JSON.parse(readFileSync('cdk-outputs.json', 'utf8')).ShopifyOrderSync;

  const secret = aws<{ SecretString: string }>([
    'secretsmanager',
    'get-secret-value',
    '--secret-id',
    outputs.SecretName,
  ]);
  const { webhookSecret } = JSON.parse(secret.SecretString) as { webhookSecret: string };
  const concurrency = aws<{ AccountLimit: { ConcurrentExecutions: number } }>(['lambda', 'get-account-settings'])
    .AccountLimit.ConcurrentExecutions;

  const runId = `lt${Date.now()}`;
  const statuses: Record<number, number> = {};
  const responseMs: number[] = [];
  const accepted: string[] = [];
  console.log(
    `Run ${runId}: sending ${count} webhooks at ${rate}/s (account Lambda concurrency limit: ${concurrency})`,
  );

  const started = Date.now();
  const requests: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    const due = started + (i * 1000) / rate;
    const wait = due - Date.now();
    if (wait > 0) await sleep(wait);
    const orderId = `${runId}-${String(i).padStart(5, '0')}`;
    const sentAt = new Date().toISOString();
    const body = JSON.stringify({ ...fixture, id: orderId, name: `#LT${i}`, created_at: sentAt, updated_at: sentAt });
    const t0 = performance.now();
    requests.push(
      fetch(outputs.WebhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Topic': 'orders/create',
          'X-Shopify-Shop-Domain': SHOP,
          'X-Shopify-Webhook-Id': orderId,
          'X-Shopify-Hmac-Sha256': signShopifyBody(body, webhookSecret),
        },
        body,
      })
        .then((response) => {
          responseMs.push(performance.now() - t0);
          statuses[response.status] = (statuses[response.status] ?? 0) + 1;
          if (response.status === 200) accepted.push(orderId);
        })
        .catch(() => {
          statuses[0] = (statuses[0] ?? 0) + 1;
        }),
    );
  }
  await Promise.all(requests);
  const sendSeconds = (Date.now() - started) / 1000;
  console.log(`Sent in ${sendSeconds.toFixed(1)} s. Status codes: ${JSON.stringify(statuses)}`);

  // Wait until the queue is empty and every accepted order is in DynamoDB.
  const countKey = [
    '--key-condition-expression',
    'shop = :s AND begins_with(orderId, :p)',
    '--expression-attribute-values',
    JSON.stringify({ ':s': { S: SHOP }, ':p': { S: runId } }),
  ];
  const drainStart = Date.now();
  while (Date.now() - drainStart < 10 * 60 * 1000) {
    const queue = aws<{ Attributes: Record<string, string> }>([
      'sqs',
      'get-queue-attributes',
      '--queue-url',
      outputs.QueueUrl,
      '--attribute-names',
      'ApproximateNumberOfMessages',
      'ApproximateNumberOfMessagesNotVisible',
    ]).Attributes;
    const stored = aws<{ Count: number }>([
      'dynamodb',
      'query',
      '--table-name',
      outputs.TableName,
      '--select',
      'COUNT',
      ...countKey,
    ]).Count;
    const inQueue = Number(queue.ApproximateNumberOfMessages) + Number(queue.ApproximateNumberOfMessagesNotVisible);
    process.stdout.write(`\r  stored ${stored}/${accepted.length}, in queue ${inQueue}   `);
    if (stored >= accepted.length && inQueue === 0) break;
    await sleep(3000);
  }
  console.log();

  const items = aws<{ Items: Array<{ orderId: { S: string }; createdAt: { S: string }; syncedAt: { S: string } }> }>([
    'dynamodb',
    'query',
    '--table-name',
    outputs.TableName,
    ...countKey,
    '--projection-expression',
    'orderId, createdAt, syncedAt',
  ]).Items;
  const endToEndMs = items.map((item) => Date.parse(item.syncedAt.S) - Date.parse(item.createdAt.S));
  const dlq = Number(
    aws<{ Attributes: Record<string, string> }>([
      'sqs',
      'get-queue-attributes',
      '--queue-url',
      outputs.DeadLetterQueueUrl,
      '--attribute-names',
      'ApproximateNumberOfMessages',
    ]).Attributes.ApproximateNumberOfMessages,
  );

  const lost = accepted.length - items.length;
  const result = {
    date: new Date().toISOString().slice(0, 10),
    count,
    rate,
    lambdaConcurrencyLimit: concurrency,
    statuses,
    accepted: accepted.length,
    stored: items.length,
    lost,
    deadLetterQueue: dlq,
    responseP50: Math.round(percentile(responseMs, 50)),
    responseP95: Math.round(percentile(responseMs, 95)),
    responseP99: Math.round(percentile(responseMs, 99)),
    endToEndP50: Math.round(percentile(endToEndMs, 50)),
    endToEndP95: Math.round(percentile(endToEndMs, 95)),
    endToEndMax: Math.round(Math.max(...endToEndMs)),
    drainSeconds: Math.round((Date.now() - started) / 1000),
  };
  console.log(JSON.stringify(result, null, 2));

  if (!keep && items.length > 0) {
    for (let i = 0; i < items.length; i += 25) {
      const batch = items.slice(i, i + 25).map((item) => ({
        DeleteRequest: { Key: { shop: { S: SHOP }, orderId: { S: item.orderId.S } } },
      }));
      aws(['dynamodb', 'batch-write-item', '--request-items', JSON.stringify({ [outputs.TableName]: batch })]);
    }
    console.log(`Deleted ${items.length} load-test rows from the ${SHOP} partition.`);
  }
  if (lost > 0 || dlq > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
