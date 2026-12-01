import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizePaperAccountId, paperAccountConfig } from "./account-scope.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-dashboard-pin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { ...cors, "content-type": "application/json" } });
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function loadAllClosedTradeStats(db: any, accountId: number) {
  const pageSize = 1000;
  let offset = 0, count = 0, wins = 0, totalPnl = 0, totalR = 0, rCount = 0;
  while (true) {
    const { data, error } = await db.from("paper_trades")
      .select("id,pnl,r_multiple,closed_at")
      .eq("account_id", accountId).eq("status", "CLOSED")
      .order("closed_at", { ascending: false }).order("id", { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    for (const trade of rows) {
      const pnl = Number(trade.pnl ?? 0);
      count++;
      if (pnl > 0) wins++;
      totalPnl += Number.isFinite(pnl) ? pnl : 0;
      if (trade.r_multiple !== null && trade.r_multiple !== undefined) {
        const r = Number(trade.r_multiple);
        if (Number.isFinite(r)) { totalR += r; rCount++; }
      }
    }
    if (rows.length < pageSize) break;
    offset += rows.length;
  }
  return {
    closed_count: count,
    win_rate_pct: count ? Number((100 * wins / count).toFixed(1)) : null,
    total_pnl: Number(totalPnl.toFixed(4)),
    avg_r: rCount ? Number((totalR / rCount).toFixed(2)) : null,
  };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  try {
    const pin = Deno.env.get("DASHBOARD_PIN");
    if (!pin) return json({ ok: false, error: "DASHBOARD_PIN secret missing" }, 503);
    if (!safeEqual(request.headers.get("x-dashboard-pin") ?? "", pin)) return json({ ok: false, error: "Wrong PIN" }, 401);

    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    const interval = String(body.interval ?? "15m");
    const accountId = normalizePaperAccountId(body.account_id ?? 1);
    const config = paperAccountConfig(accountId);
    const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("Supabase server credentials missing");
    const db = createClient(url, key);

    const settingsRequest = accountId === 1
      ? db.from("risk_settings").select("*").eq("id", 1).maybeSingle()
      : db.from("paper_account_settings").select("*").eq("account_id", accountId).maybeSingle();

    const [scan, signals, open, closed, account, settings, closedStats] = await Promise.all([
      db.from("scan_results").select("*").eq("timeframe", interval).order("quote_volume_24h", { ascending: false }).limit(60),
      db.from(config.signalTable).select("*").order("created_at", { ascending: false }).limit(30),
      db.from("paper_trades").select("*").eq("account_id", accountId).eq("status", "OPEN").order("opened_at", { ascending: false }),
      db.from("paper_trades").select("*").eq("account_id", accountId).eq("status", "CLOSED").order("closed_at", { ascending: false }).limit(100),
      db.from("paper_accounts").select("*").eq("id", accountId).maybeSingle(),
      settingsRequest,
      loadAllClosedTradeStats(db, accountId),
    ]);
    for (const result of [scan, signals, open, closed, account, settings]) {
      if (result.error) throw new Error(result.error.message);
    }
    if (!account.data || account.data.account_type !== config.type) throw new Error("Paper account not provisioned or type mismatch");
    if (accountId !== 1 && !settings.data) throw new Error("Account-specific settings missing");

    const symbols = new Set<string>();
    for (const row of scan.data ?? []) symbols.add(row.symbol);
    for (const trade of open.data ?? []) symbols.add(trade.symbol);
    const prices: Record<string, number> = {};
    try {
      const response = await fetch("https://fapi.binance.com/fapi/v1/ticker/price");
      if (response.ok) {
        for (const item of await response.json()) if (symbols.has(item.symbol)) prices[item.symbol] = Number(item.price);
      }
    } catch { /* live prices unavailable; preserve dashboard response */ }

    const openTrades = (open.data ?? []).map((trade: any) => {
      const price = prices[trade.symbol] ?? null;
      const long = trade.direction === "LONG";
      const unrealized = price === null ? null :
        (long ? price - Number(trade.entry) : Number(trade.entry) - price) * Number(trade.qty);
      return { ...trade, price, unrealized_pnl: unrealized === null ? null : Number(unrealized.toFixed(4)) };
    });

    const start = Number(account.data.start_equity ?? 0), equity = Number(account.data.equity ?? 0);
    const lastScan = (scan.data ?? []).reduce((latest: string | null, row: any) =>
      !latest || row.scanned_at > latest ? row.scanned_at : latest, null);

    return json({
      ok: true, interval, server_time: new Date().toISOString(),
      account: { id: accountId, type: config.type },
      status: {
        automation_enabled: !!settings.data?.automation_enabled,
        last_scan: lastScan,
        min_risk_reward: settings.data?.min_risk_reward ?? null,
        risk_per_trade_pct: settings.data?.risk_per_trade_pct ?? null,
        max_daily_loss_pct: settings.data?.max_daily_loss_pct ?? null,
      },
      scan: scan.data ?? [], prices, signals: signals.data ?? [], paper: {
        start_equity: start, equity,
        return_pct: start ? Number(((equity / start - 1) * 100).toFixed(2)) : null,
        open_trades: openTrades, closed_trades: closed.data ?? [],
        closed_count: closedStats.closed_count,
        win_rate_pct: closedStats.win_rate_pct,
        total_pnl: closedStats.total_pnl,
        avg_r: closedStats.avg_r,
        warning: closedStats.closed_count < 30 ? "Fewer than 30 closed trades: results are NOT statistically meaningful." : null,
      },
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
