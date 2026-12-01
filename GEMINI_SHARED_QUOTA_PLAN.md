# Shared Gemini Free-Tier Plan — Draft Integration

Status: **Draft only. Not deployed. No production database or scheduler changes.**

## One global daily allowance

The existing Supabase function `ai-analyze-gemini` remains the sole Gemini API gateway and quota authority. It calls `public.reserve_gemini_quota(p_usage_type)`, which atomically reserves from the existing `public.gemini_daily_usage` row:

- Automatic analysis: **18 per quota day**
- Manual analysis: **2 per quota day**
- Combined maximum: **20 per quota day**

The existing quota function currently defines its quota date using the `America/Los_Angeles` timezone. Do not silently change that reset boundary as part of this integration.

## New AI Paper Trading account

The new AI account (account_id **2**) must call the shared `ai-analyze-gemini` endpoint through `_shared/gemini-analysis-client.ts`. It must pass:

- `usage_type: "automatic"` for scheduled analysis
- `usage_type: "manual"` for a user-requested analysis

The existing legacy analysis path and the new AI account therefore consume the **same** daily counters. Do not create another quota table, another quota RPC, or a second Gemini API key path.

The new draft producer at `ai-signal-producer-v1-draft` prepares the core candle/indicator timeframes, then calls the existing Gemini endpoint and existing signal combiner. It is restricted to account 2 and does not open paper trades or place exchange orders.

## Mathematics account

The Mathematics account (account_id **3**) remains AI/API independent. It must not call Gemini, Claude, or OpenAI, and it does not consume Gemini quota.

## Fail-closed behavior

- Missing quota RPC/table or quota endpoint failure blocks the Gemini request.
- A 429 quota-exhausted response is returned without retry or bypass.
- Never call Google's Gemini API directly from a new worker.
- Never expose the service-role key or Gemini API key to the browser.
- Keep the new AI and Mathematics paper-account automation settings OFF until separately tested and explicitly approved.

## Verification boundary

This branch change adds a reusable server-side caller, a draft producer, and unit tests. It does not modify production SQL, active Edge Functions, Vault secrets, Cron jobs, or deployment state.
