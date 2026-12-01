import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizePaperTradeRequest } from "../paper-trade-v12-draft/authorization.ts";
import { createMathPreviewHandler } from "../combine-signal-v17-draft/math-preview-handler.ts";
import { createSupabaseMathPreviewRepository } from "../combine-signal-v17-draft/math-preview-supabase-repository.ts";
import { buildMathSignalRow } from "./signal-row.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const PRIMARY_TIMEFRAMES = new Set(["5m", "15m", "1h", "4h", "8h", "1d"]);
const MINUTES: Record<string, number> = {
  "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "8h": 480, "1d": 1440, "1w": 10080,
};

Deno.serve(async (request) => {
  const denied = authorizePaperTradeRequest(request, Deno.env.get("EGO_INTERNAL_CRON_SECRET"));
  if (denied) return denied;
  try {
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    const symbol = String(body.symbol ?? "").toUpperCase();
    const timeframe = String(body.timeframe ?? body.interval ?? "15m");
    if (!/^[A-Z0-9]{3,24}$/.test(symbol) || !PRIMARY_TIMEFRAMES.has(timeframe)) {
      return json({ ok: false, error: "A valid Binance symbol and supported timeframe are required" }, 400);
    }
    const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("Supabase server credentials missing");
    const db = createClient(url, key);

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
        diagnostics: preview.diagnostics ?? null,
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
      risk_tags: row.risk_tags,
      signals_created: 1, paper_trades_created: 0, real_orders_placed: 0,
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
