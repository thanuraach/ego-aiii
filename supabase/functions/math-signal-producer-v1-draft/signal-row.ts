import type { MathResult } from "../_shared/math-engine.ts";

export interface MathSignalRowInput {
  symbol: string;
  timeframe: string;
  price: number | null;
  sourceCandleTime: string;
  expiresAt: string;
  mathematics: MathResult;
}

export function buildMathSignalRow(input: MathSignalRowInput) {
  const result = input.mathematics;
  const direction = result.decision;
  const levels = result.levels;
  if (direction !== "LONG" && direction !== "SHORT") {
    throw new Error("WAIT is not a persistable Mathematics signal");
  }
  if (!levels) {
    throw new Error("Directional Mathematics decision is missing protective levels");
  }
  const entry = levels?.entry ?? null;
  const stop = levels?.stopLoss ?? null;
  // The paper-trade worker requires TP2 to validate the configured minimum R:R.
  // TP1 is a 1R partial target; TP2 is the engine's validated full reward target.
  const directionSign = direction === "LONG" ? 1 : -1;
  const riskDistance = Number(levels.riskDistance);
  const tp1 = levels.entry + directionSign * riskDistance;
  const tp2 = levels.takeProfit;
  const validLevels = Number.isFinite(riskDistance) && riskDistance > 0 &&
    Number.isFinite(tp1) && Number.isFinite(tp2) &&
    (direction === "LONG"
      ? levels.stopLoss < levels.entry && levels.entry < tp1 && tp1 <= tp2
      : levels.stopLoss > levels.entry && levels.entry > tp1 && tp1 >= tp2);
  if (!validLevels) throw new Error("Mathematics signal has invalid TP1/TP2 levels");
  const stopPct = levels.riskDistance / Math.max(levels.entry, 1e-12);
  const leverage = stopPct && stopPct > 0
    ? Math.min(10, Math.max(1, Math.floor(1 / (3 * stopPct))))
    : 1;
  const confidence = Math.max(result.scores.long, result.scores.short);

  return {
    symbol: input.symbol,
    timeframe: input.timeframe,
    price: input.price,
    direction,
    confidence,
    entry,
    stop_loss: stop,
    tp1,
    tp2,
    tp3: null,
    risk_reward: levels?.riskReward ?? null,
    leverage,
    risk_tags: result.riskTags,
    source_candle_time: input.sourceCandleTime,
    expires_at: input.expiresAt,
    disagreement: false,
    reasons: {
      engine: result.engine,
      version: result.version,
      scores: result.scores,
      components: result.components,
      data_quality: result.dataQuality,
      risk_tags: result.riskTags,
      reasons: result.reasons,
    },
  };
}
