import { authorizePaperTradeRequest } from "../paper-trade-v12-draft/authorization.ts";
import { normalizePaperAccountId } from "../paper-trade-v12-draft/account-scope.ts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function runPaperAction(accountId: number, action: "update" | "open", max = 3) {
  const base = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const secret = Deno.env.get("EGO_INTERNAL_CRON_SECRET");
  if (!base || !key || !secret || secret.length < 32) {
    throw new Error("Internal paper-trading configuration is incomplete");
  }
  const response = await fetch(`${base}/functions/v1/paper-trade-v12-draft`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${key}`,
      "apikey": key,
      "x-ego-internal-secret": secret,
    },
    body: JSON.stringify({ action, account_id: accountId, max }),
  });
  const raw = await response.text();
  let result: any;
  try { result = JSON.parse(raw); } catch { result = { ok: false, error: raw.slice(0, 200) }; }
  return { status: response.status, body: result };
}

Deno.serve(async (request) => {
  const denied = authorizePaperTradeRequest(request, Deno.env.get("EGO_INTERNAL_CRON_SECRET"));
  if (denied) return denied;
  try {
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    const accountId = normalizePaperAccountId(body.account_id);
    if (![2, 3].includes(accountId)) {
      return json({ ok: false, error: "This worker only accepts AI account 2 or Mathematics account 3" }, 400);
    }
    const max = Math.min(Math.max(Number(body.max ?? 3), 1), 5);
    const update = await runPaperAction(accountId, "update", max);
    if (update.status !== 200 || update.body?.ok !== true) {
      return json({ ok: false, account_id: accountId, stage: "update", result: update }, 502);
    }
    const open = await runPaperAction(accountId, "open", max);
    if (open.status !== 200 || open.body?.ok !== true) {
      return json({ ok: false, account_id: accountId, stage: "open", update: update.body, result: open }, 502);
    }
    return json({ ok: true, account_id: accountId, update: update.body, open: open.body });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
