import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizePaperTradeRequest } from "./authorization.ts";
import { normalizePaperAccountId, paperAccountConfig, signalDirection, paperAutomationEnabled } from "./account-scope.ts";
import { closePaperTradeAtomically } from "./atomic-close.ts";

const FEE = 0.0005, SLIP = 0.0005, MAX_HOLD_MS = 24 * 60 * 60 * 1000;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const round = (value: number) => Number(value.toFixed(8));

async function lastPrice(symbol: string): Promise<number | null> {
  const response = await fetch(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${encodeURIComponent(symbol)}`);
  if (!response.ok) return null;
  const value = Number((await response.json()).price);
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function openTrades(db: any, accountId: number, config: ReturnType<typeof paperAccountConfig>, maxNew: number) {
  const settingsRequest = accountId === 1
    ? db.from("risk_settings").select("*").eq("id", 1).maybeSingle()
    : db.from("paper_account_settings").select("*").eq("account_id", accountId).maybeSingle();
  const [{ data: settings, error: settingsError }, { data: account, error: accountError }] = await Promise.all([
    settingsRequest,
    db.from("paper_accounts").select("id,account_type,equity").eq("id", accountId).single(),
  ]);
  if (settingsError) throw new Error(settingsError.message);
  if (accountError || !account || account.account_type !== config.type) throw new Error("Paper account is not provisioned or account type mismatch");
  if (accountId !== 1 && !settings) return { opened: [], skipped: [], blocked: "Account-specific risk settings are missing" };
  if (!paperAutomationEnabled(settings)) return { opened: [], skipped: [], blocked: "Automation is disabled for this account" };

  const riskPct = Number(settings?.risk_per_trade_pct ?? 1);
  const maxDaily = Number(settings?.max_daily_loss_pct ?? 3);
  const maxOpen = Number(settings?.max_open_positions ?? 3);
  const minRR = Number(settings?.min_risk_reward ?? 2);
  const maxLev = Math.min(10, Math.max(1, Number(settings?.max_leverage ?? 10)));
  const equity = Number(account.equity);
  if (![riskPct, maxDaily, maxOpen, minRR, maxLev, equity].every(Number.isFinite) || equity <= 0 || riskPct <= 0) {
    return { opened: [], skipped: [], blocked: "Invalid equity or risk settings" };
  }

  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  const [{ data: open, error: openError }, { data: today, error: todayError }] = await Promise.all([
    db.from("paper_trades").select("symbol").eq("account_id", accountId).eq("status", "OPEN"),
    db.from("paper_trades").select("pnl").eq("account_id", accountId).eq("status", "CLOSED").gte("closed_at", start.toISOString()),
  ]);
  if (openError || todayError) throw new Error("Could not read account-scoped trade state");
  const openSymbols = new Set((open ?? []).map((x: any) => x.symbol));
  const dailyPnl = (today ?? []).reduce((sum: number, x: any) => sum + Number(x.pnl ?? 0), 0);
  if (dailyPnl <= -((equity - dailyPnl) * maxDaily / 100)) return { opened: [], skipped: [], blocked: "Daily loss limit reached" };
  let slots = Math.min(maxNew, maxOpen - openSymbols.size);
  if (slots <= 0) return { opened: [], skipped: [], blocked: "Max open positions reached" };

  const { data: signals, error: signalError } = await db.from(config.signalTable).select("*")
    .in(config.decisionColumn, ["LONG", "SHORT"]).eq("disagreement", false)
    .gt("expires_at", new Date().toISOString()).order("created_at", { ascending: false }).limit(20);
  if (signalError) throw new Error(signalError.message);
  const { data: used, error: usedError } = await db.from("paper_trades").select("signal_id").eq("account_id", accountId);
  if (usedError) throw new Error(usedError.message);
  const usedIds = new Set((used ?? []).map((x: any) => String(x.signal_id)));
  const seen = new Set<string>(), opened: any[] = [], skipped: any[] = [];

  for (const signal of signals ?? []) {
    if (slots <= 0) break;
    const direction = signalDirection(signal, config);
    if (!direction || usedIds.has(String(signal.id)) || seen.has(signal.symbol) || openSymbols.has(signal.symbol)) continue;
    seen.add(signal.symbol);
    const price = await lastPrice(signal.symbol);
    if (price === null) { skipped.push({ symbol: signal.symbol, why: "No live Binance price" }); continue; }
    const isLong = direction === "LONG", entry = price * (1 + (isLong ? SLIP : -SLIP));
    const stop = Number(signal.stop_loss), tp1 = Number(signal.tp1), tp2 = Number(signal.tp2), tp3 = Number(signal.tp3);
    const levelsValid = [entry, stop, tp1, tp2].every(Number.isFinite) &&
      (isLong ? stop < entry && entry < tp1 && tp1 <= tp2 : tp2 <= tp1 && tp1 < entry && entry < stop);
    if (!levelsValid) { skipped.push({ symbol: signal.symbol, why: "Invalid or crossed entry/SL/TP levels" }); continue; }
    const rr = Math.abs(tp2 - entry) / Math.abs(entry - stop);
    if (!Number.isFinite(rr) || rr < minRR) { skipped.push({ symbol: signal.symbol, why: "Actual R:R below account minimum" }); continue; }
    const leverage = Math.min(maxLev, Math.max(1, Number(signal.leverage ?? 1)));
    const targetRisk = equity * riskPct / 100;
    let qty = targetRisk / Math.abs(entry - stop);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(leverage)) { skipped.push({ symbol: signal.symbol, why: "Invalid sizing" }); continue; }
    qty = Math.min(qty, equity * leverage / entry);
    const { error } = await db.from("paper_trades").insert({
      account_id: accountId, signal_id: signal.id, symbol: signal.symbol, timeframe: signal.timeframe,
      direction, entry: round(entry), stop_loss: stop, tp1, tp2, tp3, qty: round(qty), leverage,
      risk_amount: round(qty * Math.abs(entry - stop)),
      risk_tags: Array.isArray(signal.risk_tags) ? signal.risk_tags : [],
    });
    if (error) { skipped.push({ symbol: signal.symbol, why: error.code === "23505" ? "Database duplicate guard blocked this trade" : error.message }); continue; }
    opened.push({ symbol: signal.symbol, direction, entry: round(entry), stop_loss: stop, tp2, qty: round(qty) });
    slots--;
  }
  return { opened, skipped, blocked: null };
}

async function updateTrades(db: any, accountId: number) {
  const { data: trades, error } = await db.from("paper_trades").select("*").eq("account_id", accountId).eq("status", "OPEN");
  if (error) throw new Error(error.message);
  const results: any[] = [];
  for (const trade of trades ?? []) {
    const openedAt = new Date(trade.opened_at).getTime();
    if (!Number.isFinite(openedAt)) { results.push({ id: trade.id, error: "Invalid opened_at" }); continue; }
    const start = Math.ceil(openedAt / 60000) * 60000;
    const response = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(trade.symbol)}&interval=1m&startTime=${start}&limit=1500`);
    if (!response.ok) { results.push({ symbol: trade.symbol, error: `Binance ${response.status}` }); continue; }
    const candles = await response.json();
    if (!Array.isArray(candles)) { results.push({ symbol: trade.symbol, error: "Invalid candle data" }); continue; }
    const isLong = trade.direction === "LONG", stop = Number(trade.stop_loss), target = Number(trade.tp2);
    let exit: number | null = null, reason: "SL" | "TP2" | "TIMEOUT" | null = null;
    for (const candle of candles) {
      const high = Number(candle[2]), low = Number(candle[3]);
      if (isLong ? low <= stop : high >= stop) { exit = isLong ? stop * (1 - SLIP) : stop * (1 + SLIP); reason = "SL"; break; }
      if (isLong ? high >= target : low <= target) { exit = target; reason = "TP2"; break; }
    }
    if (!reason && Date.now() - openedAt > MAX_HOLD_MS) {
      const last = candles.length ? Number(candles[candles.length - 1][4]) : await lastPrice(trade.symbol);
      if (last !== null && Number.isFinite(last) && last > 0) { exit = last; reason = "TIMEOUT"; }
    }
    if (!reason || exit === null) { results.push({ symbol: trade.symbol, status: "OPEN" }); continue; }
    const entry = Number(trade.entry), qty = Number(trade.qty), risk = Number(trade.risk_amount);
    if (![entry, qty, risk, exit].every(Number.isFinite) || qty <= 0 || risk <= 0) { results.push({ id: trade.id, error: "Invalid trade values; left open" }); continue; }
    const gross = (isLong ? exit - entry : entry - exit) * qty;
    const fees = FEE * (entry * qty + exit * qty), pnl = gross - fees, r = pnl / risk;
    const closed = await closePaperTradeAtomically(db, {
      tradeId: Number(trade.id), accountId, closedAt: new Date().toISOString(), exitPrice: round(exit),
      exitReason: reason, fees: round(fees), pnl: round(pnl), rMultiple: Number(r.toFixed(2)),
    });
    results.push(closed ? { symbol: trade.symbol, status: "CLOSED", reason, pnl: round(pnl) } :
      { symbol: trade.symbol, status: "ALREADY_CLOSED", note: "Duplicate close prevented" });
  }
  return results;
}

async function report(db: any, accountId: number, config: ReturnType<typeof paperAccountConfig>) {
  const [{ data: account, error: a }, { data: open, error: o }, { data: closed, error: c }] = await Promise.all([
    db.from("paper_accounts").select("*").eq("id", accountId).single(),
    db.from("paper_trades").select("symbol,direction,entry,stop_loss,tp2,opened_at").eq("account_id", accountId).eq("status", "OPEN"),
    db.from("paper_trades").select("pnl,r_multiple").eq("account_id", accountId).eq("status", "CLOSED"),
  ]);
  if (a || !account || account.account_type !== config.type) throw new Error("Paper account not provisioned or type mismatch");
  if (o || c) throw new Error("Account-scoped report query failed");
  const count = (closed ?? []).length, wins = (closed ?? []).filter((x: any) => Number(x.pnl) > 0).length;
  const pnl = (closed ?? []).reduce((sum: number, x: any) => sum + Number(x.pnl ?? 0), 0);
  const avgR = count ? (closed ?? []).reduce((sum: number, x: any) => sum + Number(x.r_multiple ?? 0), 0) / count : null;
  return {
    account_id: accountId, account_type: config.type, start_equity: Number(account.start_equity), equity: Number(account.equity),
    return_pct: Number(((Number(account.equity) / Number(account.start_equity) - 1) * 100).toFixed(2)),
    open_trades: open ?? [], closed_count: count, win_rate_pct: count ? Number((wins * 100 / count).toFixed(1)) : null,
    total_pnl: round(pnl), avg_r: avgR === null ? null : Number(avgR.toFixed(2)),
    warning: count < 30 ? "Fewer than 30 closed trades: not statistically meaningful" : null,
  };
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) return json({ ok: false, error: "Supabase server credentials missing" }, 503);
    const db = createClient(url, key);

    // The scheduler secret lives only in Vault. The RPC is executable only by service_role.
    const { data: internalSecret, error: secretError } = await db.rpc("get_ego_paper_trade_secret");
    if (secretError || typeof internalSecret !== "string" || internalSecret.length < 32) {
      return json({ ok: false, error: "Internal scheduler authentication is not configured" }, 503);
    }
    const denied = authorizePaperTradeRequest(request, internalSecret);
    if (denied) return denied;

    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    const action = String(body.action ?? "report");
    const accountId = normalizePaperAccountId(body.account_id ?? 1);
    const config = paperAccountConfig(accountId);
    const maxNew = Math.min(Math.max(Number(body.max ?? 3), 1), 5);
    if (action === "open") return json({ ok: true, action, ...(await openTrades(db, accountId, config, maxNew)) });
    if (action === "update") return json({ ok: true, action, account_id: accountId, trades: await updateTrades(db, accountId) });
    if (action === "report") return json({ ok: true, action, ...(await report(db, accountId, config)) });
    return json({ ok: false, error: "action must be open, update or report" }, 400);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
