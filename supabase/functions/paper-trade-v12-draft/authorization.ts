export function constantTimeEqual(expected: string, supplied: string): boolean {
  if (expected.length !== supplied.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  }
  return difference === 0;
}

/**
 * Fail-closed guard for paper-trading endpoints.
 * Apply to every action because report responses also contain account data.
 * The caller must load the expected secret from an Edge Function secret;
 * never from request data, query parameters, or the browser.
 */
export function authorizePaperTradeRequest(
  request: Request,
  expectedSecret: string | undefined,
): Response | null {
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "method_not_allowed" }), {
      status: 405,
      headers: { "content-type": "application/json" },
    });
  }

  if (!expectedSecret || expectedSecret.length < 32) {
    return new Response(JSON.stringify({ ok: false, error: "internal_auth_not_configured" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }

  const supplied = request.headers.get("x-ego-internal-secret") ?? "";
  if (!constantTimeEqual(expectedSecret, supplied)) {
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  return null;
}
