export interface ProxyResult {
  status: number;
  json: unknown;
}

export async function proxyJson(
  address: string,
  method: string,
  path: string,
  body: unknown,
  internalToken: string,
  traceId?: string,
): Promise<ProxyResult> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (internalToken) headers["x-internal-token"] = internalToken;
  if (traceId) headers["x-trace-id"] = traceId;

  const res = await fetch(`${address}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
