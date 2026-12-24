import type { GraphqlOrderNode } from './order';

export interface AdminClientOptions {
  shopDomain: string;
  adminToken: string;
  apiVersion: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

const ORDERS_QUERY = /* GraphQL */ `
  query OrdersUpdatedSince($cursor: String, $query: String!) {
    orders(first: 100, after: $cursor, query: $query, sortKey: UPDATED_AT) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        createdAt
        updatedAt
        displayFinancialStatus
        displayFulfillmentStatus
        subtotalLineItemsQuantity
        currentTotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
      }
    }
  }
`;

interface GraphqlResponse<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface ClientCredentials {
  shopDomain: string;
  clientId: string;
  clientSecret: string;
}

/**
 * Client credentials grant: exchanges a Dev Dashboard app's client ID and secret for an
 * Admin API token that lasts 24 hours. Works for stores in the same Shopify organization
 * that have the app installed. No refresh token: ask for a new one each run.
 */
export async function getAccessTokenWithClientCredentials(
  credentials: ClientCredentials,
  fetchImpl: typeof fetch = fetch,
): Promise<{ accessToken: string; scope: string; expiresIn: number }> {
  const response = await fetchImpl(`https://${credentials.shopDomain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    }).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    scope?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || !body.access_token) {
    throw new Error(`Shopify token request failed (${response.status}): ${body.error ?? 'no access_token'}`);
  }
  return { accessToken: body.access_token, scope: body.scope ?? '', expiresIn: body.expires_in ?? 0 };
}

/** POSTs a GraphQL query. Retries rate limits (429, THROTTLED) and 5xx with exponential backoff. */
export async function adminGraphql<T>(
  options: AdminClientOptions,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const { fetchImpl = fetch, sleep = defaultSleep, maxAttempts = 5 } = options;
  const url = `https://${options.shopDomain}/admin/api/${options.apiVersion}/graphql.json`;

  for (let attempt = 1; ; attempt++) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': options.adminToken,
      },
      body: JSON.stringify({ query, variables }),
    });

    const retryable = response.status === 429 || response.status >= 500;
    let body: GraphqlResponse<T> | undefined;
    if (!retryable) {
      if (!response.ok) throw new Error(`Shopify Admin API returned ${response.status}`);
      body = (await response.json()) as GraphqlResponse<T>;
    }
    const throttled = body?.errors?.some((e) => e.extensions?.code === 'THROTTLED') ?? false;

    if (retryable || throttled) {
      if (attempt >= maxAttempts) throw new Error(`Shopify Admin API still throttled after ${attempt} attempts`);
      await sleep(Math.min(500 * 2 ** (attempt - 1), 8000));
      continue;
    }
    if (body?.errors?.length) throw new Error(`Shopify GraphQL error: ${body.errors[0].message}`);
    if (!body?.data) throw new Error('Shopify GraphQL response had no data');
    return body.data;
  }
}

/** Shopify search syntax expects plain ISO timestamps, so drop the milliseconds. */
function withoutMilliseconds(iso: string): string {
  return iso.replace(/\.\d{3}Z$/, 'Z');
}

/** Fetches every order updated since `sinceIso`, following pagination. */
export async function fetchOrdersUpdatedSince(
  options: AdminClientOptions,
  sinceIso: string,
): Promise<GraphqlOrderNode[]> {
  const nodes: GraphqlOrderNode[] = [];
  let cursor: string | null = null;
  do {
    const data: {
      orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GraphqlOrderNode[] };
    } = await adminGraphql(options, ORDERS_QUERY, { cursor, query: `updated_at:>='${withoutMilliseconds(sinceIso)}'` });
    nodes.push(...data.orders.nodes);
    cursor = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
  } while (cursor);
  return nodes;
}
