import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { verifyShopifyHmac } from '../lib/hmac';
import { lowerCaseHeaders, rawBodyFromEvent } from '../lib/http';
import { createSecretsLoader, requireEnv, type ShopifySecrets } from '../lib/secrets';

export const PLACEHOLDER = 'set-me';

/** What the webhook Lambda puts on the queue for the worker. */
export interface QueueMessage {
  topic: string;
  shop: string;
  webhookId: string | null;
  receivedAt: string;
  payload: string;
}

export interface WebhookDeps {
  getSecrets: () => Promise<ShopifySecrets>;
  sendToQueue: (body: string) => Promise<void>;
  now?: () => Date;
}

/**
 * Verifies the Shopify signature, queues the order and answers fast.
 * Shopify expects a 2xx within a few seconds, so the real work happens in the worker.
 */
export function createWebhookHandler(deps: WebhookDeps) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const rawBody = rawBodyFromEvent(event);
    const headers = lowerCaseHeaders(event.headers);
    const { webhookSecret } = await deps.getSecrets();

    // The stack deploys a placeholder secret. Until the real key is set, accept nothing:
    // the placeholder is public in this repo, so anyone could sign with it.
    if (!webhookSecret || webhookSecret === PLACEHOLDER) {
      console.error(JSON.stringify({ msg: 'webhook secret not configured' }));
      return { statusCode: 503, body: 'not configured' };
    }

    if (!verifyShopifyHmac(rawBody, headers['x-shopify-hmac-sha256'], webhookSecret)) {
      console.warn(JSON.stringify({ msg: 'rejected webhook: bad signature', shop: headers['x-shopify-shop-domain'] }));
      return { statusCode: 401, body: 'invalid signature' };
    }

    const message: QueueMessage = {
      topic: headers['x-shopify-topic'] ?? 'unknown',
      shop: headers['x-shopify-shop-domain'] ?? 'unknown',
      webhookId: headers['x-shopify-webhook-id'] ?? null,
      receivedAt: (deps.now ?? (() => new Date()))().toISOString(),
      payload: rawBody.toString('utf8'),
    };
    await deps.sendToQueue(JSON.stringify(message));
    console.log(
      JSON.stringify({ msg: 'queued webhook', topic: message.topic, shop: message.shop, webhookId: message.webhookId }),
    );
    return { statusCode: 200, body: 'ok' };
  };
}

let realHandler: ReturnType<typeof createWebhookHandler> | undefined;

export const handler = (event: APIGatewayProxyEventV2) => {
  if (!realHandler) {
    const sqs = new SQSClient({});
    const queueUrl = requireEnv('QUEUE_URL');
    realHandler = createWebhookHandler({
      getSecrets: createSecretsLoader(requireEnv('SECRET_ARN')),
      sendToQueue: async (body) => {
        await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
      },
    });
  }
  return realHandler(event);
};
