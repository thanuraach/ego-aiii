import {
  buildMathInputFromSnapshots,
  type IndicatorSnapshot,
  type ClosedCandleSnapshot,
  type LossTradeSnapshot,
} from "./math-preview-adapter.ts";
import {
  createMathPreviewResponse,
  type MathPreviewResponse,
} from "./math-preview.ts";

export const MATH_PREVIEW_TIMEFRAMES = ["5m", "15m", "30m", "1h", "4h", "8h", "1d", "1w"] as const;
export type MathPreviewTimeframe = typeof MATH_PREVIEW_TIMEFRAMES[number];

/**
 * Read-only repository contract for the isolated mathematics preview.
 * Implementations must use SELECT queries only. This interface intentionally
 * exposes no insert/update/delete, AI, exchange, or order-placement methods.
 */
export interface MathPreviewReadRepository {
  loadIndicators(symbol: string, timeframes: readonly string[]): Promise<IndicatorSnapshot[]>;
  loadClosedCandles(
    symbol: string,
    timeframes: readonly string[],
    limitPerTimeframe: number,
  ): Promise<Record<string, ClosedCandleSnapshot[]>>;
  loadLosingTrades(symbol: string, limit: number): Promise<LossTradeSnapshot[]>;
  loadMinimumRiskReward(): Promise<number>;
}

export interface MathPreviewHandlerOptions {
  now?: () => number;
  maxIndicatorAgeMs?: number;
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function validSymbol(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z0-9]{3,24}$/.test(value);
}

function validTimeframe(value: unknown): value is MathPreviewTimeframe {
  return typeof value === "string" &&
    (MATH_PREVIEW_TIMEFRAMES as readonly string[]).includes(value);
}

function waitBody(symbol: string, interval: string, reason: string, missing: string[]) {
  return {
    ok: true,
    math_preview: true,
    symbol,
    interval,
    status: "WAIT",
    reason,
    missing,
    signals_created: 0,
    paper_trades_created: 0,
    real_orders_placed: 0,
  };
}

/**
 * Produces an opt-in, AI-independent and read-only preview handler.
 * The active combine-signal v16 handler is not imported or modified here.
 */
export function createMathPreviewHandler(
  repository: MathPreviewReadRepository,
  options: MathPreviewHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const now = options.now ?? (() => Date.now());

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return response({ ok: false, error: "method_not_allowed" }, 405);
    }

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return response({ ok: false, error: "invalid_json_body" }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return response({ ok: false, error: "invalid_json_body" }, 400);
    }

    if (body.math_preview !== true) {
      return response({ ok: false, error: "math_preview_opt_in_required" }, 400);
    }

    const symbol = typeof body.symbol === "string" ? body.symbol.toUpperCase() : "BTCUSDT";
    const interval = body.interval ?? "15m";
    if (!validSymbol(symbol) || !validTimeframe(interval)) {
      return response({ ok: false, error: "invalid_symbol_or_timeframe" }, 400);
    }

    const timeframes = [...MATH_PREVIEW_TIMEFRAMES];
    try {
      const [indicators, candlesByTimeframe, losingTrades, minimumRiskReward] = await Promise.all([
        repository.loadIndicators(symbol, timeframes),
        repository.loadClosedCandles(symbol, timeframes, 120),
        repository.loadLosingTrades(symbol, 100),
        repository.loadMinimumRiskReward(),
      ]);

      const adapted = buildMathInputFromSnapshots({
        symbol,
        timeframe: interval,
        indicators,
        candlesByTimeframe,
        losingTrades,
        minimumRiskReward,
        nowMs: now(),
        maxIndicatorAgeMs: options.maxIndicatorAgeMs,
      });

      if (!adapted.ok) {
        return response(waitBody(symbol, interval, adapted.reason, adapted.missing));
      }

      const preview: MathPreviewResponse = createMathPreviewResponse(adapted.input);
      return response({
        ...preview,
        status: preview.mathematics.decision,
        diagnostics: {
          ...adapted.diagnostics,
          missingHigherTimeframes: adapted.diagnostics.missingHigherTimeframes,
          note: "Read-only Mathematics preview. Candle volume is not order-book liquidity. Loss reason tags are not inferred.",
        },
      });
    } catch (error) {
      return response({
        ok: false,
        math_preview: true,
        symbol,
        interval,
        error: "math_preview_read_failed",
        detail: String(error),
        signals_created: 0,
        paper_trades_created: 0,
        real_orders_placed: 0,
      }, 500);
    }
  };
}
