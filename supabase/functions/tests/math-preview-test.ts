import { assertEquals, assert } from "jsr:@std/assert";
import { createMathPreviewResponse } from "../combine-signal-v17-draft/math-preview.ts";
import { evaluateMathematics, type MathInput, type MathResult } from "../_shared/math-engine.ts";

function fixture(overrides: Partial<MathInput> = {}): MathInput {
  return {
    symbol: "BTCUSDT",
    timeframe: "15m",
    price: 100,
    atr14: 1,
    ema20: 103,
    ema50: 101,
    ema200: 98,
    rsi14: 58,
    macdHist: 0.8,
    adx14: 28,
    plusDI: 30,
    minusDI: 12,
    volumeRatio: 1.8,
    support: 96,
    resistance: 106,
    fibonacciLevels: [99.8, 97.5, 102.5],
    recentCandles: Array.from({ length: 25 }, (_, i) => ({
      open: 99.9 + i * 0.01,
      high: 101 + i * 0.01,
      low: 99 + i * 0.01,
      close: 100 + i * 0.01,
      volume: 100 + i,
    })),
    candleOrder: "oldest_to_newest",
    higherTimeframeDirections: ["LONG", "LONG", "LONG", "WAIT"],
    last100Losses: [],
    ...overrides,
  };
}

Deno.test("MP-01 response contains mathematics result and zero side-effect counters", () => {
  const response = createMathPreviewResponse(fixture());
  assertEquals(response.ok, true);
  assertEquals(response.math_preview, true);
  assertEquals(response.symbol, "BTCUSDT");
  assertEquals(response.interval, "15m");
  assertEquals(response.signals_created, 0);
  assertEquals(response.paper_trades_created, 0);
  assertEquals(response.real_orders_placed, 0);
  assertEquals(response.mathematics.engine, "EGO_MATHEMATICS");
});

Deno.test("MP-02 invalid indicator evidence remains WAIT", () => {
  const response = createMathPreviewResponse(fixture({ atr14: NaN }));
  assertEquals(response.mathematics.decision, "WAIT");
  assertEquals(response.mathematics.levels, null);
  assertEquals(response.signals_created, 0);
});

Deno.test("MP-03 insufficient candles returns WAIT with evidence detail", () => {
  const response = createMathPreviewResponse(fixture({ recentCandles: [] }));
  assertEquals(response.mathematics.decision, "WAIT");
  assert(response.mathematics.dataQuality.missing.includes("recentCandles>=20"));
});

Deno.test("MP-04 unknown candle ordering returns WAIT", () => {
  const response = createMathPreviewResponse(fixture({
    candleOrder: "unknown" as MathInput["candleOrder"],
  }));
  assertEquals(response.mathematics.decision, "WAIT");
  assert(response.mathematics.dataQuality.missing.includes("candleOrder"));
});

Deno.test("MP-05 reports actual loss sample count", () => {
  const losses = Array.from({ length: 30 }, () => ({
    direction: "LONG" as const,
    reason_tags: ["overbought"],
  }));
  const response = createMathPreviewResponse(fixture({ last100Losses: losses, rsi14: 75 }));
  assertEquals(response.mathematics.dataQuality.lossSamples, 30);
  assert(response.mathematics.reasons.some((reason) => reason.includes("30 losses")));
});

Deno.test("MP-06 injected evaluator is called exactly once", () => {
  let calls = 0;
  const expected = evaluateMathematics(fixture());
  const evaluate = (_input: MathInput): MathResult => {
    calls += 1;
    return expected;
  };
  const response = createMathPreviewResponse(fixture(), evaluate);
  assertEquals(calls, 1);
  assertEquals(response.mathematics, expected);
});

Deno.test("MP-07 WAIT is preserved; preview builder does not upgrade a decision", () => {
  const expected = evaluateMathematics(fixture({ volumeRatio: null }));
  const response = createMathPreviewResponse(fixture({ volumeRatio: null }));
  assertEquals(response.mathematics.decision, "WAIT");
  assertEquals(response.mathematics.decision, expected.decision);
});

Deno.test("MP-08 response shape contains no write-capable service handles", () => {
  const response = createMathPreviewResponse(fixture());
  assertEquals(Object.keys(response).sort(), [
    "interval",
    "math_preview",
    "mathematics",
    "ok",
    "paper_trades_created",
    "real_orders_placed",
    "signals_created",
    "symbol",
  ]);
  assert(!("supabase" in response));
  assert(!("exchange" in response));
  assert(!("aiClient" in response));
});
