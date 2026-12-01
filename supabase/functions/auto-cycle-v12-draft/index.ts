import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { buildInternalCallHeaders } from "./internal-call-auth.ts";

const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });

async function callFn(name: string, payload: unknown, serviceKey: string, internalSecret?: string) {
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/${name}`, {
    method: "POST",
    headers: buildInternalCallHeaders(serviceKey, internalSecret),
    body: JSON.stringify(payload),
  });
  const t = await r.text();
  let j: any;
  try { j = JSON.parse(t); } catch (_) { j = { ok: false, error: t.slice(0, 200) }; }
  return { status: r.status, body: j };
}

Deno.serve(async (req) => {
  try {
    let body: any = {}; try { body = await req.json(); } catch (_) {}
    const interval = String(body.interval ?? "15m");
    const top = Math.min(Math.max(Number(body.top ?? 20), 1), 40);
    const max = Math.min(Math.max(Number(body.max ?? 2), 1), 5);

    const url = Deno.env.get("SUPABASE_URL"), serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceKey) return json({ ok: false, error: "Supabase server credentials missing" }, 503);
    const sb = createClient(url, serviceKey);

    const { data: rs, error: riskError } = await sb.from("risk_settings")
      .select("automation_enabled").eq("id", 1).maybeSingle();
    if (riskError) throw new Error(riskError.message);
    if (!rs?.automation_enabled) return json({ ok: true, skipped: "automation_enabled is false" });

    const { data: internalSecret, error: secretError } = await sb.rpc("get_ego_paper_trade_secret");
    if (secretError || typeof internalSecret !== "string" || internalSecret.length < 32) {
      return json({ ok: false, error: "Paper-trade internal authentication is not configured" }, 503);
    }

    const steps: [string, string, unknown][] = [
      ["scan", "scan-market", { interval, top }],
      ["analyze", "analyze-candidates", { interval, max }],
      ["open", "paper-trade", { action: "open", max, account_id: 1 }],
    ];
    const out: Record<string, unknown> = {};
    for (const [name, fn, payload] of steps) {
      const r = await callFn(fn, payload, serviceKey, fn === "paper-trade" ? internalSecret : undefined);
      out[name] = { status: r.status, body: r.body };
      if (r.status !== 200 || r.body?.ok !== true) break;
    }
    return json({ ok: true, interval, out });
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
