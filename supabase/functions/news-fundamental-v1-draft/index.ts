const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-dashboard-pin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function tag(block: string, name: string): string {
  const re = new RegExp("<" + name + "(?:\s[^>]*)?>([\s\S]*?)</" + name + ">", "i");
  return decodeXml(block.match(re)?.[1] ?? "");
}

type Feed = { key: string; name: string; url: string; topics: string[] };
const FEEDS: Feed[] = [
  { key: "bls_cpi", name: "U.S. BLS — Consumer Price Index", url: "https://www.bls.gov/feed/cpi.rss", topics: ["CPI", "inflation"] },
  { key: "bls_ppi", name: "U.S. BLS — Producer Price Index", url: "https://www.bls.gov/feed/ppi.rss", topics: ["PPI", "inflation", "producer prices"] },
  { key: "fed_monetary", name: "Federal Reserve — Monetary Policy", url: "https://www.federalreserve.gov/feeds/press_monetary.xml", topics: ["Federal Reserve", "FOMC", "interest rates", "liquidity"] },
  { key: "bea", name: "U.S. BEA — Economic Releases", url: "https://apps.bea.gov/rss/rss.xml", topics: ["GDP", "PCE", "consumer spending", "economic growth"] },
];

function classify(title: string, description: string, feed: Feed) {
  const text = (title + " " + description).toLowerCase();
  const topics = [...feed.topics];
  if (/consumer price|\bcpi\b/.test(text) && !topics.includes("CPI")) topics.push("CPI");
  if (/producer price|\bppi\b/.test(text) && !topics.includes("PPI")) topics.push("PPI");
  if (/employment|unemployment|payroll|jobless|job openings|wages/.test(text)) topics.push("employment");
  if (/fomc|federal reserve|interest rate|monetary policy|fed funds/.test(text)) topics.push("rates");
  if (/gross domestic product|\bgdp\b|personal consumption expenditures|\bpce\b/.test(text)) topics.push("growth / PCE");
  const uniqueTopics = [...new Set(topics)];

  let context = "Macro context only: monitor BTC, ETH and the wider crypto market. No directional trade signal.";
  if (uniqueTopics.some(x => ["CPI", "PPI", "inflation", "producer prices"].includes(x))) {
    context = "Inflation data can change expectations for U.S. rates and the dollar, affecting BTC, ETH and altcoins. Compare the release with consensus and the market reaction before drawing a direction.";
  } else if (uniqueTopics.some(x => ["rates", "Federal Reserve", "FOMC", "interest rates", "liquidity"].includes(x))) {
    context = "Federal Reserve policy can affect dollar liquidity and risk appetite across crypto. Check the statement, rate decision and BTC/ETH reaction; headline alone is not a trade signal.";
  } else if (uniqueTopics.some(x => ["GDP", "PCE", "growth / PCE", "consumer spending", "economic growth"].includes(x))) {
    context = "Growth and PCE information can alter the expected rate path. Compare the actual release with consensus and check the live crypto response.";
  } else if (uniqueTopics.includes("employment")) {
    context = "Employment data can shift rate expectations. Check actual versus consensus, wage details and the BTC/ETH reaction before deciding.";
  }

  return {
    topics: uniqueTopics,
    affected_assets: ["BTC", "ETH", "USDT-M altcoins"],
    rule_result: "MONITOR",
    context,
    forecast: null,
    actual: null,
    previous: null,
    trade_signal: "NONE",
    confidence: "NOT SCORED — consensus and price reaction are not included in this feed",
  };
}


let CPI_CACHE: { fetched_at: string; indicators: unknown[] } | null = null;
let CPI_CACHE_MS = 0;

async function fetchCpiMetrics() {
  if (CPI_CACHE && Date.now() - CPI_CACHE_MS < 6 * 60 * 60 * 1000) return CPI_CACHE;
  const year = new Date().getUTCFullYear();
  const ids = ["CUUR0000SA0", "CUSR0000SA0", "CUUR0000SA0L1E", "CUSR0000SA0L1E"];
  const response = await fetch("https://api.bls.gov/publicAPI/v1/timeseries/data/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seriesid: ids, startyear: String(year - 3), endyear: String(year) }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("BLS_API_HTTP_" + response.status);
  const payload = await response.json();
  if (payload.status !== "REQUEST_SUCCEEDED") throw new Error("BLS_API_" + String(payload.message?.join("; ") ?? "request_failed"));
  const series = payload.Results?.series ?? [];
  const get = (id: string) => {
    const raw = series.find((x: any) => x.seriesID === id)?.data ?? [];
    return raw.filter((x: any) => /^M(0[1-9]|1[0-2])$/.test(x.period) && Number.isFinite(Number(x.value)))
      .map((x: any) => ({ date: x.year + "-" + x.period.slice(1), label: x.periodName + " " + x.year, value: Number(x.value) }))
      .sort((a: any, b: any) => a.date.localeCompare(b.date));
  };
  const calc = (name: string, unadjustedId: string, adjustedId: string) => {
    const annual = get(unadjustedId), monthly = get(adjustedId);
    const latest = annual.at(-1), yearAgo = annual.at(-13), previous = annual.at(-2), previousYearAgo = annual.at(-14);
    const saLatest = monthly.at(-1), saPrevious = monthly.at(-2);
    const pct = (a: number, b: number) => b > 0 ? Number(((a / b - 1) * 100).toFixed(3)) : null;
    const actualYoy = latest && yearAgo ? pct(latest.value, yearAgo.value) : null;
    const previousYoy = previous && previousYearAgo ? pct(previous.value, previousYearAgo.value) : null;
    const mom = saLatest && saPrevious ? pct(saLatest.value, saPrevious.value) : null;
    const trend = actualYoy == null || previousYoy == null ? "INSUFFICIENT_DATA" :
      actualYoy - previousYoy > 0.05 ? "INFLATION_ACCELERATING" :
      actualYoy - previousYoy < -0.05 ? "INFLATION_COOLING" : "BROADLY_STABLE";
    const ruleAnalysis = trend === "INFLATION_ACCELERATING"
      ? "Year-over-year inflation increased versus the previous month. This may delay expectations for rate cuts; monitor U.S. yields, the dollar and BTC/ETH response. Not a SHORT signal."
      : trend === "INFLATION_COOLING"
      ? "Year-over-year inflation eased versus the previous month. This may support expectations for rate cuts; monitor U.S. yields, the dollar and BTC/ETH response. Not a LONG signal."
      : trend === "BROADLY_STABLE"
      ? "Year-over-year inflation is broadly unchanged versus the previous month. Check the full release and market reaction; no directional signal."
      : "Not enough published monthly values to calculate the trend.";
    return {
      indicator: name,
      period: latest?.label ?? null,
      actual_yoy_pct: actualYoy,
      previous_yoy_pct: previousYoy,
      actual_mom_sa_pct: mom,
      trend,
      rule_analysis: ruleAnalysis,
      source: "U.S. Bureau of Labor Statistics Public Data API v1",
      series_ids: [unadjustedId, adjustedId],
      forecast_pct: null,
      forecast_source: null,
      note: "Actual changes calculated from published index values. Consensus forecast is not supplied by BLS."
    };
  };
  const result = {
    fetched_at: new Date().toISOString(),
    indicators: [
      calc("Headline CPI", "CUUR0000SA0", "CUSR0000SA0"),
      calc("Core CPI (excluding food and energy)", "CUUR0000SA0L1E", "CUSR0000SA0L1E")
    ]
  };
  CPI_CACHE = result;
  CPI_CACHE_MS = Date.now();
  return result;
}

async function readFeed(feed: Feed) {
  const response = await fetch(feed.url, {
    headers: { "Accept": "application/rss+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(9000),
  });
  if (!response.ok) throw new Error(feed.key + "_http_" + response.status);
  const xml = await response.text();
  if (xml.length > 1_500_000) throw new Error(feed.key + "_feed_too_large");
  const blocks = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) ?? [];
  const entries = blocks.slice(0, 12).map(block => {
    const title = tag(block, "title");
    const link = tag(block, "link") || (block.match(/<link[^>]*href=["']([^"']+)/i)?.[1] ?? "");
    const description = tag(block, "description") || tag(block, "summary");
    const pubDate = tag(block, "pubDate") || tag(block, "dc:date");
    const parsed = pubDate ? Date.parse(pubDate) : NaN;
    return {
      id: link || title,
      title,
      description: description.slice(0, 600),
      url: link,
      published_at: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null,
      source: feed.name,
      source_key: feed.key,
      ...classify(title, description, feed),
    };
  }).filter(x => x.title && x.url);
  return { source: feed.name, source_key: feed.key, url: feed.url, ok: true, count: entries.length, entries };
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const expectedPin = Deno.env.get("DASHBOARD_PIN") ?? "";
  const suppliedPin = request.headers.get("x-dashboard-pin") ?? "";
  if (expectedPin.length < 8 || suppliedPin.length !== expectedPin.length) {
    return json({ ok: false, error: "unauthorized_dashboard_request" }, 401);
  }
  let mismatch = 0;
  for (let i = 0; i < expectedPin.length; i++) mismatch |= expectedPin.charCodeAt(i) ^ suppliedPin.charCodeAt(i);
  if (mismatch !== 0) return json({ ok: false, error: "unauthorized_dashboard_request" }, 401);

  try {
    const [settled, cpiResult]: [PromiseSettledResult<any>[], any] = await Promise.all([Promise.allSettled(FEEDS.map(readFeed)), fetchCpiMetrics().then(value => ({ok:true, value})).catch(error => ({ok:false, error:String(error?.message ?? error)}))]);
    const sources = settled.map((result, index) =>
      result.status === "fulfilled"
        ? result.value
        : { source: FEEDS[index].name, source_key: FEEDS[index].key, url: FEEDS[index].url, ok: false, count: 0, error: String(result.reason?.message ?? result.reason) }
    );
    const entries = sources.flatMap(source => source.ok ? source.entries : [])
      .sort((a, b) => (Date.parse(b.published_at ?? "") || 0) - (Date.parse(a.published_at ?? "") || 0))
      .slice(0, 30);
    const successful = sources.filter(source => source.ok).length;
    return json({
      ok: successful > 0,
      mode: "rule_based_no_ai",
      read_only: true,
      database_writes: 0,
      real_orders_placed: 0,
      fetched_at: new Date().toISOString(),
      refresh_recommendation_minutes: 15,
      sources,
      entries,
      limitations: [
        "Official RSS feeds provide releases and headlines, not a reliable market-consensus forecast for every indicator.",
        "Actual, forecast and previous values remain null unless a structured official value is available; no values are invented.",
        "Impact notes are deterministic context rules, not AI summaries or buy/sell recommendations.",
        "No article body is interpreted. Open the original source for the complete release."
      ]
    }, successful > 0 ? 200 : 503);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
