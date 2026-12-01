# math_preview integration test plan

Target: isolated draft integration for active `combine-signal` v16.
Status: test specification only; the request handler has not been modified.
Safety: no Supabase writes, no deployment, no cron changes, no exchange calls.

## Contract to implement

A future draft handler may accept `{ "symbol":"BTCUSDT", "interval":"15m", "math_preview":true }`.

The `math_preview` branch must:
- run after the existing candle/indicator validation;
- invoke only `evaluateMathematics` from `../_shared/math-engine.ts`;
- pass closed candles with explicit order metadata;
- return `decision`, scores, components, levels, dataQuality and reasons;
- return counters `signals_created:0`, `paper_trades_created:0`, `real_orders_placed:0`;
- execute before any `ai_analyses` query;
- never write to `signals`, paper-trading tables, settings, or exchange endpoints.

The existing `preview`, `quality_preview`, and default request paths must retain their current behavior.

## Test matrix

| ID | Scenario | Expected result |
|---|---|---|
| MP-01 | Complete, correctly aligned closed-candle fixture | Mathematics result returned; zero write/order counters |
| MP-02 | Missing primary indicator snapshot | WAIT; missing evidence identified; zero writes |
| MP-03 | Stale or candle-misaligned indicator snapshot | WAIT; rejected timeframe identified; zero writes |
| MP-04 | Fewer than 20 closed candles | WAIT; `recentCandles>=20` reported |
| MP-05 | Unknown candle ordering | WAIT; `candleOrder` reported |
| MP-06 | Fewer than 3 directional higher-timeframe votes | WAIT; HTF evidence reported |
| MP-07 | Missing volume ratio, support, resistance, or invalid ATR regime | WAIT; exact missing evidence reported |
| MP-08 | 30 historical losses supplied | Report exactly 30 samples; never claim 100 |
| MP-09 | 100 historical losses supplied | Report 100 samples; learning only applied when >=5 samples and risk tags exist |
| MP-10 | Request with `math_preview:true` | No `ai_analyses` query and no signals insert |
| MP-11 | Request with `preview:true` only | Existing legacy preview response unchanged |
| MP-12 | Request with `quality_preview:true` only | Existing legacy quality preview response unchanged |
| MP-13 | Request without any preview flag | Existing v16 default path unchanged |

## Required test seams before executable handler tests

The current deployed handler is a single `Deno.serve` closure and does not export a request handler or inject database dependencies. To make reliable integration tests without contacting production:
1. Extract a pure request-branch function that accepts validated snapshots and an injected `evaluateMathematics` function.
2. Keep database access in the outer handler; inject a read-only repository interface for fixture tests.
3. Use spies that fail the test if `ai_analyses`, `signals.insert`, paper-trading tables, or exchange endpoints are touched in math-preview mode.
4. Test the default and legacy preview paths against captured v16 response fixtures before considering any integration.
5. Run `deno test` in a Deno-enabled environment and record actual output. Do not treat static review as a passing test.

## Safety gate

No test in this plan should use production credentials or call the deployed function. Use synthetic fixtures and mocks only. Do not edit or deploy the active Supabase function as part of this test-plan commit.
