import {
  type Direction,
  type MathCandle,
  type MathInput,
  type LossRecord,
} from "../_shared/math-engine.ts";

export interface IndicatorSnapshot {
  timeframe: string;
  candle_time: string;
  calculated_at: string;
  data: Record<string, unknown>;
}

export interface ClosedCandleSnapshot {
  open_time: string;
  close_time: string;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume: number | string;
}

export interface LossTradeSnapshot {
  direction: string;
  pnl: number | string;
  exit_reason?: string | null;
  closed_at: string;
  risk_tags?: string[] | null;
}

export interface MathAdapterInput {
  symbol: string;
  timeframe: string;
  indicators: IndicatorSnapshot[];
  candlesByTimeframe: Record<string, ClosedCandleSnapshot[]>;
  losingTrades: LossTradeSnapshot[];
  minimumRiskReward: number;
  nowMs?: number;
  maxIndicatorAgeMs?: number;
}

export type MathAdapterResult =
  | {
      ok: true;
      input: MathInput;
      diagnostics: {
        validatedTimeframes: string[];
        missingHigherTimeframes: string[];
        lossSamples: number;
        lossReasonTagsAvailable: boolean;
        candleOrder: "newest_to_oldest";
        volumeRatio: number | null;
      };
    }
  | {
      ok: false;
      decision: "WAIT";
      reason: string;
      missing: string[];
      diagnostics: {
        validatedTimeframes: string[];
        missingHigherTimeframes: string[];
      };
    };

const TF_MINUTES: Record<string, number> = {
  "5m": 5, "15m": 15, "30m": 30, "1h": 60,
  "4h": 240, "8h": 480, "1d": 1440, "1w": 10080,
};
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const PRICE_MATCH_TOLERANCE_PCT = 0.0001;

function n(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
function isoMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}
function validCandle(c: ClosedCandleSnapshot, nowMs: number): boolean {
  const openMs = isoMs(c.open_time), closeMs = isoMs(c.close_time);
  const values = [n(c.open), n(c.high), n(c.low), n(c.close), n(c.volume)];
  return Number.isFinite(openMs) && Number.isFinite(closeMs) &&
    closeMs <= nowMs && closeMs >= openMs &&
    values.every((v) => v !== null) &&
    n(c.high)! >= n(c.low)! && n(c.volume)! >= 0;
}
function normalizeCandles(rows: ClosedCandleSnapshot[], nowMs: number): ClosedCandleSnapshot[] {
  return [...rows]
    .filter((c) => validCandle(c, nowMs))
    .sort((a, b) => isoMs(b.open_time) - isoMs(a.open_time));
}
function validatedSnapshot(
  timeframe: string,
  indicators: Map<string, IndicatorSnapshot>,
  candlesByTimeframe: Record<string, ClosedCandleSnapshot[]>,
  nowMs: number,
  maxAgeMs: number,
): { indicator: IndicatorSnapshot; candles: ClosedCandleSnapshot[] } | null {
  const ind = indicators.get(timeframe);
  if (!ind) return null;
  const calculatedMs = isoMs(ind.calculated_at);
  const age = nowMs - calculatedMs;
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return null;
  const candles = normalizeCandles(candlesByTimeframe[timeframe] ?? [], nowMs);
  if (!candles.length) return null;
  if (isoMs(ind.candle_time) !== isoMs(candles[0].open_time)) return null;
  const data = record(ind.data);
  const indicatorPrice = n(data.price), candleClose = n(candles[0].close);
  if (indicatorPrice === null || candleClose === null || candleClose <= 0) return null;
  const deltaPct = Math.abs(indicatorPrice - candleClose) / Math.abs(candleClose) * 100;
  if (deltaPct > PRICE_MATCH_TOLERANCE_PCT) return null;
  return { indicator: ind, candles };
}

function directionFromIndicators(dataValue: unknown): Direction {
  const data = record(dataValue), ema = record(data.ema), macd = record(data.macd), adx = record(data.adx14);
  const price = n(data.price), e20 = n(ema.e20), e50 = n(ema.e50), e200 = n(ema.e200);
  const rsi = n(data.rsi14), hist = n(macd.hist), strength = n(adx.adx);
  const plus = n(adx.plus_di), minus = n(adx.minus_di);
  if ([price, e20, e50, e200, rsi, hist, strength, plus, minus].some((v) => v === null) ||
      strength! < 20) return "WAIT";
  let long = 0, short = 0;
  if (price! > e50! && e20! > e50!) long++;
  if (price! < e50! && e20! < e50!) short++;
  if (price! > e200!) long++; else short++;
  if (hist! > 0) long++; else if (hist! < 0) short++;
  if (plus! > minus!) long++; else if (minus! > plus!) short++;
  if (rsi! >= 50 && rsi! <= 70) long++;
  if (rsi! <= 50 && rsi! >= 30) short++;
  if (long >= 4 && rsi! < 70) return "LONG";
  if (short >= 4 && rsi! > 30) return "SHORT";
  return "WAIT";
}

function levelsFromFibonacci(data: Record<string, unknown>): number[] {
  const fib = record(record(data.fibonacci_100).levels);
  return Object.values(fib).map(n).filter((v): v is number => v !== null);
}

export function buildMathInputFromSnapshots(source: MathAdapterInput): MathAdapterResult {
  const nowMs = source.nowMs ?? Date.now();
  const maxAgeMs = source.maxIndicatorAgeMs ?? DEFAULT_MAX_AGE_MS;
  const primaryMinutes = TF_MINUTES[source.timeframe];
  const missing: string[] = [];
  if (!source.symbol || !primaryMinutes) missing.push("supported_symbol_and_timeframe");
  const indicatorMap = new Map<string, IndicatorSnapshot>();
  for (const row of source.indicators ?? []) {
    if (row && TF_MINUTES[row.timeframe]) indicatorMap.set(row.timeframe, row);
  }
  const validated = new Map<string, { indicator: IndicatorSnapshot; candles: ClosedCandleSnapshot[] }>();
  const candidateTimeframes = Object.keys(TF_MINUTES)
    .filter((tf) => TF_MINUTES[tf] >= primaryMinutes!)
    .sort((a, b) => TF_MINUTES[a] - TF_MINUTES[b]);
  for (const tf of candidateTimeframes) {
    const snapshot = validatedSnapshot(tf, indicatorMap, source.candlesByTimeframe ?? {}, nowMs, maxAgeMs);
    if (snapshot) validated.set(tf, snapshot);
  }
  const validatedTimeframes = [...validated.keys()];
  const missingHigherTimeframes = candidateTimeframes
    .filter((tf) => tf !== source.timeframe && !validated.has(tf));
  const primary = validated.get(source.timeframe);
  if (!primary) missing.push("fresh_primary_indicator_aligned_to_latest_closed_candle");
  if (missing.length) {
    return {
      ok: false, decision: "WAIT", reason: "Primary timeframe data is missing, stale, or misaligned.",
      missing, diagnostics: { validatedTimeframes, missingHigherTimeframes },
    };
  }

  const data = record(primary!.indicator.data);
  const ema = record(data.ema), macd = record(data.macd), adx = record(data.adx14);
  const price = n(data.price), atr14 = n(data.atr14), ema20 = n(ema.e20), ema50 = n(ema.e50);
  const ema200 = n(ema.e200), rsi14 = n(data.rsi14), macdHist = n(macd.hist);
  const adx14 = n(adx.adx), plusDI = n(adx.plus_di), minusDI = n(adx.minus_di);
  const support = n(data.support_50), resistance = n(data.resistance_50);
  const required = { price, atr14, ema20, ema50, ema200, rsi14, macdHist, adx14, plusDI, minusDI };
  const absent = Object.entries(required).filter(([, value]) => value === null).map(([key]) => key);
  if (absent.length) {
    return {
      ok: false, decision: "WAIT", reason: "Required primary indicator values are unavailable.",
      missing: absent, diagnostics: { validatedTimeframes, missingHigherTimeframes },
    };
  }

  const primaryCandles = primary!.candles;
  const mathCandles: MathCandle[] = primaryCandles.slice(0, 120).map((c) => ({
    open: n(c.open)!, high: n(c.high)!, low: n(c.low)!, close: n(c.close)!, volume: n(c.volume)!,
  }));
  const volumeWindow = primaryCandles.slice(0, 21).map((c) => n(c.volume));
  const previousVolumes = volumeWindow.slice(1).filter((v): v is number => v !== null);
  const currentVolume = volumeWindow[0];
  const volumeRatio = volumeWindow.length >= 21 && currentVolume !== null &&
      previousVolumes.length === 20 && previousVolumes.reduce((sum, v) => sum + v, 0) > 0
    ? currentVolume! / (previousVolumes.reduce((sum, v) => sum + v, 0) / 20)
    : null;

  const higherTimeframeDirections = candidateTimeframes
    .filter((tf) => TF_MINUTES[tf] > primaryMinutes!)
    .filter((tf) => validated.has(tf))
    .map((tf) => directionFromIndicators(validated.get(tf)!.indicator.data));

  // Only actual losing rows are counted. exit_reason is not converted into a causal tag.
  const last100Losses: LossRecord[] = (source.losingTrades ?? [])
    .filter((trade) => {
      const pnl = n(trade.pnl);
      return pnl !== null && pnl < 0 && (trade.direction === "LONG" || trade.direction === "SHORT");
    })
    .sort((a, b) => isoMs(b.closed_at) - isoMs(a.closed_at))
    .slice(0, 100)
    .map((trade) => ({ direction: trade.direction as "LONG" | "SHORT", reason_tags: Array.isArray(trade.risk_tags) ? trade.risk_tags.filter((tag): tag is string => typeof tag === "string") : [] }));

  const input: MathInput = {
    symbol: source.symbol,
    timeframe: source.timeframe,
    price: price!, atr14: atr14!, ema20: ema20!, ema50: ema50!, ema200: ema200!,
    rsi14: rsi14!, macdHist: macdHist!, adx14: adx14!, plusDI: plusDI!, minusDI: minusDI!,
    volumeRatio,
    support, resistance,
    fibonacciLevels: levelsFromFibonacci(data),
    recentCandles: mathCandles,
    candleOrder: "newest_to_oldest",
    higherTimeframeDirections,
    last100Losses,
    minimumRiskReward: source.minimumRiskReward,
  };
  return {
    ok: true,
    input,
    diagnostics: {
      validatedTimeframes,
      missingHigherTimeframes,
      lossSamples: last100Losses.length,
      lossReasonTagsAvailable: last100Losses.some((loss) => (loss.reason_tags?.length ?? 0) > 0),
      candleOrder: "newest_to_oldest",
      volumeRatio,
    },
  };
}
