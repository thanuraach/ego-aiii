// math-market-context · READ-ONLY advisory function (new, isolated).
// It reads only public Binance Futures data. It does NOT touch any table, signal,
// paper trade, order, or existing function. Nothing calls it yet.
// Purpose: BTC trend filter + funding rate + open-interest context for a symbol/side,
// so the value of these filters can be tested BEFORE wiring them into the engine.
// Every data failure is reported in `data_unavailable` and never blocks (fail-open advisory).

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
  "access-control-max-age": "86400",
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { ...CORS, "content-type": "application/json" } });

const FAPI = "https://fapi.binance.com";
// Thresholds (funding is a fraction per 8h: 0.0005 = 0.05%). Tune after backtesting.
const T = { fundingCaution: 0.0005, fundingBlock: 0.0010 } as const;

async function getJson(path: string): Promise<any | null> {
  try {
    const r = await fetch(FAPI + path, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

function ema(values: number[], period: number): number[] {
  if (values.length < period) return [];
  const alpha = 2 / (period + 1);
  let v = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out: number[] = Array(period - 1).fill(Number.NaN);
  out.push(v);
  for (let i = period; i < values.length; i++) {
    v = values[i] * alpha + v * (1 - alpha);
    out.push(v);
  }
  return out;
}

type Trend = "UP" | "DOWN" | "NEUTRAL";
interface BtcTrend { interval: string; trend: Trend; close: number; ema20: number; ema50: number }

async function btcTrend(interval: "1h" | "4h"): Promise<BtcTrend | null> {
  const rows = await getJson(`/fapi/v1/klines?symbol=BTCUSDT&interval=${interval}&limit=120`);
  if (!Array.isArray(rows) || rows.length < 60) return null;
  // Drop the last row: it is the still-forming candle. Closed candles only.
  const closes = rows.slice(0, -1).map((k: any[]) => Number(k[4])).filter(Number.isFinite);
  const e20 = ema(closes, 20), e50 = ema(closes, 50);
  const i = closes.length - 1;
  if (e20.length !== closes.length || e50.length !== closes.length || !Number.isFinite(e50[i]) || i < 4) return null;
  const slopeUp = e20[i] > e20[i - 3], slopeDown = e20[i] < e20[i - 3];
  const trend: Trend =
    closes[i] > e20[i] && e20[i] > e50[i] && slopeUp ? "UP" :
    closes[i] < e20[i] && e20[i] < e50[i] && slopeDown ? "DOWN" : "NEUTRAL";
  return { interval, trend, close: closes[i], ema20: Number(e20[i].toFixed(2)), ema50: Number(e50[i].toFixed(2)) };
}

function assess(symbol: string, side: "LONG" | "SHORT", b1: BtcTrend | null, b4: BtcTrend | null, funding: number | null) {
  let level = 0; // 0 allow, 1 caution, 2 block recommended
  const reasons: string[] = [];
  if (symbol !== "BTCUSDT") {
    const against: Trend = side === "LONG" ? "DOWN" : "UP";
    const n = [b1, b4].filter((x) => x?.trend === against).length;
    if (n === 2) { level = 2; reasons.push(`BTC is ${against} on both 1h and 4h; trading ${side} against it is not recommended.`); }
    else if (n === 1) { level = Math.max(level, 1); reasons.push(`BTC is ${against} on one of 1h/4h; ${side} faces a BTC headwind.`); }
  }
  if (funding !== null) {
    const crowded = side === "LONG" ? funding : -funding;
    if (crowded >= T.fundingBlock) { level = 2; reasons.push(`Funding ${(funding * 100).toFixed(3)}% per 8h shows an extremely crowded ${side} side.`); }
    else if (crowded >= T.fundingCaution) { level = Math.max(level, 1); reasons.push(`Funding ${(funding * 100).toFixed(3)}% per 8h shows a crowded ${side} side.`); }
  }
  if (!reasons.length) reasons.push("No BTC-trend or funding objection found.");
  return { verdict: level === 2 ? "BLOCK_RECOMMENDED" : level === 1 ? "CAUTION" : "ALLOW", reasons };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  try {
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    const symbol = String(body.symbol ?? "").toUpperCase();
    const side = body.side === undefined ? null : String(body.side).toUpperCase();
    if (!/^[A-Z0-9]{1,20}USDT$/.test(symbol) || (side !== null && side !== "LONG" && side !== "SHORT")) {
      return json({ ok: false, error: "A valid USDT symbol and optional side (LONG/SHORT) are required" }, 400);
    }

    const [b1, b4, prem, oiHist] = await Promise.all([
      btcTrend("1h"),
      btcTrend("4h"),
      getJson(`/fapi/v1/premiumIndex?symbol=${symbol}`),
      getJson(`/futures/data/openInterestHist?symbol=${symbol}&period=1h&limit=6`),
    ]);

    const unavailable: string[] = [];
    if (!b1) unavailable.push("btc_trend_1h");
    if (!b4) unavailable.push("btc_trend_4h");
    const fundingRaw = prem ? Number(prem.lastFundingRate) : NaN;
    const funding = Number.isFinite(fundingRaw) ? fundingRaw : null;
    if (funding === null) unavailable.push("funding_rate");

    let oiChangePct: number | null = null;
    if (Array.isArray(oiHist) && oiHist.length >= 2) {
      const first = Number(oiHist[0].sumOpenInterest), last = Number(oiHist[oiHist.length - 1].sumOpenInterest);
      if (Number.isFinite(first) && first > 0 && Number.isFinite(last)) oiChangePct = Number(((last - first) / first * 100).toFixed(2));
    }
    if (oiChangePct === null) unavailable.push("open_interest");

    const result = side ? assess(symbol, side as "LONG" | "SHORT", b1, b4, funding) : { verdict: null, reasons: ["No side supplied; context only."] };
    return json({
      ok: true, advisory_only: true, symbol, side,
      verdict: result.verdict, reasons: result.reasons,
      btc: { h1: b1, h4: b4 },
      funding: { rate_per_8h: funding, percent: funding === null ? null : Number((funding * 100).toFixed(4)), caution_at: T.fundingCaution, block_at: T.fundingBlock },
      open_interest: { change_pct_last_5h: oiChangePct, note: "Report only; not used in the verdict." },
      data_unavailable: unavailable,
      signals_created: 0, paper_trades_created: 0, real_orders_placed: 0, database_writes: 0,
    });
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
