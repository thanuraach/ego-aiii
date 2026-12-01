# combine-signal v17 — Mathematics-only integration draft

Status: DESIGN / REVIEW ONLY. Not a deployable Edge Function. Production v16 is unchanged.

## Findings from active v16

- The quality scoring branch is a read-only preview; the normal path still reads AI analyses and combines them with the multi-timeframe rule decision.
- The existing risk/reward preview uses a constructed R multiple instead of measuring actual target-room divided by stop-distance.
- Candle volume is a volume-activity proxy, not order-book liquidity.
- The normal combine-signal path inserts into signals. A mathematics-only preview must be explicitly isolated before it can be enabled.

## Proposed integration

1. Import evaluateMathematics from ../_shared/math-engine.ts.
2. Preserve the current v16 default path until a separately approved opt-in is implemented.
3. Add a read-only math_preview request branch.
4. Load only fully closed candles and matching, fresh indicator rows for each timeframe.
5. Build the MathInput from validated indicators, core timeframe votes, and up to 100 actual losing paper trades.
6. Normalize recurring loss reasons into stable tags. Do not infer a loss rate from losses alone.
7. Call evaluateMathematics and return its decision, scores, data-quality notes and preview levels.
8. In preview mode, return zero for signals_created, paper_trades_created and real_orders_placed.
9. Do not call AI providers or write to any database table in math_preview mode.
10. If weekly data is absent or stale, report partial higher-timeframe coverage; never fabricate a weekly vote.

## Eight weights

Trend 20; Support/Resistance 15; RSI+MACD Momentum 15; Volume activity 10; ATR volatility 10; Fibonacci+Price Action 10; true Risk/Reward 10; loss-pattern learning 10.

## Safety and acceptance gates

- WAIT whenever required data or the evidence threshold is insufficient.
- Direction requires score >=70, a 10-point lead, adequate closed-candle history, at least three higher-timeframe votes and actual R:R meeting the configured minimum.
- Loss learning penalizes repeated matching reason tags only. It does not pretend a smaller sample contains 100 losses.
- Real order-book liquidity remains unavailable until a depth feed is implemented and validated.
- Before implementation, verify candle ordering, indicator JSON mapping, loss-reason taxonomy and the active v16 diff.
- Run Deno unit and integration tests before considering any production change.
- Obtain separate approval before SQL writes, Edge Function changes or deployment.
