import { authorizePaperTradeRequest } from "../paper-trade-v12-draft/authorization.ts";
import { createGeminiAnalysisClient, GeminiAnalysisError, type GeminiUsageType } from "../_shared/gemini-analysis-client.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const CORE_TIMEFRAMES = ["5m", "15m", "1h", "4h", "8h", "1d"] as const;
const PRIMARY_TIMEFRAMES = new Set(["5m", "15m", "1h", "4h", "8h", "1d"]);

async function callInternal(
  name: string,
  payload: unknown,
  supabaseUrl: string,
  serviceRoleKey: string,
) {
  const response = await fetch(`${supabaseUrl.replace(/\/+$/, "")}/functions/v1/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${serviceRoleKey}`,
      apikey: serviceRoleKey,
    },
    body: JSON.stringify(payload),
  });
  let body: any;
  try { body = await response.json(); }
  catch { body = { ok: false, error: "Invalid JSON from " + name }; }
  return { status: response.status, body };
}

/**
 * Draft-only Gemini signal preparation for AI paper account 2.
 * All Gemini calls pass through ai-analyze-gemini and its shared 18+2 quota.
 * This function never opens paper trades or places exchange orders.
 */
Deno.serve(async (request) => {
  const denied = authorizePaperTradeRequest(request, Deno.env.get("EGO_INTERNAL_CRON_SECRET"));
  if (denied) return denied;

  try {
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }

    if (Number(body.account_id) !== 2) {
      return json({ ok: false, error: "Gemini signal producer is restricted to AI paper account 2" }, 400);
    }

    const symbol = String(body.symbol ?? "").toUpperCase();
    const interval = String(body.interval ?? "15m");
    const usageType = String(body.usage_type ?? "automatic") as GeminiUsageType;

    if (!/^[A-Z0-9]{2,20}USDT$/.test(symbol) || !PRIMARY_TIMEFRAMES.has(interval)) {
      return json({ ok: false, error: "Invalid Binance symbol or primary timeframe" }, 400);
    }
    if (usageType !== "automatic" && usageType !== "manual") {
      return json({ ok: false, error: "usage_type must be automatic or manual" }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) {
      return json({ ok: false, error: "Supabase server configuration is incomplete" }, 503);
    }

    // Prepare the same core candle/indicator set before requesting Gemini.
    const prepared: Array<{ timeframe: string; candles: number }> = [];
    for (const timeframe of CORE_TIMEFRAMES) {
      const candles = await callInternal("fetch-candles", {
        symbol, interval: timeframe, limit: 300,
      }, supabaseUrl, serviceRoleKey);
      if (candles.status !== 200 || candles.body?.ok !== true) {
        return json({
          ok: false, stage: "fetch-candles", timeframe,
          error: candles.body?.error ?? "Candle preparation failed",
          gemini_called: false, quota_reserved: false,
        }, 502);
      }

      const indicators = await callInternal("calc-indicators-", {
        symbol, interval: timeframe,
      }, supabaseUrl, serviceRoleKey);
      if (indicators.status !== 200 || indicators.body?.ok !== true) {
        return json({
          ok: false, stage: "calc-indicators", timeframe,
          error: indicators.body?.error ?? "Indicator calculation failed",
          gemini_called: false, quota_reserved: false,
        }, 502);
      }
      prepared.push({ timeframe, candles: Number(candles.body?.saved ?? 0) });
    }

    // The existing endpoint alone reserves the global daily quota.
    const gemini = createGeminiAnalysisClient({ supabaseUrl, serviceRoleKey });
    let analysis;
    try {
      analysis = await gemini.analyze({ symbol, interval, usageType });
    } catch (error) {
      if (error instanceof GeminiAnalysisError) {
        return json({
          ok: false, stage: "gemini", status: error.status,
          error: error.message, quota: error.quota,
          prepared, signals_created: 0, paper_trades_created: 0, real_orders_placed: 0,
        }, error.status === 429 ? 429 : 502);
      }
      throw error;
    }

    const combined = await callInternal("combine-signal", {
      symbol, interval,
    }, supabaseUrl, serviceRoleKey);
    if (combined.status !== 200 || combined.body?.ok !== true) {
      return json({
        ok: false, stage: "combine-signal",
        error: combined.body?.error ?? "Signal combination failed",
        quota: analysis.quota ?? null,
        prepared, gemini_called: true, signals_created: 0,
        paper_trades_created: 0, real_orders_placed: 0,
      }, 502);
    }

    return json({
      ok: true, account_id: 2, symbol, interval, usage_type: usageType,
      quota: analysis.quota ?? null, prepared,
      decision: combined.body?.combined ?? combined.body?.decision ?? combined.body?.combined_decision ?? "WAIT",
      rule_decision: combined.body?.rule_decision ?? null,
      disagreement: combined.body?.disagreement ?? null,
      agreement_score: combined.body?.agreement_score ?? null,
      gemini_called: true, signals_created: 1,
      paper_trades_created: 0, real_orders_placed: 0,
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
