import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const BASE_URL = "https://demo-fapi.binance.com";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function reply(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}
function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sign(query: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(query)));
}
async function signedRequest(
  path: string, method: "GET" | "POST", values: Record<string, string>,
  apiKey: string, secret: string,
) {
  const params = new URLSearchParams({ ...values, recvWindow: "5000", timestamp: String(Date.now()) });
  const signature = await sign(params.toString(), secret);
  const url = BASE_URL + path;
  const response = await fetch(
    method === "GET" ? url + "?" + params.toString() + "&signature=" + signature : url,
    {
      method,
      headers: {
        "X-MBX-APIKEY": apiKey,
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: method === "POST" ? params.toString() + "&signature=" + signature : undefined,
      signal: AbortSignal.timeout(10000),
    },
  );
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ ok: false, error: "POST_REQUIRED" }, 405);

  try {
    const apiKey = Deno.env.get("BINANCE_API_KEY");
    const apiSecret = Deno.env.get("BINANCE_API_SECRET");
    const configuredBase = (Deno.env.get("BINANCE_BASE_URL") ?? "").replace(/\/$/, "");
    if (!apiKey || !apiSecret || !configuredBase) {
      return reply({ ok: false, error: "BINANCE_DEMO_SECRETS_MISSING" }, 503);
    }
    if (configuredBase !== BASE_URL) return reply({ ok: false, error: "DEMO_BASE_URL_ONLY" }, 500);

    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    // Retain the previous non-executing validation action.
    if (action === "validate_demo_test_order") {
      const params = new URLSearchParams({
        symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "0.001",
        recvWindow: "5000", timestamp: String(Date.now()),
      });
      const signature = await sign(params.toString(), apiSecret);
      const upstream = await fetch(
        BASE_URL + "/fapi/v1/order/test?" + params.toString() + "&signature=" + signature,
        { method: "POST", headers: { "X-MBX-APIKEY": apiKey }, signal: AbortSignal.timeout(10000) },
      );
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        return reply({
          ok: false, environment: "BINANCE_FUTURES_DEMO", validationPassed: false,
          orderPlaced: false, error: "BINANCE_TEST_ORDER_REJECTED", status: upstream.status,
          detail: typeof data?.msg === "string" ? data.msg.slice(0, 240) : "Binance rejected validation",
        }, 502);
      }
      return reply({
        ok: true, environment: "BINANCE_FUTURES_DEMO", validationPassed: true,
        orderPlaced: false, symbol: "BTCUSDT", side: "BUY", type: "MARKET",
        quantity: "0.001", checkedAt: new Date().toISOString(),
        note: "Validation only. No order was created or executed.",
      });
    }

    // This action can create exactly one fixed-size BTCUSDT demo BUY order.
    // It cannot accept arbitrary symbols, sides, order types, or quantities.
    if (action === "place_demo_test_order") {
      return reply({ok:false,error:"BLOCKED_UNPROTECTED_DEMO_ORDER",orderPlaced:false,note:"All demo positions must have a verified Stop Loss, TP1 (60%), and TP2 (40%). Use the protected auto worker only."},403);
    }
    if (action !== "place_demo_test_order") {
      return reply({ ok: false, error: "UNSUPPORTED_ACTION" }, 400);
    }
    if (body?.confirm !== "PLACE_ONE_DEMO_ORDER") {
      return reply({
        ok: false, error: "EXPLICIT_CONFIRMATION_REQUIRED",
        requiredConfirm: "PLACE_ONE_DEMO_ORDER", orderPlaced: false,
      }, 400);
    }

    const account = await signedRequest("/fapi/v2/account", "GET", {}, apiKey, apiSecret);
    if (!account.ok) {
      return reply({ ok: false, error: "DEMO_ACCOUNT_CHECK_FAILED", status: account.status, orderPlaced: false }, 502);
    }
    const a = account.data as Record<string, any>;
    if (a.canTrade !== true) return reply({ ok: false, error: "DEMO_ACCOUNT_TRADING_DISABLED", orderPlaced: false }, 403);

    const available = Number(a.availableBalance ?? 0);
    if (!Number.isFinite(available) || available < 100) {
      return reply({ ok: false, error: "INSUFFICIENT_DEMO_AVAILABLE_BALANCE", availableBalance: String(a.availableBalance ?? "0"), minimumRequired: "100", orderPlaced: false }, 409);
    }

    const existingPosition = Array.isArray(a.positions)
      ? a.positions.find((p: Record<string, unknown>) => p.symbol === "BTCUSDT" && Number(p.positionAmt ?? 0) !== 0)
      : undefined;
    if (existingPosition) {
      return reply({ ok: false, error: "BTCUSDT_POSITION_ALREADY_OPEN", orderPlaced: false, note: "Close the existing BTCUSDT demo position before running this one-time test." }, 409);
    }

    const openOrders = await signedRequest("/fapi/v1/openOrders", "GET", { symbol: "BTCUSDT" }, apiKey, apiSecret);
    if (!openOrders.ok) {
      return reply({ ok: false, error: "DEMO_OPEN_ORDERS_CHECK_FAILED", status: openOrders.status, orderPlaced: false }, 502);
    }
    if (Array.isArray(openOrders.data) && openOrders.data.length > 0) {
      return reply({ ok: false, error: "BTCUSDT_OPEN_ORDERS_EXIST", orderPlaced: false, note: "Cancel or review existing BTCUSDT demo orders first." }, 409);
    }

    // Use isolated margin and 1x leverage for this fixed demo-only test.
    const margin = await signedRequest("/fapi/v1/marginType", "POST", { symbol: "BTCUSDT", marginType: "ISOLATED" }, apiKey, apiSecret);
    if (!margin.ok && Number(margin.data?.code) !== -4046) {
      return reply({ ok: false, error: "DEMO_ISOLATED_MARGIN_SETUP_FAILED", status: margin.status, detail: typeof margin.data?.msg === "string" ? margin.data.msg.slice(0, 180) : "Could not set isolated margin", orderPlaced: false }, 502);
    }
    const leverage = await signedRequest("/fapi/v1/leverage", "POST", { symbol: "BTCUSDT", leverage: "1" }, apiKey, apiSecret);
    if (!leverage.ok) {
      return reply({ ok: false, error: "DEMO_LEVERAGE_SETUP_FAILED", status: leverage.status, detail: typeof leverage.data?.msg === "string" ? leverage.data.msg.slice(0, 180) : "Could not set 1x leverage", orderPlaced: false }, 502);
    }

    const clientOrderId = "EGOAIII-DTEST-" + Date.now();
    const order = await signedRequest("/fapi/v1/order", "POST", {
      symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "0.001",
      newOrderRespType: "RESULT", newClientOrderId: clientOrderId,
    }, apiKey, apiSecret);

    if (!order.ok) {
      return reply({
        ok: false, environment: "BINANCE_FUTURES_DEMO", orderPlaced: false,
        error: "BINANCE_DEMO_ORDER_REJECTED", status: order.status,
        detail: typeof order.data?.msg === "string" ? order.data.msg.slice(0, 240) : "Binance rejected the demo order",
      }, 502);
    }

    const o = order.data as Record<string, unknown>;
    return reply({
      ok: true, environment: "BINANCE_FUTURES_DEMO", orderPlaced: true,
      symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "0.001",
      leverage: 1, marginType: "ISOLATED",
      orderId: o.orderId ?? null, clientOrderId,
      status: o.status ?? "UNKNOWN", executedQty: o.executedQty ?? "0",
      avgPrice: o.avgPrice ?? "0", availableBalanceBefore: String(a.availableBalance),
      checkedAt: new Date().toISOString(),
      warning: "This creates a real Binance DEMO position, not a live-money order. No stop-loss or take-profit is attached; review and close the demo position manually in Binance Demo Trading.",
    });
  } catch (_error) {
    return reply({ ok: false, error: "DEMO_EXECUTION_INTERNAL_ERROR", orderPlaced: false }, 500);
  }
});