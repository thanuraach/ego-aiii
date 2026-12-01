import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authorizePaperTradeRequest } from "./authorization.ts";

const FEE = 0.0005;          // 0.05% taker கட்டணம் (ஒவ்வொரு பக்கமும்) - அனுமானம்
const SLIP = 0.0005;         // 0.05% slippage - அனுமானம்
const MAX_HOLD_MS = 24 * 3600 * 1000;

const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
const rd = (x: number) => Number(x.toFixed(8));

async function lastPrice(symbol: string) {
  const r = await fetch(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${symbol}`);
  if (!r.ok) return null;
  const j = await r.json();
  const p = Number(j.price);
  return isFinite(p) ? p : null;
}

async function openTrades(sb: any, maxNew: number) {
  const { data: rs } = await sb.from("risk_settings").select("*").eq("id", 1).maybeSingle();
  const riskPct = Number(rs?.risk_per_trade_pct ?? 1);
  const maxDaily = Number(rs?.max_daily_loss_pct ?? 3);
  const maxOpen = Number(rs?.max_open_positions ?? 3);
  const minRR = Number(rs?.min_risk_reward ?? 2);

  const { data: acc } = await sb.from("paper_accounts").select("*").eq("id", 1).single();
  const equity = Number(acc.equity);
  if (!(equity > 0)) return { opened: [], skipped: [], blocked: "Equity is zero" };

  const { data: open } = await sb.from("paper_trades").select("symbol").eq("status", "OPEN");
  const openSymbols = new Set((open ?? []).map((o: any) => o.symbol));

  const sod = new Date(); sod.setUTCHours(0, 0, 0, 0);
  const { data: closedToday } = await sb.from("paper_trades").select("pnl")
    .eq("status", "CLOSED").gte("closed_at", sod.toISOString());
  const dayPnl = (closedToday ?? []).reduce((a: number, t: any) => a + Number(t.pnl ?? 0), 0);
  const startOfDayEquity = equity - dayPnl;
  if (dayPnl <= -(startOfDayEquity * maxDaily) / 100) {
    return { opened: [], skipped: [], blocked: `Daily loss limit reached (${maxDaily}%)` };
  }

  let slots = Math.min(maxNew, maxOpen - openSymbols.size);
  if (slots <= 0) return { opened: [], skipped: [], blocked: "Max open positions reached" };

  const { data: sigs } = await sb.from("signals").select("*")
    .in("combined_decision", ["LONG", "SHORT"]).eq("disagreement", false)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false }).limit(20);

  const { data: used } = await sb.from("paper_trades").select("signal_id");
  const usedIds = new Set((used ?? []).map((u: any) => u.signal_id));

  const opened: any[] = []; const skipped: any[] = [];
  const seen = new Set<string>();
  for (const s of sigs ?? []) {
    if (slots <= 0) break;
    if (usedIds.has(s.id) || seen.has(s.symbol) || openSymbols.has(s.symbol)) continue;
    seen.add(s.symbol);

    const cur = await lastPrice(s.symbol);
    if (cur === null) { skipped.push({ symbol: s.symbol, why: "No live price" }); continue; }

    const isLong = s.combined_decision === "LONG";
    const entry = cur * (1 + (isLong ? SLIP : -SLIP));
    const sl = Number(s.stop_loss), tp1 = Number(s.tp1), tp2 = Number(s.tp2), tp3 = Number(s.tp3);
    const valid = isLong ? (sl < entry && entry < tp1) : (tp1 < entry && entry < sl);
    if (!valid) { skipped.push({ symbol: s.symbol, why: "Price moved beyond signal levels" }); continue; }

    const rr = Math.abs(tp2 - entry) / Math.abs(entry - sl);
    if (rr < minRR * 0.9) { skipped.push({ symbol: s.symbol, why: `R:R ${rr.toFixed(2)} too low` }); continue; }

    const riskAmt = (equity * riskPct) / 100;
    let qty = riskAmt / Math.abs(entry - sl);
    const lev = Math.min(10, Math.max(1, Number(s.leverage ?? 1)));
    const maxNotional = equity * lev;
    if (qty * entry > maxNotional) qty = maxNotional / entry;
    const riskActual = qty * Math.abs(entry - sl);

    const { error } = await sb.from("paper_trades").insert({
      signal_id: s.id, symbol: s.symbol, timeframe: s.timeframe,
      direction: s.combined_decision, entry: rd(entry), stop_loss: sl, tp1, tp2, tp3,
      qty: rd(qty), leverage: lev, risk_amount: rd(riskActual),
    });
    if (error) { skipped.push({ symbol: s.symbol, why: String(error.message) }); continue; }
    opened.push({ symbol: s.symbol, direction: s.combined_decision, entry: rd(entry),
                  stop_loss: sl, tp2, qty: rd(qty), risk_amount: rd(riskActual) });
    slots--;
  }
  return { opened, skipped, blocked: null };
}

async function updateTrades(sb: any) {
  const { data: trades } = await sb.from("paper_trades").select("*").eq("status", "OPEN");
  const out: any[] = [];
  for (const t of trades ?? []) {
    const opened = new Date(t.opened_at).getTime();
    const start = Math.ceil(opened / 60000) * 60000;
    const r = await fetch(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${t.symbol}&interval=1m&startTime=${start}&limit=1500`);
    if (!r.ok) { out.push({ symbol: t.symbol, error: `Binance ${r.status}` }); continue; }
    const ks = await r.json();

    const isLong = t.direction === "LONG";
    const sl = Number(t.stop_loss), tp2 = Number(t.tp2);
    let exit: number | null = null; let reason: string | null = null;
    for (const k of ks) {
      const hi = Number(k[2]), lo = Number(k[3]);
      const slHit = isLong ? lo <= sl : hi >= sl;
      const tpHit = isLong ? hi >= tp2 : lo <= tp2;
      if (slHit) { exit = isLong ? sl * (1 - SLIP) : sl * (1 + SLIP); reason = "SL"; break; }  // ஒரே candle-ல் இரண்டும் எனில் SL முதல் (பழமைவாதம்)
      if (tpHit) { exit = tp2; reason = "TP2"; break; }
    }
    if (!reason && Date.now() - opened > MAX_HOLD_MS) {
      const lp = ks.length ? Number(ks[ks.length - 1][4]) : await lastPrice(t.symbol);
      if (lp !== null) { exit = lp; reason = "TIMEOUT"; }
    }
    if (!reason || exit === null) {
      out.push({ symbol: t.symbol, status: "OPEN",
                 last_price: ks.length ? Number(ks[ks.length - 1][4]) : null });
      continue;
    }

    const entry = Number(t.entry), qty = Number(t.qty);
    const gross = (isLong ? exit - entry : entry - exit) * qty;
    const fees = FEE * (entry * qty + exit * qty);
    const net = gross - fees;
    const rMult = net / Number(t.risk_amount);

    await sb.from("paper_trades").update({
      status: "CLOSED", closed_at: new Date().toISOString(),
      exit_price: rd(exit), exit_reason: reason,
      fees: rd(fees), pnl: rd(net), r_multiple: Number(rMult.toFixed(2)),
    }).eq("id", t.id);

    const { data: acc } = await sb.from("paper_accounts").select("equity").eq("id", 1).single();
    await sb.from("paper_accounts").update({ equity: rd(Number(acc.equity) + net) }).eq("id", 1);

    out.push({ symbol: t.symbol, status: "CLOSED", reason, pnl: rd(net), r: Number(rMult.toFixed(2)) });
  }
  return out;
}

async function report(sb: any) {
  const { data: acc } = await sb.from("paper_accounts").select("*").eq("id", 1).single();
  const { data: open } = await sb.from("paper_trades").select("symbol,direction,entry,stop_loss,tp2").eq("status", "OPEN");
  const { data: closed } = await sb.from("paper_trades").select("pnl,r_multiple").eq("status", "CLOSED");
  const n = (closed ?? []).length;
  const wins = (closed ?? []).filter((t: any) => Number(t.pnl) > 0).length;
  const totalPnl = (closed ?? []).reduce((a: number, t: any) => a + Number(t.pnl ?? 0), 0);
  const avgR = n ? (closed ?? []).reduce((a: number, t: any) => a + Number(t.r_multiple ?? 0), 0) / n : null;
  return {
    start_equity: Number(acc.start_equity), equity: Number(acc.equity),
    return_pct: Number(((Number(acc.equity) / Number(acc.start_equity) - 1) * 100).toFixed(2)),
    open_trades: open ?? [], closed_count: n,
    win_rate_pct: n ? Number(((100 * wins) / n).toFixed(1)) : null,
    total_pnl: rd(totalPnl), avg_r: avgR === null ? null : Number(avgR.toFixed(2)),
    warning: n < 30 ? "Fewer than 30 closed trades: results are NOT statistically meaningful." : null,
  };
}

Deno.serve(async (req) => {
  const denied = authorizePaperTradeRequest(req, Deno.env.get("EGO_INTERNAL_CRON_SECRET"));
  if (denied) return denied;
  try {
    let body: any = {}; try { body = await req.json(); } catch (_) {}
    const action = String(body.action ?? "report");
    const maxNew = Math.min(Math.max(Number(body.max ?? 3), 1), 5);

    const sb = createClient(
      Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    if (action === "open") return json({ ok: true, action, ...(await openTrades(sb, maxNew)) });
    if (action === "update") return json({ ok: true, action, trades: await updateTrades(sb) });
    if (action === "report") return json({ ok: true, action, ...(await report(sb)) });
    return json({ ok: false, error: "action must be open, update or report" }, 400);
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
