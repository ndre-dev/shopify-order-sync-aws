import type { APIGatewayProxyEventV2 } from 'aws-lambda';

/** API Gateway may base64-encode the body. Decode it before checking the signature. */
export function rawBodyFromEvent(event: Pick<APIGatewayProxyEventV2, 'body' | 'isBase64Encoded'>): Buffer {
  const body = event.body ?? '';
  return event.isBase64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
}

/** HTTP API (v2) sends header names in lower case, but normalise anyway. */
export function lowerCaseHeaders(headers: Record<string, string | undefined> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key.toLowerCase()] = value;
  }
  return out;
}
