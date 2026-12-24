/** One order as stored in DynamoDB (partition key: shop, sort key: orderId). */
export interface OrderRecord {
  shop: string;
  orderId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  financialStatus: string;
  fulfillmentStatus: string;
  totalPrice: string;
  currency: string;
  itemCount: number;
  source: 'webhook' | 'reconcile';
  syncedAt: string;
}

/** The fields we use from the REST-style webhook payload (orders/create, orders/updated). */
export interface WebhookOrderPayload {
  id: number | string;
  name: string;
  created_at: string;
  updated_at: string;
  financial_status?: string | null;
  fulfillment_status?: string | null;
  total_price: string;
  /** Total after refunds and order edits. Matches currentTotalPriceSet in GraphQL. */
  current_total_price?: string | null;
  currency: string;
  line_items?: Array<{ quantity: number }>;
}

/** The fields we query from the Admin GraphQL API. */
export interface GraphqlOrderNode {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  displayFinancialStatus?: string | null;
  displayFulfillmentStatus?: string | null;
  subtotalLineItemsQuantity?: number | null;
  currentTotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
}

/** Shopify sends local offsets (e.g. -05:00). Store UTC so string comparison works. */
export function toUtcIso(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  return date.toISOString();
}

/**
 * Shopify sends "2085.90" in webhooks but "1625.0" from GraphQL. Store the currency's own
 * number of decimal places (2 for GBP, 0 for JPY) so both paths write the same string.
 */
export function money(amount: string, currency = 'GBP'): string {
  const value = Number(amount);
  if (amount.trim() === '' || !Number.isFinite(value)) throw new Error(`Invalid amount: ${amount}`);
  let decimals = 2;
  try {
    decimals =
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // Unknown currency code: keep 2 decimal places.
  }
  return value.toFixed(decimals);
}

/**
 * Webhooks use REST status words (null, "partial"); GraphQL uses enums (UNFULFILLED,
 * PARTIALLY_FULFILLED). Map both to the GraphQL words in lower case.
 */
const REST_FULFILLMENT: Record<string, string> = { partial: 'partially_fulfilled' };

function status(value: string | null | undefined, fallback: string): string {
  return (value ?? fallback).toLowerCase();
}

export function fromWebhookPayload(payload: WebhookOrderPayload, shop: string, now: Date = new Date()): OrderRecord {
  return {
    shop,
    orderId: String(payload.id),
    name: payload.name,
    createdAt: toUtcIso(payload.created_at),
    updatedAt: toUtcIso(payload.updated_at),
    financialStatus: status(payload.financial_status, 'pending'),
    fulfillmentStatus:
      REST_FULFILLMENT[status(payload.fulfillment_status, 'unfulfilled')] ??
      status(payload.fulfillment_status, 'unfulfilled'),
    totalPrice: money(payload.current_total_price ?? payload.total_price, payload.currency),
    currency: payload.currency,
    itemCount: (payload.line_items ?? []).reduce((sum, line) => sum + line.quantity, 0),
    source: 'webhook',
    syncedAt: now.toISOString(),
  };
}

export function fromGraphqlNode(node: GraphqlOrderNode, shop: string, now: Date = new Date()): OrderRecord {
  return {
    shop,
    orderId: node.id.split('/').pop() ?? node.id,
    name: node.name,
    createdAt: toUtcIso(node.createdAt),
    updatedAt: toUtcIso(node.updatedAt),
    financialStatus: status(node.displayFinancialStatus, 'pending'),
    fulfillmentStatus: status(node.displayFulfillmentStatus, 'unfulfilled'),
    totalPrice: money(node.currentTotalPriceSet.shopMoney.amount, node.currentTotalPriceSet.shopMoney.currencyCode),
    currency: node.currentTotalPriceSet.shopMoney.currencyCode,
    itemCount: node.subtotalLineItemsQuantity ?? 0,
    source: 'reconcile',
    syncedAt: now.toISOString(),
  };
}
