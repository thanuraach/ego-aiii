import { assertEquals, assert } from "jsr:@std/assert";
import type { MathResult } from "../_shared/math-engine.ts";
import { buildMathSignalRow } from "../math-signal-producer-v1-draft/signal-row.ts";

function result(decision: "LONG" | "SHORT" | "WAIT", levels: MathResult["levels"]): MathResult {
  return {
    engine: "EGO_MATHEMATICS", version: 1, decision,
    scores: { long: decision === "LONG" ? 82 : 20, short: decision === "SHORT" ? 82 : 20, max: 100 },
    components: {}, levels,
    dataQuality: { ready: true, missing: [], lossSamples: 0, lossLearningApplied: false },
    riskTags: ["overbought"], reasons: ["test fixture"],
  };
}

Deno.test("MSP-01 LONG signal maps entry, stop, and TP levels in the correct direction", () => {
  const row = buildMathSignalRow({
    symbol: "BTCUSDT", timeframe: "15m", price: 100,
    sourceCandleTime: "2026-12-01T03:00:00Z", expiresAt: "2026-12-01T03:30:00Z",
    mathematics: result("LONG", { entry: 100, stopLoss: 98, takeProfit: 105, riskReward: 2.5, riskDistance: 2, rewardDistance: 5 }),
  });
  assertEquals(row.direction, "LONG");
  assert(row.stop_loss !== null && row.entry !== null && row.tp1 !== null);
  assertEquals(row.tp1, 105);
  assertEquals(row.tp2, null);
  assertEquals(row.tp3, null);
  assert(row.stop_loss < row.entry);
  assert(row.tp1 > row.entry && row.tp2 >= row.tp1);
  assertEquals(row.risk_tags, ["overbought"]);
});

Deno.test("MSP-02 SHORT signal maps protective levels in the correct direction", () => {
  const row = buildMathSignalRow({
    symbol: "ETHUSDT", timeframe: "1h", price: 100,
    sourceCandleTime: "2026-12-01T02:00:00Z", expiresAt: "2026-12-01T04:00:00Z",
    mathematics: result("SHORT", { entry: 100, stopLoss: 102, takeProfit: 95, riskReward: 2.5, riskDistance: 2, rewardDistance: 5 }),
  });
  assertEquals(row.direction, "SHORT");
  assert(row.stop_loss !== null && row.entry !== null && row.tp1 !== null);
  assertEquals(row.tp1, 95);
  assertEquals(row.tp2, null);
  assertEquals(row.tp3, null);
  assert(row.stop_loss > row.entry);
  assert(row.tp1 < row.entry && row.tp2 <= row.tp1);
});

Deno.test("MSP-03 WAIT signal never invents entry or take-profit levels", () => {
  const row = buildMathSignalRow({
    symbol: "SOLUSDT", timeframe: "4h", price: 100,
    sourceCandleTime: "2026-12-01T00:00:00Z", expiresAt: "2026-12-01T08:00:00Z",
    mathematics: result("WAIT", null),
  });
  assertEquals(row.direction, "WAIT");
  assertEquals(row.entry, null);
  assertEquals(row.stop_loss, null);
  assertEquals(row.tp1, null);
  assertEquals(row.tp2, null);
});
