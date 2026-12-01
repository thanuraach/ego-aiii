import type {
  MathPreviewReadRepository,
} from "./math-preview-handler.ts";
import type {
  IndicatorSnapshot,
  ClosedCandleSnapshot,
  LossTradeSnapshot,
} from "./math-preview-adapter.ts";

/**
 * Supabase-backed SELECT-only repository for the draft Mathematics preview.
 * No insert/update/upsert/delete methods are called or exposed.
 */
export function createSupabaseMathPreviewRepository(
  supabase: any,
): MathPreviewReadRepository {
  return {
    async loadIndicators(symbol, timeframes) {
      const { data, error } = await supabase
        .from("indicators")
        .select("timeframe,candle_time,calculated_at,data")
        .eq("symbol", symbol)
        .in("timeframe", [...timeframes]);
      if (error) throw error;
      return (data ?? []) as IndicatorSnapshot[];
    },

    async loadClosedCandles(symbol, timeframes, limitPerTimeframe) {
      const nowIso = new Date().toISOString();
      const pairs = await Promise.all(timeframes.map(async (timeframe) => {
        const { data, error } = await supabase
          .from("candles")
          .select("open_time,close_time,open,high,low,close,volume")
          .eq("symbol", symbol)
          .eq("timeframe", timeframe)
          .lte("close_time", nowIso)
          .order("open_time", { ascending: false })
          .limit(limitPerTimeframe);
        if (error) throw error;
        return [timeframe, (data ?? []) as ClosedCandleSnapshot[]] as const;
      }));
      return Object.fromEntries(pairs);
    },

    async loadLosingTrades(_symbol, limit) {
      // Only the Mathematics paper account contributes its own prior losses; stored pre-trade risk tags are not claimed as proven causes.
      const { data, error } = await supabase
        .from("paper_trades")
        .select("direction,pnl,risk_tags,exit_reason,closed_at")
        .eq("account_id", 3)
        .not("closed_at", "is", null)
        .lt("pnl", 0)
        .order("closed_at", { ascending: false })
        .limit(limit);
      if (error) throw error;
      return (data ?? []) as LossTradeSnapshot[];
    },

    async loadMinimumRiskReward() {
      const { data, error } = await supabase
        .from("paper_account_settings")
        .select("min_risk_reward")
        .eq("account_id", 3)
        .maybeSingle();
      if (error) throw error;
      const value = Number(data?.min_risk_reward);
      return Number.isFinite(value) && value > 0 ? value : 2;
    },
  };
}
