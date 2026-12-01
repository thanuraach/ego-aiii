# Paper Trade v12 — account-scoped, atomic-close draft

Status: isolated GitHub draft only. No Supabase SQL, Edge Function deployment, Cron change, or live account mutation has been performed.

## Implemented in the draft

- `paper-trade-v12-draft` and `auto-cycle-v12-draft` both require POST and the private `x-ego-internal-secret` header. The expected value is read only from Edge Function secret `EGO_INTERNAL_CRON_SECRET`. `auto-cycle-v12-draft` forwards the secret only to its internal `paper-trade` call.
- Missing or incorrect secrets fail closed. Keep `verify_jwt=true` as a separate protection layer.
- If `account_id` is omitted, the existing cron body `{"action":"update"}` continues to target account 1.
- Account 1 = LEGACY, account 2 = AI, account 3 = MATHEMATICAL. The mapping is allow-listed. New-account opening is fail-closed unless its own `automation_enabled` setting is explicitly true.
- All trade reads, daily P&L, open-position limits, used-signal checks, report queries and closes are scoped to the requested account.
- `paper-account-cycle-v1-draft` accepts only account 2 (AI) or 3 (Mathematical), updates existing positions, then attempts new paper opens. It cannot target legacy account 1.
- `math-signal-producer-v1-draft` is AI-independent, evaluates a symbol/timeframe with the Mathematics Engine, and inserts one signal per closed source candle. Repeated runs for the same candle are blocked by a unique key.
- AI reads `signals.combined_decision`; Mathematics reads only `math_signals.direction`. The Mathematics account must not consume AI-combined signals or a rule-only fallback.
- Closing calls `close_paper_trade_atomic`: a conditional OPEN-to-CLOSED update and account equity increment execute inside one database transaction. A second close returns false and cannot apply P&L twice.
- SQL plan adds uniqueness for `(account_id, signal_id)` and one OPEN symbol per account to stop concurrent duplicate opens.
- Legacy account 1 continues to read the existing `risk_settings`; new accounts read `paper_account_settings`.

## Required schema

See `SCHEMA_PLAN.sql`. It is a draft SQL plan, not a migration and has not been run. It checks whether account ids 2 and 3 are already occupied, preserves the existing account 1 and its old trade rows, adds `account_id` with legacy default 1, and defines the atomic close RPC.

The Mathematics Engine preview is currently read-only and does not yet populate `math_signals`. Therefore account 3 must remain inactive until a separate, tested signal producer is implemented. Do not enable its scheduler yet. Account 2 currently reads the existing `signals.combined_decision` output (AI + rules combined), not a provider-pure Claude-only stream.

## Authentication rollout — do not change the order

1. Generate a high-entropy random secret privately (at least 32 characters).
2. Store it as the Edge Function secret `EGO_INTERNAL_CRON_SECRET` and in Supabase Vault under a separate name such as `ego_paper_trade_secret`.
3. Update both existing cron callers: `ego_cycle` must send `x-ego-internal-secret` to `auto-cycle-v12-draft`, and `ego_paper_update` must send it to `paper-trade-v12-draft`, using the Vault value at execution time. Never paste the secret into SQL literals, GitHub, browser storage, logs or chat.
4. Test both guarded draft endpoints and the internal `auto-cycle` → `paper-trade` call; confirm the scheduled request can authenticate before switching either active function.
5. Deploy `paper-trade-v12-draft` and `auto-cycle-v12-draft` only after steps 1–4; retain `verify_jwt=true` on both.
6. Verify the five-minute cron continues succeeding. Keep the existing cron active throughout the transition and prepare a tested rollback.
7. Deploy `paper-account-cycle-v1-draft` only after the account-scoped dashboard and both signal producers are ready. Only then add separate schedules for account 2 and account 3. Keep account 3 disabled until `math_signals` has a verified producer.

Do not deploy the guard before the cron and Edge Function secrets are configured. That would stop the current paper updater.

## Legacy compatibility and outstanding checks

- The current live `ego_paper_update` cron posts `{"action":"update"}`; omitted account_id maps to account 1. The current `ego_cycle` cron calls `auto-cycle`, which in turn calls `paper-trade` with action `open`; both paths must be migrated together because the guarded worker rejects requests without the private header.
- Existing account 1 and its 48 closed trades must remain unchanged.
- The live v11 worker is not account-aware. Do not create new-account trades until v12 and the account-aware dashboard-data function are deployed as a coordinated, separately approved rollout.
- The existing dashboard-data v10 reads the legacy table globally. It must be updated before new account trades exist, or it could mix accounts.
- The SQL plan uses a SECURITY DEFINER RPC only for the trusted service role, revokes execution from PUBLIC/anon/authenticated, and fixes search_path. Review with Supabase advisors before production.
- Validate concurrent duplicate opens and concurrent closes against a disposable database, not the production account.
- No real Binance orders are sent. This is paper trading only.

## Current boundary

This draft is code and tests only. Production schema, Vault secrets, Cron definitions, Edge Functions and live trades remain untouched.
