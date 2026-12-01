# combine-signal v17 — Mathematics-only integration draft

Status: DESIGN / REVIEW ONLY. Not a deployable Edge Function. Production v16 is unchanged.

## Four review fixes applied to the shared draft

1. ADX/DI contributes to the trend component only when ADX confirms a trend and +DI/-DI gives a direction.
2. Data-quality output lists missing decision evidence: candle count/order, minimum directional higher-timeframe votes, volume ratio, valid opposing S/R and ATR regime.
3. Neutral volatility does not award points to both LONG and SHORT. It is a risk gate. Volume points require a matching candle direction. Loss-learning contributes only when usable loss samples and current risk tags exist.
4. Candle order is explicit in MathInput. The evaluator normalizes either oldest-to-newest or newest-to-oldest before evaluating the last two candles. Unknown order forces WAIT.

## Findings from active v16

- The quality scoring branch is a read-only preview; the normal path still reads AI analyses and combines them with the multi-timeframe rule decision.
- The existing risk/reward preview uses a constructed R multiple instead of measuring actual target-room divided by stop-distance.
- Candle volume is a volume-activity proxy, not order-book liquidity.
- The normal combine-signal path inserts into signals. A mathematics-only preview must be explicitly isolated before it can be enabled.
- The active v16 handler validates each timeframe against the latest closed candle and requires indicator candle_time to match candle open_time exactly.

## Snapshot adapter

File: `math-preview-adapter.ts`. It is a pure transformation module; it does not create a Supabase client or query production.

It maps the observed `indicators.data` JSON fields:
- `price`, `atr14`, `rsi14`
- `ema.e20/e50/e200`
- `macd.hist`
- `adx14.adx/plus_di/minus_di`
- `support_50`, `resistance_50`
- `fibonacci_100.levels`

Adapter safeguards:
1. Caller supplies fetched indicator snapshots, closed candle rows, and losing trades. No service-role key or credential is embedded.
2. Primary and higher-timeframe snapshots must be fresh, align to the latest closed candle open_time, and match the indicator price to that candle close.
3. Candle rows are sorted newest-first and marked `newest_to_oldest`; only fully closed, structurally valid candles are retained.
4. Volume ratio is latest closed candle volume divided by the preceding 20 closed candles' average volume. Fewer than 21 rows means no ratio and the Mathematics Engine should WAIT.
5. Only strictly higher timeframes than the selected primary timeframe become HTF votes. Missing weekly data is reported, never fabricated.
6. At most 100 actual negative-PnL trades are passed, newest first. The current schema only provides exit_reason, not causal reason tags. Therefore the adapter does NOT invent tags; loss-learning cannot apply until a future approved schema/workflow stores validated reason tags.
7. The adapter does not assume candle volume is order-book liquidity.

The outer future handler must query only `status='CLOSED' AND pnl < 0`, order by `closed_at DESC`, limit 100, and pass those rows to the adapter. Do not include open trades or wins in the loss sample.

## Proposed handler integration — not implemented

1. Preserve the current v16 default path and existing `preview` / `quality_preview` paths.
2. Add a separate opt-in `math_preview:true` branch.
3. Fetch primary and higher timeframe indicator rows, fully closed candle rows, and up to 100 closed negative-PnL trades.
4. Pass those read-only snapshots to `buildMathInputFromSnapshots`.
5. If adapter result is not ready, return WAIT with its diagnostics. Otherwise call only `evaluateMathematics`.
6. Return scores, components, levels, data-quality notes and counters `signals_created:0`, `paper_trades_created:0`, `real_orders_placed:0`.
7. Place this branch before any `ai_analyses` query. It must not write to any database table or call AI/exchange APIs.
8. The old v16 default branch should remain byte-for-byte unchanged except for the minimal early opt-in branch.

## Eight weights / score policy

Trend 20; Support/Resistance 15; RSI+MACD Momentum 15; Volume activity 10; ATR volatility 10 (risk gate, no neutral score); Fibonacci+Price Action 10; true Risk/Reward 10; loss-pattern learning 10 (only with usable samples and a current matching risk tag).

The score threshold remains 70 with a 10-point directional lead. Since volatility is a gate rather than a directional reward, its zero score is not bullish or bearish evidence.

## Tests

- Existing math-engine tests and pure preview-builder tests previously passed in GitHub Actions: 19 passed, 0 failed.
- Added adapter tests in `supabase/functions/tests/math-preview-adapter-test.ts` for JSON field mapping, candle sorting, volume ratio, stale/misaligned snapshots, HTF filtering, missing weekly data and loss sample honesty.
- GitHub Actions workflow now includes all three test files. Adapter tests have just been added; their result is pending. Do not claim they passed until the workflow run completes successfully.
- These are unit tests for pure code, not full Edge Function integration tests. The actual request handler has not yet been refactored or tested with spies that prove the AI query and DB writes are absent.

## Safety and acceptance gates

- WAIT whenever required data or the evidence threshold is insufficient.
- Direction requires score >=70, a 10-point lead, at least 20 recent closed candles, at least three directional higher-timeframe votes, valid S/R and actual R:R meeting the configured minimum.
- Loss learning must not pretend a smaller sample contains 100 losses.
- Real order-book liquidity remains unavailable until a depth feed is implemented and validated.
- Do not deploy or change active Supabase functions, SQL schema, cron schedules, legacy paper-trading accounts or trades as part of this draft.
- Obtain separate approval before SQL writes, production Edge Function changes or deployment.


## Draft v17 opt-in route (review snapshot)

- `index.ts` is a draft copy of the currently active `combine-signal` v16 source (source SHA256 at snapshot: `4ef6fb816f8d4d69eb222d5bbb71007debe9a04d0153d7d2052986ebd59d789c2`).
- Only requests with `math_preview: true` enter the new route. That route returns before the legacy `ai_analyses` query and before the legacy `signals` INSERT.
- Requests without the explicit flag continue through the copied legacy v16 code path unchanged.
- The Supabase repository uses SELECT-only queries against `indicators`, `candles`, `paper_trades` (latest closed losses), and `risk_settings`.
- The Mathematics preview is read-only: no signals, paper trades, account balances, settings, or exchange orders are written.
- Existing losing trades are read globally from the latest closed negative-PnL rows. The adapter does not infer causal loss tags from `exit_reason`.
- The route tests use a fake query client and assert that only read-style methods are invoked and that no `ai_analyses` query is made.
- The GitHub Actions workflow now type-checks this draft entrypoint and runs the engine, preview, adapter, handler, and route test suites.

This is still a GitHub-only review artifact. It has not been deployed to Supabase and does not modify the active v16 Edge Function.
