# Paper Trade v12 draft — internal request authentication

Status: isolated draft only. This is not deployed and does not change the active v11 function.

## Finding

The active v11 function has `verify_jwt=true`, but its scheduled requests use the project's public anon JWT. That JWT is not a private scheduler credential. The function uses the service-role key internally and accepts `open`, `update`, and `report` actions without an additional private caller check. Therefore the custom guard must be applied before parsing or executing any action.

## Draft guard

- Reads the expected value only from an Edge Function secret named `EGO_INTERNAL_CRON_SECRET`.
- Requires at least 32 characters and fails closed with 503 when not configured.
- Requires an exact match in the `x-ego-internal-secret` header.
- Applies to every action, including report, because the response contains account/trade data.
- Never places the secret in the dashboard, GitHub source, URL, SQL text, or browser storage.
- Does not disable JWT verification; the existing JWT check remains an additional layer.

## Safe rollout order — not executed

1. Generate a new random secret privately.
2. Store it as an Edge Function secret named `EGO_INTERNAL_CRON_SECRET`.
3. Update only the existing `ego_paper_update` cron request to add the matching header, retrieving the value from Vault at execution time. Do not paste the secret into a SQL literal or GitHub.
4. Verify the cron job definition and recent successful HTTP response.
5. Only then deploy the guarded function.
6. Verify that no-secret requests return 401 and the scheduled request continues to work.
7. Keep `ego_cycle`, Top100 recovery, and all other schedules unchanged.

Do not deploy the guard before steps 1–4: that would stop the current paper updater. Do not change the live v11 function or cron as part of this draft.

## Important unresolved correctness issues

Authentication alone does not fix concurrent close/equity updates. v11 closes a trade and increments account equity in separate requests; overlapping invocations can race. Before a v12 trading implementation is approved, closing a trade and applying its P&L must be one atomic database transaction with an idempotency guard.

Multi-account support is also not included here. It requires an explicit account-scoped design, preserving account id 1 and its 48 historical trades. Do not add account_id or alter the unique signal constraint without a reviewed migration and a production backup/restore plan.

No real Binance orders are permitted. This draft is for paper-trading security only.
