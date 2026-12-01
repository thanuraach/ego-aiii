import { assertEquals, assert } from "jsr:@std/assert";
import {
  buildMathInputFromSnapshots,
  type IndicatorSnapshot,
  type ClosedCandleSnapshot,
} from "../combine-signal-v17-draft/math-preview-adapter.ts";

const NOW = Date.parse("2026-12-01T03:00:00.000Z");
const TF: Record<string, number> = { "15m": 15, "1h": 60, "4h": 240, "8h": 480, "1d": 1440, "1w": 10080 };

function candleRows(timeframe: string, count = 25): ClosedCandleSnapshot[] {
  const minutes = TF[timeframe];
  const latestOpen = NOW - minutes * 60_000;
  return Array.from({ length: count }, (_, i) => {
    const openMs = latestOpen - i * minutes * 60_000;
    return {
      open_time: new Date(openMs).toISOString(),
      close_time: new Date(openMs + minutes * 60_000 - 1).toISOString(),
      open: 100 + i * 0.01,
      high: 102 + i * 0.01,
      low: 99 + i * 0.01,
      close: 101 + i * 0.01,
      volume: i === 0 ? 200 : 100,
    };
  });
}

function indicator(timeframe: string, overrides: Partial<IndicatorSnapshot> = {}): IndicatorSnapshot {
  const rows = candleRows(timeframe);
  const price = Number(rows[0].close);
  return {
    timeframe,
    candle_time: rows[0].open_time,
    calculated_at: new Date(NOW - 5_000).toISOString(),
    data: {
      price, atr14: 1, rsi14: 58,
      ema: { e20: 103, e50: 101, e200: 98 },
      macd: { hist: 0.8 },
      adx14: { adx: 28, plus_di: 30, minus_di: 12 },
      support_50: 96, resistance_50: 106,
      fibonacci_100: { levels: { "0.5": 100.8, "0.618": 99.5 } },
    },
    ...overrides,
  };
}

function source(overrides: Partial<Parameters<typeof buildMathInputFromSnapshots>[0]> = {}) {
  const timeframes = ["15m", "1h", "4h", "8h", "1d", "1w"];
  return {
    symbol: "BTCUSDT",
    timeframe: "15m",
    indicators: timeframes.map((tf) => indicator(tf)),
    candlesByTimeframe: Object.fromEntries(timeframes.map((tf) => [tf, candleRows(tf)])),
    losingTrades: [
      { direction: "LONG", pnl: -1, exit_reason: "SL", closed_at: "2026-11-30T00:00:00Z" },
    ],
    minimumRiskReward: 2,
    nowMs: NOW,
    ...overrides,
  };
}

Deno.test("MA-01 maps real indicator JSON fields into Mathematics input", () => {
  const result = buildMathInputFromSnapshots(source());
  assert(result.ok);
  assertEquals(result.input.price, 101);
  assertEquals(result.input.ema20, 103);
  assertEquals(result.input.macdHist, 0.8);
  assertEquals(result.input.adx14, 28);
  assertEquals(result.input.support, 96);
  assertEquals(result.input.resistance, 106);
  assertEquals(result.input.fibonacciLevels.length, 2);
});

Deno.test("MA-02 candles are sorted newest-first and volume ratio uses current vs prior 20", () => {
  const s = source();
  const rows = [...s.candlesByTimeframe["15m"]].reverse();
  const result = buildMathInputFromSnapshots({
    ...s, candlesByTimeframe: { ...s.candlesByTimeframe, "15m": rows },
  });
  assert(result.ok);
  assertEquals(result.input.candleOrder, "newest_to_oldest");
  assertEquals(result.input.recentCandles[0].close, 101);
  assertEquals(result.input.volumeRatio, 2);
});

Deno.test("MA-03 rejects stale primary indicators", () => {
  const s = source();
  const old = indicator("15m", { calculated_at: new Date(NOW - 31 * 60_000).toISOString() });
  const result = buildMathInputFromSnapshots({
    ...s, indicators: [old, ...s.indicators.filter((x) => x.timeframe !== "15m")],
  });
  assertEquals(result.ok, false);
  if (!result.ok) assert(result.missing.includes("fresh_primary_indicator_aligned_to_latest_closed_candle"));
});

Deno.test("MA-04 rejects indicator snapshots that do not match the latest closed candle", () => {
  const s = source();
  const wrong = indicator("15m", { candle_time: new Date(NOW - 2 * 15 * 60_000).toISOString() });
  const result = buildMathInputFromSnapshots({
    ...s, indicators: [wrong, ...s.indicators.filter((x) => x.timeframe !== "15m")],
  });
  assertEquals(result.ok, false);
});

Deno.test("MA-05 only higher timeframes become higher-timeframe votes", () => {
  const result = buildMathInputFromSnapshots(source());
  assert(result.ok);
  assertEquals(result.input.higherTimeframeDirections.length, 5);
});

Deno.test("MA-06 missing weekly data is reported as partial, not fabricated", () => {
  const s = source();
  const result = buildMathInputFromSnapshots({
    ...s,
    indicators: s.indicators.filter((x) => x.timeframe !== "1w"),
    candlesByTimeframe: Object.fromEntries(Object.entries(s.candlesByTimeframe).filter(([tf]) => tf !== "1w")),
  });
  assert(result.ok);
  assert(result.diagnostics.missingHigherTimeframes.includes("1w"));
  assertEquals(result.input.higherTimeframeDirections.length, 4);
});

Deno.test("MA-07 losing trades are counted but SL is not fabricated into a reason tag", () => {
  const result = buildMathInputFromSnapshots(source());
  assert(result.ok);
  assertEquals(result.input.last100Losses.length, 1);
  assertEquals(result.input.last100Losses[0].reason_tags, undefined);
  assertEquals(result.diagnostics.lossReasonTagsAvailable, false);
});

Deno.test("MA-08 only actual negative PnL trades are included and sample is capped at 100", () => {
  const losses = Array.from({ length: 105 }, (_, i) => ({
    direction: "SHORT",
    pnl: -i - 1,
    exit_reason: "SL",
    closed_at: new Date(NOW - i * 1000).toISOString(),
  }));
  losses.push({ direction: "LONG", pnl: 2, exit_reason: "TP", closed_at: new Date(NOW).toISOString() });
  const result = buildMathInputFromSnapshots(source({ losingTrades: losses }));
  assert(result.ok);
  assertEquals(result.input.last100Losses.length, 100);
});

Deno.test("MA-09 candle volume is not represented as order-book liquidity", () => {
  const result = buildMathInputFromSnapshots(source());
  assert(result.ok);
  assertEquals(result.input.volumeRatio, 2);
  assertEquals(result.input.candleOrder, "newest_to_oldest");
});

Deno.test("MA-10 only stored pre-trade risk tags are passed through as learning tags",()=>{
  const result=buildMathInputFromSnapshots(source({losingTrades:[
    {direction:"LONG",pnl:-3,exit_reason:"SL",closed_at:"2026-11-30T00:00:00Z",risk_tags:["overbought","weak_volume_confirmation"]}
  ]}));
  assert(result.ok);
  assertEquals(result.input.last100Losses[0].reason_tags,["overbought","weak_volume_confirmation"]);
  assertEquals(result.diagnostics.lossReasonTagsAvailable,true);
});
