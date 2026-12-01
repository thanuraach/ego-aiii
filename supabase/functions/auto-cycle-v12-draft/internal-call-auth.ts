export function buildInternalCallHeaders(serviceKey: string, internalSecret?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${serviceKey}`,
    "apikey": serviceKey,
  };
  if (internalSecret) headers["x-ego-internal-secret"] = internalSecret;
  return headers;
}
