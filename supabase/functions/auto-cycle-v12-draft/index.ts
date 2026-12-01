import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizePaperTradeRequest } from "../paper-trade-v12-draft/authorization.ts";

const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });

async function callFn(name: string, payload: unknown) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!key) throw new Error("Supabase service role secret missing");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${key}`,
    "apikey": key,
  };
  if (name === "paper-trade") {
    const secret = Deno.env.get("EGO_INTERNAL_CRON_SECRET");
    if (!secret || secret.length < 32) throw new Error("Internal paper-trading secret is not configured");
    headers["x-ego-internal-secret"] = secret;
  }
  const response = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/${name}`, {
    method: "POST", headers, body: JSON.stringify(payload),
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
    const interval = String(body.interval ?? "15m");
    const top = Math.min(Math.max(Number(body.top ?? 20), 1), 40);
    const max = Math.min(Math.max(Number(body.max ?? 2), 1), 5);

    const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("Supabase server credentials missing");
    const db = createClient(url, key);
    const { data: settings, error } = await db.from("risk_settings")
      .select("automation_enabled").eq("id", 1).maybeSingle();
    if (error) throw new Error(error.message);
    if (!settings?.automation_enabled) return json({ ok: true, skipped: "automation_enabled is false" });

    const steps: [string, string, unknown][] = [
      ["scan", "scan-market", { interval, top }],
      ["analyze", "analyze-candidates", { interval, max }],
      ["open", "paper-trade", { action: "open", account_id: 1, max }],
    ];
    const output: Record<string, unknown> = {};
    for (const [name, fn, payload] of steps) {
      const result = await callFn(fn, payload);
      output[name] = { status: result.status, body: result.body };
      if (result.status !== 200 || result.body?.ok !== true) break;
    }
    return json({ ok: true, interval, output });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
