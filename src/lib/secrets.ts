import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

export interface ShopifySecrets {
  /** Signs webhooks. For a webhook created in the Shopify admin, the key shown there; for app webhooks, the client secret. */
  webhookSecret: string;
  shopDomain: string;
  /** Dev Dashboard app credentials. The reconcile job exchanges them for a 24-hour Admin API token on each run. */
  clientId?: string;
  clientSecret?: string;
  /** Optional fixed Admin API token. Used only if no client credentials are set. */
  adminToken?: string;
}

const CACHE_MS = 5 * 60 * 1000;

/** Reads the secret once per warm Lambda, then every five minutes. */
export function createSecretsLoader(
  secretArn: string,
  client: Pick<SecretsManagerClient, 'send'> = new SecretsManagerClient({}),
): () => Promise<ShopifySecrets> {
  let cached: { value: ShopifySecrets; at: number } | undefined;
  return async () => {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
    const result = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
    if (!result.SecretString) throw new Error('Shopify secret is empty');
    const value = JSON.parse(result.SecretString) as ShopifySecrets;
    cached = { value, at: Date.now() };
    return value;
  };
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}
