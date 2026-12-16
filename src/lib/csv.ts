import type { OrderRecord } from './order';

const COLUMNS: Array<keyof OrderRecord> = [
  'shop',
  'orderId',
  'name',
  'createdAt',
  'updatedAt',
  'financialStatus',
  'fulfillmentStatus',
  'totalPrice',
  'currency',
  'itemCount',
];

function escape(value: unknown): string {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(records: OrderRecord[]): string {
  const rows = records.map((record) => COLUMNS.map((column) => escape(record[column])).join(','));
  return [COLUMNS.join(','), ...rows].join('\n') + '\n';
}
