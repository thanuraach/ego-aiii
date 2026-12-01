# combine-signal v16 read-only audit

Audited active Supabase function: combine-signal v16
Function id: 0c42c58a-6f73-49f9-bfaa-c6c53c100193
Source SHA256 reported by Supabase: 4ef6fb816f8d4d69eb222d5bbb71007debe9a04d0153d7d2052986ebd59d789c2
Audit mode: read-only. No source, database, settings, cron, or deployment changes.

## Findings

1. The handler already has two separate preview flags:
   - `preview: true` returns the legacy multi-timeframe rule decision.
   - `quality_preview: true` runs the legacy `qualityScore` helper.
2. Both preview branches return before the `ai_analyses` query. Therefore these two preview branches do not call AI providers through this handler.
3. The `quality_preview` branch reads candles, indicators and risk_settings, then returns before the `signals` insert. It reports zero signals/trades/orders. It is read-only in the inspected source.
4. The current quality preview does NOT import or call the new shared `evaluateMathematics` helper. It is not yet the new Mathematics Engine integration.
5. The normal non-preview path reads `ai_analyses` and inserts a row into `signals`. Do not use this path for an AI-free preview.
6. The current v16 source fetches candle rows ordered by `open_time DESC` for the volume sample. Any integration must explicitly reverse or declare that order before passing candles to the shared helper.
7. The legacy quality scorer gives equal volume points to LONG and SHORT, and its risk/reward points are based on a constructed R value rather than measured target room. Keep it separate from the revised helper.
8. The handler reads `risk_settings.id=1`; do not change that legacy behavior as part of a preview-only draft.

## Safe integration design

- Add a distinct request flag named `math_preview`; do not overload `preview` or `quality_preview`.
- Put the branch after the required indicator/candle snapshots have been validated and before any `ai_analyses` query.
- In this branch, call only the pure `evaluateMathematics` helper. Do not call AI functions.
- Use explicitly ordered closed candles. The helper's `candleOrder` input must be set from verified database ordering, not guessed.
- Return the helper result and explicit counters: `signals_created: 0`, `paper_trades_created: 0`, `real_orders_placed: 0`.
- Do not insert/update any database rows in this branch.
- If any required source row is missing, stale, not aligned to the latest closed candle, or has invalid ordering, return WAIT with the missing evidence.
- Keep the existing v16 default path byte-for-byte unchanged in the eventual integration draft wherever possible; no default behavior changes.

## Integration acceptance tests still required

1. math_preview with complete synthetic fixtures returns a helper result and zero write/order counters.
2. math_preview with missing indicator or candle data returns WAIT and lists missing evidence.
3. math_preview does not call or query `ai_analyses`.
4. math_preview does not call `signals.insert`, paper-trade functions, or exchange order endpoints.
5. preview and quality_preview retain their existing distinct response shapes.
6. A request without math_preview follows the existing v16 path unchanged.
7. Candle ordering tests cover both descending database rows and normalized oldest-to-newest helper input.

## Status

This audit is source inspection, not an executed runtime test. No Deno test runner was available in this workflow. Do not mark integration tests as passing. No Supabase deployment or SQL changes were performed.
