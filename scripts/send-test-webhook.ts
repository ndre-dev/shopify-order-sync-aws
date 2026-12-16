/**
 * Sends a signed fake orders/create webhook to the deployed endpoint.
 *
 *   SHOP_DOMAIN=your-store.myshopify.com SHOPIFY_WEBHOOK_SECRET=... npm run send-test-webhook
 *   SHOP_DOMAIN=your-store.myshopify.com SHOPIFY_WEBHOOK_SECRET=... npm run send-test-webhook -- --bad-signature
 *
 * Use the same shop domain as in Secrets Manager, so test orders and reconciled orders share a partition.
 *
 * Reads the URL from cdk-outputs.json (written by `npm run deploy`), or pass it as the first argument.
 */
import { readFileSync } from 'node:fs';
import { signShopifyBody } from '../src/lib/hmac';
import fixture from '../test/fixtures/orders-create.json';

async function main() {
  const args = process.argv.slice(2);
  const badSignature = args.includes('--bad-signature');
  const url =
    args.find((arg) => arg.startsWith('https://')) ??
    JSON.parse(readFileSync('cdk-outputs.json', 'utf8')).ShopifyOrderSync.WebhookUrl;
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret) throw new Error('Set SHOPIFY_WEBHOOK_SECRET to the same value as in Secrets Manager');
  const shop = process.env.SHOP_DOMAIN;
  if (!shop) throw new Error('Set SHOP_DOMAIN to the shopDomain value in Secrets Manager');

  const id = Date.now();
  const now = new Date().toISOString();
  const body = JSON.stringify({ ...fixture, id, name: `#T${String(id).slice(-5)}`, created_at: now, updated_at: now });

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': 'orders/create',
      'X-Shopify-Shop-Domain': shop,
      'X-Shopify-Webhook-Id': `test-${id}`,
      'X-Shopify-Hmac-Sha256': signShopifyBody(body, badSignature ? 'wrong-secret' : secret),
    },
    body,
  });
  console.log(`${response.status} ${await response.text()}  (order ${id})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
