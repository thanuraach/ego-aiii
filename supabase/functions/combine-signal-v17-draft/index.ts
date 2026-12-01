import { createMathPreviewHandler } from "./math-preview-handler.ts";
import { createSupabaseMathPreviewRepository } from "./math-preview-supabase-repository.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
const num = (x: any) => (typeof x === "number" && isFinite(x) ? x : (typeof x === "string" && x.trim() !== "" && isFinite(Number(x)) ? Number(x) : null));
const rd = (x: number) => Number(x.toFixed(8));

const CORE_TIMEFRAMES = ["5m", "15m", "1h", "4h", "8h", "1d"];
const ALL_TIMEFRAMES = [...CORE_TIMEFRAMES, "1w"];
const MINUTES: Record<string, number> = {
  "1m": 1, "3m": 3, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "2h": 120,
  "4h": 240, "6h": 360, "8h": 480, "12h": 720, "1d": 1440, "1w": 10080,
};

function ruleEngine(d: any) {
  const price = num(d?.price), e20 = num(d?.ema?.e20), e50 = num(d?.ema?.e50), e200 = num(d?.ema?.e200);
  const rsi = num(d?.rsi14), hist = num(d?.macd?.hist), adx = num(d?.adx14?.adx);
  const pdi = num(d?.adx14?.plus_di), mdi = num(d?.adx14?.minus_di), atr = num(d?.atr14);
  if ([price, e20, e50, e200, rsi, hist, adx, pdi, mdi, atr].some((x) => x === null)) {
    return { decision: "UNAVAILABLE", notes: ["Required indicator fields are missing"] };
  }

  let L = 0, S = 0;
  if (price! > e50! && e20! > e50!) L++;
  if (price! < e50! && e20! < e50!) S++;
  if (price! > e200!) L++; else S++;
  if (hist! > 0) L++; else if (hist! < 0) S++;
  if (pdi! > mdi!) L++; else if (mdi! > pdi!) S++;
  if (rsi! >= 50 && rsi! <= 70) L++;
  if (rsi! <= 50 && rsi! >= 30) S++;

  let decision = "WAIT";
  if (adx! >= 20) {
    if (L >= 4 && rsi! < 70) decision = "LONG";
    else if (S >= 4 && rsi! > 30) decision = "SHORT";
  }
  return {
    decision, long_score: L, short_score: S, adx, rsi,
    notes: [`LONG ${L}/5, SHORT ${S}/5, ADX ${adx!.toFixed(1)}, RSI ${rsi!.toFixed(1)}`],
  };
}


function qualityScore(d: any, candles: any[], minRR: number) {
  const price = num(d?.price), e20 = num(d?.ema?.e20), e50 = num(d?.ema?.e50), e200 = num(d?.ema?.e200);
  const rsi = num(d?.rsi14), hist = num(d?.macd?.hist), adx = num(d?.adx14?.adx);
  const pdi = num(d?.adx14?.plus_di), mdi = num(d?.adx14?.minus_di), atr = num(d?.atr14);
  const support = num(d?.support_50), resistance = num(d?.resistance_50);
  const fib = d?.fibonacci_100?.levels ?? {};
  if ([price,e20,e50,e200,rsi,hist,adx,pdi,mdi,atr].some(x => x === null) || price! <= 0 || atr! <= 0) {
    return { ok:false, reason:"required_indicator_data_missing" };
  }
  const long: Record<string, number> = {};
  const short: Record<string, number> = {};
  const notes: string[] = [];

  // Trend (25): multi-EMA alignment and price location.
  long.trend = (price! > e50! ? 10 : 0) + (e20! > e50! ? 8 : 0) + (price! > e200! ? 7 : 0);
  short.trend = (price! < e50! ? 10 : 0) + (e20! < e50! ? 8 : 0) + (price! < e200! ? 7 : 0);

  // Momentum (20): RSI regime plus MACD histogram direction.
  long.momentum = ((rsi! >= 50 && rsi! <= 68) ? 12 : (rsi! > 68 && rsi! < 75 ? 5 : 0)) + (hist! > 0 ? 8 : 0);
  short.momentum = ((rsi! <= 50 && rsi! >= 32) ? 12 : (rsi! < 32 && rsi! > 25 ? 5 : 0)) + (hist! < 0 ? 8 : 0);

  // Volume (15): current closed candle volume versus previous 20 closed candles.
  const vols = candles.map(c => num(c.volume)).filter((v): v is number => v !== null && v >= 0);
  const volRatio = vols.length >= 6 && vols.slice(1).length ? vols[0] / Math.max(vols.slice(1).reduce((a,b)=>a+b,0)/vols.slice(1).length, 1e-12) : null;
  long.volume = volRatio === null ? 0 : (volRatio >= 1.5 ? 15 : volRatio >= 1.15 ? 10 : volRatio >= 0.8 ? 5 : 0);
  short.volume = long.volume;
  if (volRatio === null) notes.push("Volume history insufficient; volume score zero");
  else notes.push("Latest/20-candle average volume ratio: " + volRatio.toFixed(2));

  // S/R (15): reward room to the next opposing level; do not infer reversal from proximity alone.
  const roomUp = resistance !== null ? (resistance! - price!) / atr! : null;
  const roomDown = support !== null ? (price! - support!) / atr! : null;
  long.structure = roomUp === null ? 0 : (roomUp! >= 2 ? 15 : roomUp! >= 1.25 ? 10 : roomUp! >= 0.75 ? 5 : 0);
  short.structure = roomDown === null ? 0 : (roomDown! >= 2 ? 15 : roomDown! >= 1.25 ? 10 : roomDown! >= 0.75 ? 5 : 0);
  if (roomUp !== null && roomUp! < 0.75) notes.push("LONG room to resistance is tight");
  if (roomDown !== null && roomDown! < 0.75) notes.push("SHORT room to support is tight");

  // Fibonacci (10): nearest stored retracement level within 0.5 ATR; direction follows price relative to level.
  const fibValues = Object.values(fib).map(num).filter((v): v is number => v !== null);
  const nearestFib = fibValues.length ? fibValues.sort((a,b)=>Math.abs(a-price!)-Math.abs(b-price!))[0] : null;
  const fibNear = nearestFib !== null && Math.abs(price! - nearestFib!) <= 0.5 * atr!;
  long.fibonacci = fibNear && price! >= nearestFib! ? 10 : 0;
  short.fibonacci = fibNear && price! <= nearestFib! ? 10 : 0;
  if (nearestFib === null) notes.push("Fibonacci levels unavailable");

  // ADX/DI + volatility (10): trend strength direction and ATR sanity.
  const atrPct = atr! / price! * 100;
  long.regime = (adx! >= 20 && pdi! > mdi! ? 7 : 0) + (atrPct >= 0.1 && atrPct <= 8 ? 3 : 0);
  short.regime = (adx! >= 20 && mdi! > pdi! ? 7 : 0) + (atrPct >= 0.1 && atrPct <= 8 ? 3 : 0);

  // Risk/reward (5): levels must allow at least configured minimum R multiple.
  const risk = 1.5 * atr!;
  const rr = risk > 0 ? Math.max(2, minRR) : 0;
  long.risk = rr >= minRR ? 5 : 0;
  short.risk = rr >= minRR ? 5 : 0;

  const totalLong = Object.values(long).reduce((a,b)=>a+b,0);
  const totalShort = Object.values(short).reduce((a,b)=>a+b,0);
  let decision = "WAIT";
  if (totalLong >= 70 && totalLong - totalShort >= 10 && rsi! < 70 && (roomUp === null || roomUp! >= 0.75)) decision = "LONG";
  else if (totalShort >= 70 && totalShort - totalLong >= 10 && rsi! > 30 && (roomDown === null || roomDown! >= 0.75)) decision = "SHORT";
  return {
    ok:true, decision, scores:{long:totalLong,short:totalShort,max:100},
    components:{trend:{long:long.trend,short:short.trend,max:25},
      momentum:{long:long.momentum,short:short.momentum,max:20},
      volume_liquidity:{long:long.volume,short:short.volume,max:15,volume_ratio:volRatio},
      support_resistance:{long:long.structure,short:short.structure,max:15,room_to_resistance_atr:roomUp,room_to_support_atr:roomDown},
      fibonacci_price_action:{long:long.fibonacci,short:short.fibonacci,max:10,nearest_fibonacci_level:nearestFib},
      adx_volatility:{long:long.regime,short:short.regime,max:10,atr_percent:atrPct},
      risk_reward:{long:long.risk,short:short.risk,max:5,planned_tp1_r:rr,minimum_r:minRR}},
    notes
  };
}

function buildLevels(d: any, direction: string, minRR: number) {
  const price = num(d?.price), atr = num(d?.atr14);
  if (price === null || atr === null || price <= 0 || atr <= 0 ||
      (direction !== "LONG" && direction !== "SHORT")) return null;
  const dir = direction === "LONG" ? 1 : -1;
  const riskDistance = 1.5 * atr;
  const tp1R = Math.max(2, minRR);
  const tp2R = tp1R + 1;
  const tp3R = tp1R + 2;
  return {
    entry: price,
    sl: price - dir * riskDistance,
    tp1: price + dir * tp1R * riskDistance,
    tp2: price + dir * tp2R * riskDistance,
    tp3: price + dir * tp3R * riskDistance,
    rr: tp1R,
  };
}

Deno.serve(async (req) => {
  try {
    let body: any = {}; try { body = await req.json(); } catch (_) {}
    const symbol = String(body.symbol ?? "BTCUSDT").toUpperCase();
    const interval = String(body.interval ?? "15m");
    const preview = body.preview === true;

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // Opt-in Mathematics-only preview. This branch executes before the v16
    // indicator/AI-analysis flow and returns before any signal INSERT.
    // The existing v16 default path below is otherwise kept unchanged.
    if (body.math_preview === true) {
      const mathRepository = createSupabaseMathPreviewRepository(supabase);
      const mathHandler = createMathPreviewHandler(mathRepository);
      const mathRequest = new Request(req.url, {
        method: "POST",
        headers: req.headers,
        body: JSON.stringify(body),
      });
      return await mathHandler(mathRequest);
    }

    const wanted = [...new Set([...ALL_TIMEFRAMES, interval])];
    const { data: rows, error: indError } = await supabase.from("indicators")
      .select("*").eq("symbol", symbol).in("timeframe", wanted);
    if (indError) throw indError;
    const byTimeframe = new Map((rows ?? []).map((r: any) => [r.timeframe, r]));

    // Validate each indicator against the latest fully closed candle in its own timeframe.
    const validationNow = new Date().toISOString();
    const candleChecks = await Promise.all(wanted.map(async (timeframe) => {
      const { data, error } = await supabase.from("candles")
        .select("open_time,close_time,close")
        .eq("symbol", symbol)
        .eq("timeframe", timeframe)
        .lte("close_time", validationNow)
        .order("open_time", { ascending: false })
        .limit(1)
        .maybeSingle();
      return [timeframe, { candle: data ?? null, error: error ? String(error.message ?? error) : null }] as const;
    }));
    const candleByTimeframe = new Map(candleChecks);

    const evaluations: any[] = [];
    const validCore: any[] = [];

    for (const timeframe of wanted) {
      const ind: any = byTimeframe.get(timeframe);
      if (!ind) {
        evaluations.push({ timeframe, usable: false, reason: "indicator_row_missing" });
        continue;
      }
      const ageMin = (Date.now() - new Date(ind.calculated_at).getTime()) / 60000;
      if (!isFinite(ageMin) || ageMin < 0 || ageMin > 30) {
        evaluations.push({ timeframe, usable: false, reason: "stale_indicators", age_minutes: Math.round(ageMin) });
        continue;
      }

      const candleCheck: any = candleByTimeframe.get(timeframe);
      if (!candleCheck || candleCheck.error || !candleCheck.candle) {
        evaluations.push({ timeframe, usable: false, reason: "latest_closed_candle_unavailable",
          detail: candleCheck?.error ?? null });
        continue;
      }
      const latestClosed = candleCheck.candle;
      const indicatorCandleMs = new Date(ind.candle_time).getTime();
      const latestClosedMs = new Date(latestClosed.open_time).getTime();
      if (!isFinite(indicatorCandleMs) || indicatorCandleMs !== latestClosedMs) {
        evaluations.push({ timeframe, usable: false, reason: "indicator_not_latest_closed_candle",
          indicator_candle_time: ind.candle_time, latest_closed_candle_time: latestClosed.open_time });
        continue;
      }

      const indicatorPrice = num(ind.data?.price);
      const candleClose = num(latestClosed.close);
      if (indicatorPrice === null || candleClose === null) {
        evaluations.push({ timeframe, usable: false, reason: "price_validation_unavailable" });
        continue;
      }
      const priceDeltaPct = Math.abs(indicatorPrice - candleClose) / Math.max(Math.abs(candleClose), 1e-12) * 100;
      if (priceDeltaPct > 0.0001) {
        evaluations.push({ timeframe, usable: false, reason: "indicator_price_mismatch",
          indicator_price: indicatorPrice, candle_close: candleClose, price_delta_pct: priceDeltaPct });
        continue;
      }

      const evaluation = ruleEngine(ind.data ?? {});
      if (evaluation.decision === "UNAVAILABLE") {
        evaluations.push({ timeframe, usable: false, reason: "required_indicators_unavailable" });
        continue;
      }
      const item = { timeframe, usable: true, decision: evaluation.decision,
        long_score: evaluation.long_score, short_score: evaluation.short_score,
        adx: evaluation.adx, rsi: evaluation.rsi, price: indicatorPrice,
        candle_time: ind.candle_time, latest_closed_candle_time: latestClosed.open_time,
        candle_close: candleClose, price_delta_pct: Number(priceDeltaPct.toFixed(8)),
        indicator_age_minutes: Number(ageMin.toFixed(2)) };
      evaluations.push(item);
      if (CORE_TIMEFRAMES.includes(timeframe)) validCore.push(item);
    }

    const usable = evaluations.filter((x) => x.usable);
    const referenceCandle = (candleByTimeframe.get("5m") as any)?.candle ?? null;
    const priceAlignment = {
      method: "indicator price must match the latest fully closed candle for the same timeframe",
      reference_timeframe: "5m",
      reference_price: referenceCandle ? num(referenceCandle.close) : null,
      validated_timeframes: evaluations.filter((x) => x.usable).map((x) => x.timeframe),
      rejected_timeframes: evaluations.filter((x) => !x.usable).map((x) => ({
        timeframe: x.timeframe, reason: x.reason
      }))
    };
    const longVotes = usable.filter((x) => x.decision === "LONG").length;
    const shortVotes = usable.filter((x) => x.decision === "SHORT").length;
    let mtfDecision = "WAIT";
    let voteRequirement = null;
    if (validCore.length >= 4 && usable.length >= 4) {
      voteRequirement = Math.max(3, Math.ceil(usable.length * 2 / 3));
      if (longVotes >= voteRequirement && shortVotes <= 1) mtfDecision = "LONG";
      else if (shortVotes >= voteRequirement && longVotes <= 1) mtfDecision = "SHORT";
    }

    const primary: any = byTimeframe.get(interval);
    const primaryEvaluation = evaluations.find((x) => x.timeframe === interval && x.usable);
    const primaryData = primaryEvaluation ? (primary?.data ?? null) : null;
    // Never issue entry levels or a directional result from an unvalidated primary snapshot.
    if ((mtfDecision === "LONG" || mtfDecision === "SHORT") && !primaryEvaluation) {
      mtfDecision = "WAIT";
    }
    const { data: rs } = await supabase.from("risk_settings")
      .select("min_risk_reward").eq("id", 1).maybeSingle();
    const configuredMinRR = num(rs?.min_risk_reward);
    const minRR = configuredMinRR !== null && configuredMinRR > 0 ? configuredMinRR : 2;


    // Isolated quality-scoring preview: read-only, no signals/trades/orders and no AI calls.
    if (body.quality_preview === true) {
      if (!primaryEvaluation || !primaryData) {
        return json({ ok:true, quality_preview:true, symbol, interval, status:"WAIT",
          reason:"primary_timeframe_not_validated", primary_timeframe_validated:false,
          signals_created:0, paper_trades_created:0, real_orders_placed:0 });
      }
      const { data: volumeCandles, error: volumeError } = await supabase.from("candles")
        .select("high,low,close,volume")
        .eq("symbol", symbol).eq("timeframe", interval)
        .lte("close_time", validationNow)
        .order("open_time", { ascending:false }).limit(21);
      if (volumeError) throw volumeError;
      const quality = qualityScore(primaryData, volumeCandles ?? [], minRR);
      return json({ ok:true, quality_preview:true, symbol, interval,
        legacy_mtf_decision:mtfDecision, quality_decision:quality.ok ? quality.decision : "WAIT",
        primary_timeframe_validated:true, price_alignment:priceAlignment,
        multitimeframe:{votes:{long:longVotes,short:shortVotes,wait:usable.length-longVotes-shortVotes},
          usable_timeframes:usable.map((x)=>x.timeframe), usable_core_timeframes:validCore.length,
          required_votes:voteRequirement},
        scoring:quality, signals_created:0, paper_trades_created:0, real_orders_placed:0 });
    }

    const { data: ais, error: aiError } = await supabase.from("ai_analyses")
      .select("engine,decision,confidence,reasons,created_at")
      .eq("symbol", symbol).eq("timeframe", interval)
      .eq("indicators_time", primary?.candle_time ?? "")
      .order("created_at", { ascending: false });
    if (aiError) throw aiError;

    const aiByEngine: Record<string, any> = {};
    for (const a of ais ?? []) if (!aiByEngine[a.engine]) aiByEngine[a.engine] = a;
    const aiCount = Object.keys(aiByEngine).length;

    const levels = buildLevels(primaryData, mtfDecision, minRR);
    const notes: string[] = [
      `Multi-timeframe votes: LONG ${longVotes}, SHORT ${shortVotes}, WAIT ${usable.length - longVotes - shortVotes}; required ${voteRequirement ?? "not met"}`,
      `Usable core timeframes: ${validCore.length}/6`,
      ...evaluations.map((x) => x.usable
        ? `${x.timeframe}: ${x.decision}`
        : `${x.timeframe}: unavailable (${x.reason})`),
    ];

    if (preview) {
      return json({
        ok: true, preview: true, symbol, interval,
        preview_decision: mtfDecision, rule_decision: mtfDecision,
        primary_timeframe: interval,
        primary_timeframe_validated: !!primaryEvaluation,
        price_alignment: priceAlignment,
        multitimeframe: { votes: { long: longVotes, short: shortVotes, wait: usable.length - longVotes - shortVotes },
          usable_timeframes: usable.map((x) => x.timeframe), usable_core_timeframes: validCore.length,
          required_votes: voteRequirement, evaluations },
        entry: levels ? rd(levels.entry) : null,
        stop_loss: levels ? rd(levels.sl) : null,
        tp1: levels ? rd(levels.tp1) : null,
        tp2: levels ? rd(levels.tp2) : null,
        tp3: levels ? rd(levels.tp3) : null,
        risk_reward: levels?.rr ?? null,
        signals_created: 0, paper_trades_created: 0, real_orders_placed: 0,
      });
    }

    const votes: Record<string, string> = { rule: mtfDecision };
    for (const [k, v] of Object.entries(aiByEngine)) votes[k] = (v as any).decision;
    const decs = Object.values(votes);
    const unique = new Set(decs);
    let combined = "WAIT", disagreement = false;
    if (aiCount === 0) {
      notes.push("No AI analysis for this indicator snapshot. Conservative result: WAIT.");
    } else if (unique.size === 1 && (mtfDecision === "LONG" || mtfDecision === "SHORT")) {
      combined = mtfDecision;
    } else if (unique.size > 1) {
      disagreement = true;
      notes.push("DISAGREEMENT between multi-timeframe rule and AI; WAIT.");
    }

    const counts: Record<string, number> = {};
    for (const d of decs) counts[d] = (counts[d] ?? 0) + 1;
    const agreement = Math.round((100 * Math.max(...Object.values(counts))) / decs.length);

    let entry = null, sl = null, tp1 = null, tp2 = null, tp3 = null, rr = null, leverage = null;
    if ((combined === "LONG" || combined === "SHORT") && levels) {
      entry = rd(levels.entry); sl = rd(levels.sl); tp1 = rd(levels.tp1);
      tp2 = rd(levels.tp2); tp3 = rd(levels.tp3); rr = levels.rr;
      const stopPct = Math.abs(levels.entry - levels.sl) / levels.entry;
      leverage = Math.min(10, Math.max(1, Math.floor(1 / (3 * stopPct))));
    }

    const aiReasons: string[] = [];
    for (const [k, v] of Object.entries(aiByEngine)) {
      const r = Array.isArray((v as any).reasons) ? (v as any).reasons.slice(0, 2) : [];
      for (const x of r) aiReasons.push(`[${k}] ${x}`);
    }

    const row = {
      symbol, timeframe: interval,
      price: num(primaryData?.price),
      direction: combined,
      confidence: null,
      entry, stop_loss: sl, tp1, tp2, tp3, risk_reward: rr, leverage,
      openai_decision: votes.openai ?? null,
      claude_decision: votes.claude ?? null,
      gemini_decision: votes.gemini ?? null,
      rule_decision: mtfDecision,
      combined_decision: combined,
      disagreement,
      agreement_score: agreement,
      reasons: [...notes, ...aiReasons].join("\n"),
      notes: notes.join(" | "),
      expires_at: new Date(Date.now() + (MINUTES[interval] ?? 60) * 4 * 60000).toISOString(),
    };
    const { error: insertError } = await supabase.from("signals").insert(row);
    if (insertError) throw insertError;

    return json({
      ok: true, symbol, interval, votes, combined, disagreement,
      agreement_score: agreement, rule_decision: mtfDecision,
      primary_timeframe: interval,
      primary_timeframe_validated: !!primaryEvaluation,
      price_alignment: priceAlignment,
      multitimeframe: { votes: { long: longVotes, short: shortVotes, wait: usable.length - longVotes - shortVotes },
        usable_timeframes: usable.map((x) => x.timeframe), usable_core_timeframes: validCore.length,
        required_votes: voteRequirement, evaluations },
      entry, stop_loss: sl, tp1, tp2, tp3, risk_reward: rr, leverage, notes,
      signals_created: 1, paper_trades_created: 0, real_orders_placed: 0,
    });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
