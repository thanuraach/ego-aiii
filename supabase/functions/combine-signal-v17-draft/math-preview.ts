import {
  evaluateMathematics,
  type MathInput,
  type MathResult,
} from "../_shared/math-engine.ts";

/**
 * Pure response builder for the future math_preview branch.
 * It deliberately has no Supabase client, AI client, exchange client, or write API.
 * Keep this module isolated until the v16 handler integration is separately reviewed.
 */
export interface MathPreviewResponse {
  ok: true;
  math_preview: true;
  symbol: string;
  interval: string;
  mathematics: MathResult;
  signals_created: 0;
  paper_trades_created: 0;
  real_orders_placed: 0;
}

export function createMathPreviewResponse(
  input: MathInput,
  evaluate: (value: MathInput) => MathResult = evaluateMathematics,
): MathPreviewResponse {
  const mathematics = evaluate(input);
  return {
    ok: true,
    math_preview: true,
    symbol: input.symbol,
    interval: input.timeframe,
    mathematics,
    signals_created: 0,
    paper_trades_created: 0,
    real_orders_placed: 0,
  };
}
