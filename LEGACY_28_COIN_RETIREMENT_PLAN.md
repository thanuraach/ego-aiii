# EGO AI III — 28-Coin Legacy System Retirement Plan

Status: **Approved target behavior; not yet executed.**

## Required end state

After the new AI Paper Trading (account 2) and Mathematics Paper Trading (account 3) systems are proven stable, turn OFF the old 28-coin automation/scanning system. The new system becomes the active trading-analysis system.

## Do not switch off the old system yet

The old 28-coin system remains ON until every readiness gate below is verified. A successful GitHub commit or a green unit-test run alone is not enough to prove the new live system is operational.

## Readiness gates before retirement

1. **Code quality:** all draft Deno type-checks and automated tests pass in GitHub Actions.
2. **Production readiness:** account-scoped worker, internal authentication, quota guard, data freshness checks, and dashboard reporting are reviewed and approved.
3. **Data quality:** Binance candle/indicator data is fresh and correctly aligned; missing weekly candles are treated as optional; stale or incomplete primary data results in WAIT/NO TRADE.
4. **Account isolation:** account 2 only consumes AI signals; account 3 only consumes math signals; legacy account 1 is not read for new-account loss learning or changed by new workers.
5. **Gemini budget:** both legacy and new AI analysis use the same `ai-analyze-gemini` endpoint and the same `reserve_gemini_quota` RPC (18 automatic + 2 manual per quota day). No parallel quota counter and no direct Gemini API bypass.
6. **Paper-trading safety:** no real Binance orders; new accounts have automation disabled until explicitly enabled; daily loss, per-trade risk, position count, leverage and duplicate-signal protections pass tests.
7. **Operational observation:** both new paper systems run successfully for at least 7 consecutive days without critical worker failures, cross-account writes, quota bypass, or stale-data trades. Review the resulting paper-trade records and dashboard metrics.
8. **User confirmation:** before changing the live legacy automation setting or its scheduled jobs, show the user the readiness evidence and obtain explicit confirmation for the production switch-off.

## Retirement operation — only after all gates

- Disable the old 28-coin scanner/automation schedule and legacy automation switch.
- Do not delete or truncate legacy account 1, its paper trades, signals, candles, analysis records, settings, logs, or dashboard history.
- Do not rotate/delete shared Gemini credentials or quota data as part of retirement.
- Confirm the old scanner no longer starts new scans/trades, while old history remains readable.
- Confirm accounts 2 and 3 continue independently and their automation settings match the separately approved operating mode.
- Keep a rollback note and the exact previous setting/schedule details before making any change.

## Current status

- New account rows exist: AI account 2 and Mathematics account 3.
- Both new accounts currently have automation disabled and analysis-only enabled.
- The new Math signal producer and shared-quota Gemini client are draft work; they are not deployed.
- The old 28-coin system has **not** been switched off.
- No production SQL, settings, schedules, Edge Functions or secrets are changed by this plan.
