# combine-signal v17 — Mathematics-only integration draft

Status: DESIGN / REVIEW ONLY. Not a deployable Edge Function. Production v16 is unchanged.

## Four review fixes applied to the shared draft

1. ADX/DI now contributes to the trend component only when ADX confirms a trend and +DI/-DI gives a direction.
2. Data-quality output now lists missing decision evidence: candle count/order, minimum directional higher-timeframe votes, volume ratio, valid opposing S/R and ATR regime.
3. Neutral volatility no longer awards points to both LONG and SHORT. It is a risk gate. Volume points require a matching candle direction. Loss-learning contributes points only when at least five loss records and current risk tags exist; otherwise it contributes zero.
4. Candle order is explicit in MathInput. The evaluator normalizes either oldest-to-newest or newest-to-oldest before evaluating the last two candles. Unknown order forces WAIT.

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
5. Confirm actual database candle ordering, then set candleOrder explicitly. Never infer it from a sample.
6. Build the MathInput from validated indicators, core timeframe votes, and up to 100 actual losing paper trades.
7. Normalize recurring loss reasons into stable tags. Do not infer a loss rate from losses alone.
8. Call evaluateMathematics and return its decision, scores, data-quality notes and preview levels.
9. In preview mode, return zero for signals_created, paper_trades_created and real_orders_placed.
10. Do not call AI providers or write to any database table in math_preview mode.
11. If weekly data is absent or stale, report partial higher-timeframe coverage; never fabricate a weekly vote.

## Eight weights / score policy

Trend 20; Support/Resistance 15; RSI+MACD Momentum 15; Volume activity 10; ATR volatility 10 (risk gate, no neutral score); Fibonacci+Price Action 10; true Risk/Reward 10; loss-pattern learning 10 (only with usable samples and a current matching risk tag).

The score threshold remains 70 with a 10-point directional lead. Because volatility is a gate rather than a directional reward, do not interpret its zero score as bullish or bearish evidence.

## Test status

- Unit regression tests were expanded in supabase/functions/tests/math-engine-test.ts.
- Tests cover invalid inputs, protective levels, minimum higher-timeframe evidence, volume labeling, actual loss sample counts, all eight components, directional ADX/DI, no neutral-score inflation, candle-order normalization, missing evidence, and unknown candle order.
- Deno tests have NOT yet been executed in a Deno runtime. Do not report them as passing.
- Full Edge Function integration tests have NOT yet been implemented: the production v16 handler must be fetched and reviewed before writing a test that can prove AI calls and database writes are absent in math_preview.

## Safety and acceptance gates

- WAIT whenever required data or the evidence threshold is insufficient.
- Direction requires score >=70, a 10-point lead, adequate closed-candle history, at least three directional higher-timeframe votes and actual R:R meeting the configured minimum.
- Loss learning does not pretend a smaller sample contains 100 losses.
- Real order-book liquidity remains unavailable until a depth feed is implemented and validated.
- Before implementation, verify candle ordering, indicator JSON mapping, loss-reason taxonomy and the active v16 diff.
- Run Deno unit and integration tests before considering any production change.
- Obtain separate approval before SQL writes, Edge Function changes or deployment.
