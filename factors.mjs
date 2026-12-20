/** Market-moving factors from free public sources. Each source fails gracefully (null) without faking numbers. */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

async function getJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json", ...(opts.headers || {}) }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

function marketState(meta, now, alwaysOpen) {
  if (alwaysOpen) return "OPEN_24_7";
  const per = meta?.currentTradingPeriod;
  const s = Math.floor(now / 1000);
  // Yahoo lists weekend windows for FX/futures even when nothing has traded since Friday; a stale last print means closed.
  if (per?.regular && s >= per.regular.start && s < per.regular.end) {
    if (meta?.regularMarketTime && s - meta.regularMarketTime > 30 * 60) return "CLOSED";
    return "REGULAR";
  }
  if (per?.pre && s >= per.pre.start && s < per.pre.end) return "PRE";
  if (per?.post && s >= per.post.start && s < per.post.end) return "POST";
  // Futures/FX: if the last print is within 15 min, treat as trading session
  if (meta?.regularMarketTime && s - meta.regularMarketTime < 900 && meta?.instrumentType !== "EQUITY" && meta?.instrumentType !== "INDEX") return "REGULAR";
  return "CLOSED";
}

const MACRO = [
  { key: "sp500", label: "S&P 500", sym: "%5EGSPC" },
  { key: "nasdaq100", label: "Nasdaq 100", sym: "%5ENDX" },
  { key: "vix", label: "VIX", sym: "%5EVIX" },
  { key: "us10y", label: "US 10Y yield", sym: "%5ETNX" },
  { key: "dxy", label: "Dollar index", sym: "DX-Y.NYB" },
  { key: "gold", label: "Gold", sym: "GC%3DF" },
  { key: "oil", label: "WTI oil", sym: "CL%3DF" },
];

async function yahooQuote(sym, now, alwaysOpen = false) {
  const j = await getJson("https://query1.finance.yahoo.com/v8/finance/chart/" + sym + "?interval=5m&range=1d&includePrePost=true");
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error("empty");
  const m = r.meta || {};
  const price = Number(m.regularMarketPrice);
  const prev = Number(m.chartPreviousClose ?? m.previousClose);
  const state = marketState(m, now, alwaysOpen);
  let lastPx = null;
  let lastTs = null;
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  for (let i = ts.length - 1; i >= 0; i--) if (closes[i] != null) { lastPx = closes[i]; lastTs = ts[i] * 1000; break; }
  const useLast = state !== "REGULAR" && state !== "OPEN_24_7" && lastPx != null;
  const px = useLast ? lastPx : price;
  return {
    price: round(px, px >= 1000 ? 2 : 3),
    changePct: prev > 0 ? round((px / prev - 1) * 100, 2) : null,
    prevClose: round(prev, 3),
    marketState: state,
    asOf: new Date(useLast ? lastTs : Number(m.regularMarketTime) * 1000).toISOString(),
    priceKind: useLast ? "latest extended/last print" : "regular/last",
  };
}

export const CATALYST_FACTORS = [
  { factor: "Fed/Macro", re: /\b(federal reserve|\bfed\b|fomc|powell|rate cut|rate hike|interest rates?|cpi\b|pce\b|inflation|payrolls|jobs report|treasury yields?|recession|gdp)\b/i },
  { factor: "Tech/Earnings", re: /\b(earnings|guidance|revenue|eps|nvidia|nvda|apple|microsoft|meta|alphabet|google|sandisk|tesla|amd|semiconductor|chip stocks?|ai stocks?)\b/i },
  { factor: "Crypto/ETF", re: /\b(bitcoin|btc|ether|ethereum|crypto|etf|stablecoin|coinbase|binance|solana|defi|token)\b/i },
  { factor: "Geopolitics/Energy", re: /\b(tariff|sanction|war|iran|russia|ukraine|china|opec|oil|crude|middle east|geopolit|export ban|shutdown)\b/i },
  { factor: "On-Chain", re: /\b(whale|hack|exploit|drained|bridge|on-?chain|liquidation|unlock|depeg)\b/i },
];

export function tagCatalystFactors(text) {
  return CATALYST_FACTORS.filter((f) => f.re.test(String(text || ""))).map((f) => f.factor);
}

export async function scanMarketFactors({ now, newsItems }) {
  const errors = [];
  const macro = await Promise.all(MACRO.map(async (m) => {
    try { return { key: m.key, label: m.label, ...(await yahooQuote(m.sym, now)) }; }
    catch (e) { errors.push(m.label + ": " + e.message); return { key: m.key, label: m.label, price: null, changePct: null, marketState: "UNAVAILABLE" }; }
  }));
  const crypto = await Promise.all([["BTC", "BTC-USD"], ["ETH", "ETH-USD"], ["SOL", "SOL-USD"]].map(async ([s, sym]) => {
    try { return { symbol: s, ...(await yahooQuote(sym, now, true)) }; }
    catch (e) { errors.push(s + ": " + e.message); return { symbol: s, price: null, changePct: null }; }
  }));

  let fearGreed = null;
  try {
    const j = await getJson("https://api.alternative.me/fng/?limit=2");
    const [a, b] = j.data || [];
    if (a) fearGreed = { value: Number(a.value), label: a.value_classification, previous: b ? Number(b.value) : null, updatedAt: new Date(Number(a.timestamp) * 1000).toISOString() };
  } catch (e) { errors.push("FearGreed: " + e.message); }

  let perps = [];
  try {
    const d = await getJson("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
    const uni = d?.[0]?.universe || [];
    const ctx = d?.[1] || [];
    for (const s of ["BTC", "ETH", "SOL"]) {
      const i = uni.findIndex((u) => u.name === s);
      if (i < 0) continue;
      const c = ctx[i];
      const funding = Number(c.funding);
      const mark = Number(c.markPx);
      const oiUsd = Number(c.openInterest) * mark;
      const chg = Number(c.prevDayPx) > 0 ? (mark / Number(c.prevDayPx) - 1) * 100 : null;
      // funding is hourly on Hyperliquid; annualize for readability
      const apr = funding * 24 * 365 * 100;
      let condition = "balanced";
      if (funding >= 0.00003) condition = "crowded longs";
      else if (funding <= -0.00001) condition = chg != null && chg > 0 ? "short-squeeze risk" : "shorts paying / bearish lean";
      perps.push({ symbol: s, markPx: round(mark, 3), fundingHourlyPct: round(funding * 100, 5), fundingAprPct: round(apr, 2), openInterestUsd: Math.round(oiUsd), change24hPct: round(chg, 2), condition });
    }
  } catch (e) { errors.push("Hyperliquid: " + e.message); }

  const chainTvl = [];
  for (const c of ["Base", "Ethereum", "Solana", "Arbitrum", "BSC"]) {
    try {
      const d = await getJson("https://api.llama.fi/v2/historicalChainTvl/" + c);
      const last = d[d.length - 1];
      const prev = d[d.length - 2];
      chainTvl.push({ chain: c.toLowerCase() === "bsc" ? "bsc" : c.toLowerCase(), name: c, tvlUsd: Math.round(last.tvl), change24hPct: prev?.tvl ? round((last.tvl / prev.tvl - 1) * 100, 2) : null, asOf: new Date(last.date * 1000).toISOString() });
    } catch (e) { errors.push("TVL " + c + ": " + e.message); }
    await sleep(150);
  }

  const catalysts = [];
  const counts = {};
  for (const n of newsItems || []) {
    const text = String(n.title || n.headline || "");
    const factors = tagCatalystFactors(text);
    if (!factors.length) continue;
    for (const f of factors) counts[f] = (counts[f] || 0) + 1;
    catalysts.push({ title: text, factors, url: n.link || n.url || null, source: n.source || null, publishedAt: n.publishedAt || n.ts || null });
  }

  // Regime
  const by = Object.fromEntries(macro.map((m) => [m.key, m]));
  let score = 0;
  const why = [];
  const add = (v, pts, txt) => { if (v == null) return; score += pts; why.push(txt); };
  if (by.sp500?.changePct != null) add(by.sp500.changePct, by.sp500.changePct >= 0.3 ? 1 : by.sp500.changePct <= -0.3 ? -1 : 0, "S&P " + (by.sp500.changePct >= 0 ? "+" : "") + by.sp500.changePct + "%");
  if (by.nasdaq100?.changePct != null) add(by.nasdaq100.changePct, by.nasdaq100.changePct >= 0.4 ? 1 : by.nasdaq100.changePct <= -0.4 ? -1 : 0, "NDX " + (by.nasdaq100.changePct >= 0 ? "+" : "") + by.nasdaq100.changePct + "%");
  if (by.vix?.changePct != null) add(by.vix.changePct, by.vix.changePct <= -3 ? 1 : by.vix.changePct >= 5 ? -1 : 0, "VIX " + by.vix.price + " (" + (by.vix.changePct >= 0 ? "+" : "") + by.vix.changePct + "%)");
  if (by.us10y?.changePct != null && by.us10y.changePct >= 1.5) add(by.us10y.changePct, -1, "10Y yield rising " + by.us10y.changePct + "%");
  if (by.dxy?.changePct != null && by.dxy.changePct >= 0.4) add(by.dxy.changePct, -1, "Dollar +" + by.dxy.changePct + "%");
  const btc = crypto.find((c) => c.symbol === "BTC");
  if (btc?.changePct != null) add(btc.changePct, btc.changePct >= 1.5 ? 1 : btc.changePct <= -1.5 ? -1 : 0, "BTC " + (btc.changePct >= 0 ? "+" : "") + btc.changePct + "%");
  if (fearGreed) { if (fearGreed.value <= 25) why.push("Fear & Greed " + fearGreed.value + " (" + fearGreed.label + ")"); else if (fearGreed.value >= 75) why.push("Fear & Greed " + fearGreed.value + " (" + fearGreed.label + ")"); }
  const squeeze = perps.filter((p) => p.condition === "short-squeeze risk");
  const crowded = perps.filter((p) => p.condition === "crowded longs");
  let regime = score >= 2 ? "Risk-On" : score <= -2 ? "Risk-Off" : "Neutral / Chop";
  if (squeeze.length && regime !== "Risk-Off") { regime = "Squeeze Watch"; why.push(squeeze.map((p) => p.symbol).join("/") + " negative funding while price rises"); }
  if (crowded.length) why.push(crowded.map((p) => p.symbol).join("/") + " crowded longs (positive funding)");
  if (fearGreed && fearGreed.value <= 20 && regime === "Risk-On") why.push("but sentiment still extreme fear");

  const out = {
    updatedAt: new Date(now).toISOString(),
    regime: { label: regime, score, reasons: why },
    macro,
    crypto,
    fearGreed,
    perps,
    chainTvl,
    catalysts: catalysts.slice(0, 12),
    catalystCounts: counts,
    unavailable: errors,
  };
  console.log("[FACTORS] regime=" + regime + " score=" + score + " macro=" + macro.filter((m) => m.price != null).length + "/7 fng=" + (fearGreed?.value ?? "n/a") + " perps=" + perps.length + " tvl=" + chainTvl.length + " catalysts=" + catalysts.length + (errors.length ? " errors=" + errors.join("; ") : ""));
  return out;
}
