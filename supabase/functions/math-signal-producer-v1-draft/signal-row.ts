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
  if ((direction === "LONG" || direction === "SHORT") && !levels) {
    throw new Error("Directional Mathematics decision is missing protective levels");
  }
  const entry = levels?.entry ?? null;
  const stop = levels?.stopLoss ?? null;
  const takeProfit = levels?.takeProfit ?? null;
  const sign = direction === "LONG" ? 1 : direction === "SHORT" ? -1 : 0;
  const tp1R = levels ? Math.min(2, levels.riskReward) : null;
  const tp1 = levels && tp1R !== null
    ? Number((levels.entry + sign * levels.riskDistance * tp1R).toFixed(8))
    : null;
  const stopPct = levels ? levels.riskDistance / Math.max(levels.entry, 1e-12) : null;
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
    tp2: takeProfit,
    tp3: takeProfit,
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
