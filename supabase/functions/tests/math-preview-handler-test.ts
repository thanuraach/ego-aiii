import { assertEquals, assert } from "jsr:@std/assert";
import {
  createMathPreviewHandler,
  type MathPreviewReadRepository,
} from "../combine-signal-v17-draft/math-preview-handler.ts";
import {
  type IndicatorSnapshot,
  type ClosedCandleSnapshot,
  type LossTradeSnapshot,
} from "../combine-signal-v17-draft/math-preview-adapter.ts";

const NOW = Date.parse("2026-12-01T03:00:00.000Z");
const TF: Record<string, number> = { "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "8h": 480, "1d": 1440, "1w": 10080 };

function rows(tf: string): ClosedCandleSnapshot[] {
  const minutes = TF[tf], latestOpen = NOW - minutes * 60_000;
  return Array.from({ length: 25 }, (_, i) => {
    const openMs = latestOpen - i * minutes * 60_000;
    return {
      open_time: new Date(openMs).toISOString(),
      close_time: new Date(openMs + minutes * 60_000 - 1).toISOString(),
      open: 100 + i * 0.01, high: 102 + i * 0.01,
      low: 99 + i * 0.01, close: 101 + i * 0.01,
      volume: i === 0 ? 200 : 100,
    };
  });
}
function ind(tf: string): IndicatorSnapshot {
  const candles = rows(tf);
  return {
    timeframe: tf,
    candle_time: candles[0].open_time,
    calculated_at: new Date(NOW - 5_000).toISOString(),
    data: {
      price: 101, atr14: 1, rsi14: 58,
      ema: { e20: 103, e50: 101, e200: 98 },
      macd: { hist: 0.8 },
      adx14: { adx: 28, plus_di: 30, minus_di: 12 },
      support_50: 96, resistance_50: 106,
      fibonacci_100: { levels: { "0.5": 100.8, "0.618": 99.5 } },
    },
  };
}
function fixtures() {
  const timeframes = Object.keys(TF);
  return {
    indicators: timeframes.map(ind),
    candlesByTimeframe: Object.fromEntries(timeframes.map((tf) => [tf, rows(tf)])),
    losingTrades: [{
      direction: "LONG", pnl: -1, exit_reason: "SL",
      closed_at: "2026-11-30T00:00:00Z",
    }] as LossTradeSnapshot[],
  };
}
function fakeRepository(overrides: Partial<MathPreviewReadRepository> = {}) {
  const data = fixtures();
  const calls = { indicators: 0, candles: 0, losses: 0, risk: 0 };
  const repository: MathPreviewReadRepository = {
    async loadIndicators() { calls.indicators++; return data.indicators; },
    async loadClosedCandles() { calls.candles++; return data.candlesByTimeframe; },
    async loadLosingTrades() { calls.losses++; return data.losingTrades; },
    async loadMinimumRiskReward() { calls.risk++; return 2; },
    ...overrides,
  };
  return { repository, calls, data };
}
function request(body: unknown, method = "POST") {
  return new Request("https://draft.invalid/combine-signal", {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

Deno.test("MH-01 handler requires explicit math_preview opt-in", async () => {
  const fake = fakeRepository();
  const response = await createMathPreviewHandler(fake.repository, { now: () => NOW })(request({ symbol: "BTCUSDT" }));
  assertEquals(response.status, 400);
  assertEquals(fake.calls.indicators, 0);
});

Deno.test("MH-02 non-POST methods are rejected without repository access", async () => {
  const fake = fakeRepository();
  const response = await createMathPreviewHandler(fake.repository)(request({}, "GET"));
  assertEquals(response.status, 405);
  assertEquals(fake.calls.indicators, 0);
});

Deno.test("MH-03 invalid symbol or timeframe is rejected", async () => {
  const fake = fakeRepository();
  const response = await createMathPreviewHandler(fake.repository)(request({
    math_preview: true, symbol: "BTC/USDT", interval: "2m",
  }));
  assertEquals(response.status, 400);
  assertEquals(fake.calls.indicators, 0);
});

Deno.test("MH-04 successful preview reports zero writes and no real orders", async () => {
  const fake = fakeRepository();
  const response = await createMathPreviewHandler(fake.repository, { now: () => NOW })(
    request({ math_preview: true, symbol: "btcusdt", interval: "15m" }),
  );
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.math_preview, true);
  assertEquals(body.symbol, "BTCUSDT");
  assertEquals(body.signals_created, 0);
  assertEquals(body.paper_trades_created, 0);
  assertEquals(body.real_orders_placed, 0);
  assert(body.mathematics);
});

Deno.test("MH-05 repository access is limited to four read-only snapshot methods", async () => {
  const fake = fakeRepository();
  const response = await createMathPreviewHandler(fake.repository, { now: () => NOW })(
    request({ math_preview: true }),
  );
  assertEquals(response.status, 200);
  assertEquals(fake.calls, { indicators: 1, candles: 1, losses: 1, risk: 1 });
});

Deno.test("MH-06 missing primary indicator fails closed to WAIT with zero side effects", async () => {
  const fake = fakeRepository({
    async loadIndicators() { return fixtures().indicators.filter((x) => x.timeframe !== "15m"); },
  });
  const response = await createMathPreviewHandler(fake.repository, { now: () => NOW })(
    request({ math_preview: true, interval: "15m" }),
  );
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.status, "WAIT");
  assertEquals(body.signals_created, 0);
  assertEquals(body.paper_trades_created, 0);
  assertEquals(body.real_orders_placed, 0);
});

Deno.test("MH-07 read failure returns controlled error and zero write counters", async () => {
  const fake = fakeRepository({
    async loadClosedCandles() { throw new Error("read failed"); },
  });
  const response = await createMathPreviewHandler(fake.repository, { now: () => NOW })(
    request({ math_preview: true }),
  );
  const body = await response.json();
  assertEquals(response.status, 500);
  assertEquals(body.error, "math_preview_read_failed");
  assertEquals(body.signals_created, 0);
  assertEquals(body.paper_trades_created, 0);
  assertEquals(body.real_orders_placed, 0);
});

Deno.test("MH-08 no repository write, AI, exchange or order methods are required", () => {
  const keys = Object.keys(fakeRepository().repository);
  assertEquals(keys.sort(), [
    "loadClosedCandles", "loadIndicators", "loadLosingTrades", "loadMinimumRiskReward",
  ].sort());
});
