// math-market-context-backtest · READ-ONLY. Replays the BTC-trend + funding filter on past CLOSED
// Binance Futures DEMO trades (binance_demo_auto_trades, net P&L synced from Binance) to show what it
// WOULD have done. SELECT only; no writes, no signals, no orders, no existing function is touched.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type, x-dashboard-pin",
  "access-control-max-age": "86400",
};
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { ...CORS, "content-type": "application/json" } });
const FAPI = "https://fapi.binance.com";
const T = { fundingCaution: 0.0005, fundingBlock: 0.0010 } as const; // same thresholds as math-market-context
const H = 3600_000;

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function getJson(path: string): Promise<any | null> {
  try {
    const r = await fetch(FAPI + path, { signal: AbortSignal.timeout(8000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
function ema(values: number[], period: number): number[] {
  if (values.length < period) return [];
  const a = 2 / (period + 1);
  let v = values.slice(0, period).reduce((x, y) => x + y, 0) / period;
  const out: number[] = Array(period - 1).fill(Number.NaN);
  out.push(v);
  for (let i = period; i < values.length; i++) { v = values[i] * a + v * (1 - a); out.push(v); }
  return out;
}
type Trend = "UP" | "DOWN" | "NEUTRAL";
type K = { closeTime: number; close: number };
const toK = (rows: any): K[] =>
  Array.isArray(rows) ? rows.map((k: any[]) => ({ closeTime: Number(k[6]), close: Number(k[4]) })).filter((k) => Number.isFinite(k.closeTime) && Number.isFinite(k.close)) : [];

// Trend using only candles that had CLOSED at or before tMs (no look-ahead).
function trendAt(candles: K[], tMs: number): Trend | null {
  const closes = candles.filter((k) => k.closeTime <= tMs).slice(-120).map((k) => k.close);
  if (closes.length < 60) return null;
  const e20 = ema(closes, 20), e50 = ema(closes, 50), i = closes.length - 1;
  if (!Number.isFinite(e50[i]) || i < 4) return null;
  if (closes[i] > e20[i] && e20[i] > e50[i] && e20[i] > e20[i - 3]) return "UP";
  if (closes[i] < e20[i] && e20[i] < e50[i] && e20[i] < e20[i - 3]) return "DOWN";
  return "NEUTRAL";
}
function fundingAt(rows: Array<{ t: number; r: number }> | undefined, tMs: number): number | null {
  if (!rows) return null;
  let best: number | null = null;
  for (const x of rows) if (x.t <= tMs) best = x.r; else break;
  return best;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  try {
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    const expected = Deno.env.get("DASHBOARD_PIN") ?? "";
    const supplied = request.headers.get("x-dashboard-pin") ?? String(body.pin ?? "");
    if (expected.length < 8 || !same(expected, supplied)) return json({ ok: false, error: "unauthorized" }, 401);

    const limit = Math.min(300, Math.max(20, Number(body.limit) || 200));
    const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("Supabase server credentials missing");
    const db = createClient(url, key);
    const { data, error } = await db.from("binance_demo_auto_trades")
      .select("id,symbol,direction,created_at,status,details")
      .eq("status", "CLOSED")
      .order("created_at", { ascending: false }).limit(800);
    if (error) throw new Error(error.message);
    const all = (data ?? [])
      .map((x: any) => ({ id: x.id, symbol: String(x.symbol), direction: String(x.direction).toUpperCase(), t: Date.parse(x.created_at), synced: x.details?.pnl_sync_status === "SYNCED", pnl: Number(x.details?.net_realized_pnl) }))
      .filter((x) => x.synced && Number.isFinite(x.t) && Number.isFinite(x.pnl) && (x.direction === "LONG" || x.direction === "SHORT"));
    const trades = all.slice(0, limit);
    if (trades.length < 20) return json({ ok: true, note: "Not enough synced closed Demo trades to test.", trades: trades.length });

    const tMin = Math.min(...trades.map((x) => x.t)), tMax = Math.max(...trades.map((x) => x.t));
    const [r1, r4] = await Promise.all([
      getJson(`/fapi/v1/klines?symbol=BTCUSDT&interval=1h&startTime=${tMin - 130 * H}&endTime=${tMax}&limit=1500`),
      getJson(`/fapi/v1/klines?symbol=BTCUSDT&interval=4h&startTime=${tMin - 130 * 4 * H}&endTime=${tMax}&limit=1500`),
    ]);
    const k1 = toK(r1), k4 = toK(r4);
    if (!k1.length || !k4.length) return json({ ok: false, error: "Binance BTC history unavailable; try again" }, 502);

    const symbols = [...new Set(trades.map((x) => x.symbol))];
    const funding = new Map<string, Array<{ t: number; r: number }>>();
    for (let i = 0; i < symbols.length; i += 10) {
      await Promise.all(symbols.slice(i, i + 10).map(async (s) => {
        const rows = await getJson(`/fapi/v1/fundingRate?symbol=${s}&startTime=${tMin - 9 * H}&endTime=${tMax}&limit=1000`);
        if (Array.isArray(rows)) funding.set(s, rows.map((x: any) => ({ t: Number(x.fundingTime), r: Number(x.fundingRate) })).filter((x) => Number.isFinite(x.t) && Number.isFinite(x.r)).sort((a, b) => a.t - b.t));
      }));
    }

    type Row = { id: number; symbol: string; direction: string; pnl: number; verdict: string; btc_1h: Trend | null; btc_4h: Trend | null; funding_pct: number | null; flags: string[] };
    const rows: Row[] = trades.map((x) => {
      const b1 = trendAt(k1, x.t), b4 = trendAt(k4, x.t), f = fundingAt(funding.get(x.symbol), x.t);
      let level = 0; const flags: string[] = [];
      if (x.symbol !== "BTCUSDT") {
        const against: Trend = x.direction === "LONG" ? "DOWN" : "UP";
        const n = [b1, b4].filter((v) => v === against).length;
        if (n === 2) { level = 2; flags.push("btc_against_both"); } else if (n === 1) { level = Math.max(level, 1); flags.push("btc_against_one"); }
      }
      if (f !== null) {
        const crowded = x.direction === "LONG" ? f : -f;
        if (crowded >= T.fundingBlock) { level = 2; flags.push("funding_extreme"); } else if (crowded >= T.fundingCaution) { level = Math.max(level, 1); flags.push("funding_crowded"); }
      }
      return { id: x.id, symbol: x.symbol, direction: x.direction, pnl: Number(x.pnl.toFixed(2)), verdict: level === 2 ? "BLOCK_RECOMMENDED" : level === 1 ? "CAUTION" : "ALLOW", btc_1h: b1, btc_4h: b4, funding_pct: f === null ? null : Number((f * 100).toFixed(4)), flags };
    });

    const stat = (list: Row[]) => {
      const wins = list.filter((x) => x.pnl > 0).length, net = list.reduce((s, x) => s + x.pnl, 0);
      return { trades: list.length, wins, losses: list.length - wins, win_rate_pct: list.length ? Number((wins / list.length * 100).toFixed(1)) : null, net_pnl: Number(net.toFixed(2)), avg_pnl: list.length ? Number((net / list.length).toFixed(2)) : null };
    };
    const byVerdict = Object.fromEntries(["ALLOW", "CAUTION", "BLOCK_RECOMMENDED"].map((v) => [v, stat(rows.filter((x) => x.verdict === v))]));
    const byFlag = Object.fromEntries(["btc_against_both", "btc_against_one", "funding_crowded", "funding_extreme"].map((f) => [f, stat(rows.filter((x) => x.flags.includes(f)))]));
    const kept = rows.filter((x) => x.verdict === "ALLOW"), keptNoBlock = rows.filter((x) => x.verdict !== "BLOCK_RECOMMENDED");
    const missing = rows.filter((x) => x.btc_1h === null || x.btc_4h === null || x.funding_pct === null).length;

    return json({
      ok: true, read_only: true, source: "binance_demo_auto_trades (CLOSED, P&L SYNCED)",
      trades_tested: rows.length, trades_with_missing_data: missing,
      baseline_all_trades: stat(rows),
      by_verdict: byVerdict, by_flag: byFlag,
      if_only_ALLOW_traded: stat(kept),
      if_BLOCK_removed: stat(keptNoBlock),
      caveats: [
        "A hint, not proof: results depend on this period's market.",
        "Funding uses the last settled 8h rate at entry time; BTC trend uses only candles closed before entry.",
        "P&L is Binance net realized P&L (after fees); entry time is the trade record creation time.",
        "Removing a trade would also change which later trades could open; this ignores that.",
      ],
      sample_rows: rows.slice(0, 15),
      signals_created: 0, paper_trades_created: 0, real_orders_placed: 0, database_writes: 0,
    });
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
