import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizePaperTradeRequest } from "../paper-trade-v12-draft/authorization.ts";
import { createMathPreviewHandler } from "../combine-signal-v17-draft/math-preview-handler.ts";
import { createSupabaseMathPreviewRepository } from "../combine-signal-v17-draft/math-preview-supabase-repository.ts";
import { buildMathSignalRow } from "./signal-row.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const PRIMARY_TIMEFRAMES = new Set(["5m", "15m", "1h", "4h"]);
const REFRESH_TIMEFRAMES = ["5m", "15m", "1h", "4h", "8h", "1d", "1w"] as const;
const MINUTES: Record<string, number> = {
  "5m": 5, "15m": 15, "1h": 60, "4h": 240,
};

function constantTimeEqual(expected: string, supplied: string): boolean {
  if (expected.length !== supplied.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return difference === 0;
}

Deno.serve(async (request) => {
  try {
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    if (body.dry_run === true) {
      const expectedPin = Deno.env.get("DASHBOARD_PIN") ?? "";
      const suppliedPin = request.headers.get("x-dashboard-pin") ?? "";
      if (expectedPin.length < 8 || !constantTimeEqual(expectedPin, suppliedPin)) {
        return json({ ok: false, error: "unauthorized_dashboard_dry_run" }, 401);
      }
    } else {
      const denied = authorizePaperTradeRequest(request, Deno.env.get("EGO_INTERNAL_CRON_SECRET"));
      if (denied) return denied;
    }
    const symbol = String(body.symbol ?? "").toUpperCase();
    const timeframe = String(body.timeframe ?? body.interval ?? "15m");
    if (!/^[A-Z0-9]{2,20}USDT$/.test(symbol) || !PRIMARY_TIMEFRAMES.has(timeframe)) {
      return json({ ok: false, error: "A valid Binance symbol and supported timeframe are required" }, 400);
    }
    const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("Supabase server credentials missing");
    const db = createClient(url, key);

    // Refresh market data and indicators before analysis. The Mathematics path
    // never calls Gemini or any other paid AI provider.
    const refresh: Array<{ timeframe: string; ok: boolean; reason?: string }> = [];
    for (const tf of REFRESH_TIMEFRAMES) {
      const candles = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/fetch-candles`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}`, apikey: key },
        body: JSON.stringify({ symbol, interval: tf, limit: 300 }),
      });
      let candleBody: any = {};
      try { candleBody = await candles.json(); } catch { candleBody = {}; }
      if (!candles.ok || candleBody.ok !== true) {
        refresh.push({ timeframe: tf, ok: false, reason: candleBody.error ?? "candle_refresh_failed" });
        if (tf === timeframe) return json({ ok: true, created: false, decision: "WAIT", refresh, reason: "Primary candle refresh failed", signals_created: 0, paper_trades_created: 0, real_orders_placed: 0 });
        continue;
      }
      const indicators = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/calc-indicators-`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}`, apikey: key },
        body: JSON.stringify({ symbol, interval: tf }),
      });
      let indicatorBody: any = {};
      try { indicatorBody = await indicators.json(); } catch { indicatorBody = {}; }
      const ready = indicators.ok && indicatorBody.ok === true;
      refresh.push({ timeframe: tf, ok: ready, ...(ready ? {} : { reason: indicatorBody.error ?? "indicator_refresh_failed" }) });
      if (tf === timeframe && !ready) {
        return json({ ok: true, created: false, decision: "WAIT", refresh, reason: "Primary indicator calculation failed", signals_created: 0, paper_trades_created: 0, real_orders_placed: 0 });
      }
    }

    const { data: account, error: accountError } = await db.from("paper_accounts")
      .select("id,account_type").eq("id", 3).maybeSingle();
    if (accountError) throw new Error(accountError.message);
    if (!account || account.account_type !== "MATHEMATICAL") {
      return json({ ok: false, error: "Mathematics paper account is not provisioned" }, 409);
    }

    const handler = createMathPreviewHandler(createSupabaseMathPreviewRepository(db));
    const previewResponse = await handler(new Request(request.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ math_preview: true, symbol, interval: timeframe }),
    }));
    const preview = await previewResponse.json();
    if (previewResponse.status !== 200 || preview.ok !== true) {
      return json({ ok: false, error: "Mathematics analysis failed", detail: preview }, 502);
    }
    if (!preview.mathematics) {
      return json({
        ok: true, created: false, decision: "WAIT", symbol, timeframe,
        reason: preview.reason ?? "Primary data not ready",
        diagnostics: preview.diagnostics ?? null, refresh,
        signals_created: 0, paper_trades_created: 0, real_orders_placed: 0,
      });
    }

    const mathDecision = preview.mathematics.decision;
    if ((mathDecision !== "LONG" && mathDecision !== "SHORT") ||
        preview.mathematics.dataQuality?.ready !== true ||
        !preview.mathematics.levels) {
      return json({
        ok: true, created: false, decision: "WAIT", symbol, timeframe,
        reason: "Mathematics engine did not produce a fully validated directional signal",
        scores: preview.mathematics.scores ?? null,
        data_quality: preview.mathematics.dataQuality ?? null,
        signals_created: 0, paper_trades_created: 0, real_orders_placed: 0,
      });
    }

    const { data: indicator, error: indicatorError } = await db.from("indicators")
      .select("candle_time,data").eq("symbol", symbol).eq("timeframe", timeframe).maybeSingle();
    if (indicatorError) throw new Error(indicatorError.message);
    if (!indicator?.candle_time) {
      return json({ ok: true, created: false, decision: "WAIT", reason: "No validated source candle timestamp" });
    }
    const rawPrice = Number(indicator.data?.price);
    const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null;
    const expiresAt = new Date(Date.now() + MINUTES[timeframe] * 2 * 60_000).toISOString();
    const row = buildMathSignalRow({
      symbol, timeframe, price, sourceCandleTime: indicator.candle_time,
      expiresAt, mathematics: preview.mathematics,
    });

    // Safe integration mode: refreshes candles/indicators and runs the full
    // Mathematics analysis, but deliberately skips the math_signals INSERT.
    if (body.dry_run === true) {
      return json({
        ok: true, dry_run: true, would_insert: true, created: false,
        decision: row.direction, symbol, timeframe, source_candle_time: indicator.candle_time,
        proposed_signal: row, refresh,
        signals_created: 0, paper_trades_created: 0, real_orders_placed: 0,
      });
    }

    const { data: inserted, error: insertError } = await db.from("math_signals")
      .insert(row).select("id").single();
    if (insertError?.code === "23505") {
      const { data: existing, error: existingError } = await db.from("math_signals")
        .select("id,direction,created_at").eq("symbol", symbol).eq("timeframe", timeframe)
        .eq("source_candle_time", indicator.candle_time).maybeSingle();
      if (existingError) throw new Error(existingError.message);
      return json({
        ok: true, created: false, duplicate: true, signal_id: existing?.id ?? null,
        decision: existing?.direction ?? row.direction, symbol, timeframe,
        source_candle_time: indicator.candle_time,
        signals_created: 0, paper_trades_created: 0, real_orders_placed: 0,
      });
    }
    if (insertError) throw new Error(insertError.message);
    return json({
      ok: true, created: true, signal_id: inserted.id, decision: row.direction,
      symbol, timeframe, source_candle_time: indicator.candle_time,
      scores: row.reasons.scores, data_quality: row.reasons.data_quality,
      risk_tags: row.risk_tags, refresh,
      signals_created: 1, paper_trades_created: 0, real_orders_placed: 0,
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
