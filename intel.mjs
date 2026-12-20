/**
 * Real Base trades, cross-DEX & tokenized-stock spreads, and predictive
 * order-flow signals. Zero dependencies. Every value comes from live public
 * GeckoTerminal / DexScreener / Yahoo Finance / Base RPC data; pools that are
 * stale, illiquid, or mispriced are excluded so dead pools never create arbs.
 */

const GT = "https://api.geckoterminal.com/api/v2/networks/base";
const GT_HEADERS = { Accept: "application/json;version=20230302" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDBC = "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca";
const WETH = "0x4200000000000000000000000000000000000006";
const CBBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
const STABLES = new Set([USDC, USDBC]);

export const ARB_TOKENS = [
  { symbol: "WETH", token: WETH },
  { symbol: "cbBTC", token: CBBTC },
  { symbol: "AERO", token: "0x940181a94a35a4569e4529a3cdfb74e38fd98631" },
  { symbol: "MORPHO", token: "0xbaa5cc21fd487b8fcc2f632f3f4e8d37262a0842" },
  { symbol: "VIRTUAL", token: "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b" },
  { symbol: "PENDLE", token: "0xa99f6e6785da0f5d6fb42495fe424bce029eeb3e" },
];

export const STOCK_TOKENS = [
  { symbol: "NVDAc", underlying: "NVDA", token: "0xb20000000000000000000078ee7ce2fe4908108c", pool: "0xf668e21993f0acd7ab00bb1cfbaed0df28a3c8ec" },
  { symbol: "METAc", underlying: "META", token: "0xb2000000000000000000008bc8786b856e61707c", pool: "0xd072410fa13d242e1d53721bcf7af02e3455dc96" },
  { symbol: "GOOGLc", underlying: "GOOGL", token: "0xb2000000000000000000002d0ba3164cc74f58b7", pool: "0x16c70f04c3080a127486cdF5a4c33c066bbf47c3".toLowerCase() },
  { symbol: "SNDKc", underlying: "SNDK", token: "0xb200000000000000000000397293cb8cda9a10c5", pool: "0x2836e062a3fe75943a7f4a552e2365b98e414e75" },
  { symbol: "SPCXc", underlying: "SPCX", token: "0xb2000000000000000000007b9fcbd005511acbd5", pool: "0x880db7dda4407d99508574e680d067d1164b3cfe" },
  { symbol: "AAPLc", underlying: "AAPL", token: "0xb200000000000000000000c2e324d24d7eecd1fb", pool: "0xf5fcb9cdafcE67d50afef298f88e709d2b946ba6".toLowerCase() },
  { symbol: "MSFTc", underlying: "MSFT", token: "0xb200000000000000000000ab99cfa739e253872b", pool: "0x2740c0faab738f6e346e545fde02aef9b1a01ee7" },
];

const DEX_NAMES = {
  "uniswap-v3-base": "Uniswap v3",
  "uniswap-v4-base": "Uniswap v4",
  "uniswap-v2-base": "Uniswap v2",
  "aero-slipstream-base": "Aerodrome Slipstream",
  "aerodrome-slipstream-2": "Aerodrome Slipstream",
  "aerodrome-slipstream-3": "Aerodrome Slipstream",
  "aerodrome-base": "Aerodrome",
  "pancakeswap-v3-base": "PancakeSwap v3",
  "pancakeswap_v3_base": "PancakeSwap v3",
  "baseswap": "BaseSwap",
  "curve-base": "Curve",
  "balancer-v2-base": "Balancer",
};
const titleDex = (n) => String(n || "").replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace("V2", "v2").replace("V3", "v3").replace("V4", "v4");
const dexName = (id) => DEX_NAMES[id] || String(id || "DEX").replace(/-base$/, "").replace(/[-_]/g, " ");

const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : null);
const txUrl = (h) => (h ? "https://basescan.org/tx/" + h : null);
const poolUrl = (p) => (p ? "https://www.geckoterminal.com/base/pools/" + p : null);

/** Process-wide serial GeckoTerminal getter with spacing, 429 backoff, response cache and call counter. */
const GT_STATE = { last: 0, calls: 0, r429: 0, cache: new Map(), spacing: 2100 };
export async function gtGet(path) {
  if (GT_STATE.cache.has(path)) return GT_STATE.cache.get(path);
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = GT_STATE.last + GT_STATE.spacing - Date.now();
    if (wait > 0) await sleep(wait);
    GT_STATE.last = Date.now();
    GT_STATE.calls++;
    const res = await fetch("https://api.geckoterminal.com/api/v2" + path, { headers: GT_HEADERS, signal: AbortSignal.timeout(15000) });
    if (res.status === 429) {
      GT_STATE.r429++;
      GT_STATE.spacing = Math.min(3000, GT_STATE.spacing + 500);
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error("GT HTTP " + res.status + " " + path);
    const j = await res.json();
    GT_STATE.cache.set(path, j);
    return j;
  }
  throw new Error("GT 429 " + path);
}
export const gtStats = () => ({ calls: GT_STATE.calls, rateLimited: GT_STATE.r429 });
function makeGtGetter() {
  return (path) => gtGet("/networks/base" + path);
}

function parseFeePct(name, dexId) {
  const m = String(name || "").match(/(\d+(?:\.\d+)?)\s*%/);
  if (m) return Number(m[1]);
  const d = String(dexId || "");
  if (d.includes("aerodrome-base") || d === "baseswap" || d.includes("uniswap-v2")) return 0.3;
  return 0.3; // conservative default when the tier is unknown
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function poolLastTradeMs(gt, pool, cache) {
  if (cache.has(pool)) return cache.get(pool);
  let ts = null;
  let last = null;
  try {
    const d = await gt("/pools/" + pool + "/trades");
    const rows = (d?.data || []).map((t) => t?.attributes).filter((a) => a && !a.is_anomalous);
    const times = rows.map((a) => Date.parse(a.block_timestamp || "")).filter(Number.isFinite);
    ts = times.length ? Math.max(...times) : 0;
    last = rows[0] || null;
  } catch {
    ts = null;
  }
  cache.set(pool, { ts, last });
  return cache.get(pool);
}

/* ------------------------------------------------------------------ */
/* Trades                                                              */
/* ------------------------------------------------------------------ */

async function collectPoolTrades({ gt, pools, whales, now, minUsd }) {
  const out = [];
  const whaleByAddr = new Map(whales.map((w) => [w.address.toLowerCase(), w]));
  let ok = 0;
  for (const p of pools) {
    try {
      const d = await gt("/pools/" + p.pool.toLowerCase() + "/trades");
      ok++;
      for (const t of d?.data || []) {
        const a = t?.attributes;
        if (!a || a.is_anomalous) continue;
        const usd = Number(a.volume_in_usd || 0);
        if (usd < minUsd) continue;
        const ts = Date.parse(a.block_timestamp || "");
        if (!Number.isFinite(ts)) continue;
        const tok = p.token.toLowerCase();
        const from = String(a.from_token_address || "").toLowerCase();
        const to = String(a.to_token_address || "").toLowerCase();
        let side;
        let price;
        if (to === tok) {
          side = "BUY";
          price = Number(a.price_to_in_usd);
        } else if (from === tok) {
          side = "SELL";
          price = Number(a.price_from_in_usd);
        } else continue;
        const maker = String(a.tx_from_address || "").toLowerCase() || null;
        const whale = maker ? whaleByAddr.get(maker) : null;
        out.push({
          chain: "base",
          token: p.symbol,
          side,
          usd: Math.round(usd),
          price: round(price, price >= 100 ? 2 : 6),
          dex: p.dex || null,
          pool: p.pool.toLowerCase(),
          poolUrl: poolUrl(p.pool.toLowerCase()),
          maker,
          makerShort: short(maker),
          isTrackedWhale: Boolean(whale),
          whaleLabel: whale ? whale.label : null,
          timestamp: new Date(ts).toISOString(),
          ageMinutes: Math.max(0, Math.round((now - ts) / 60000)),
          txHash: String(a.tx_hash || "").toLowerCase(),
          txUrl: txUrl(String(a.tx_hash || "").toLowerCase()),
          source: "geckoterminal",
        });
      }
    } catch (err) {
      console.warn("[TRADES] " + p.symbol + " pool trades failed: " + err.message);
    }
  }
  return { trades: out, poolsOk: ok };
}

/** Tracked-whale ERC-20 swaps in the last ~25m via Base RPC (both directions), valued with live DexScreener prices. */
async function collectWhaleSwaps({ whales, rpcLogs, dexPrices, decimals, now }) {
  const out = [];
  for (const e of rpcLogs) {
    const price = dexPrices.get(e.tokenAddr);
    if (!price) continue;
    const dec = decimals.get(e.tokenAddr) ?? 18;
    const amount = Number(e.rawAmount) / 10 ** dec;
    const usd = amount * price.priceUsd;
    if (!(usd >= 5000)) continue;
    out.push({
      token: price.symbol,
      side: e.side,
      usd: Math.round(usd),
      price: round(price.priceUsd, price.priceUsd >= 100 ? 2 : 6),
      dex: e.swapLike ? "DEX swap (RPC)" : "wallet transfer (RPC)",
      pool: price.pool || null,
      poolUrl: poolUrl(price.pool),
      maker: e.whale.address.toLowerCase(),
      makerShort: short(e.whale.address.toLowerCase()),
      isTrackedWhale: true,
      whaleLabel: e.whale.label,
      timestamp: new Date(now - e.ageMinutes * 60000).toISOString(),
      ageMinutes: e.ageMinutes,
      txHash: e.txHash,
      txUrl: txUrl(e.txHash),
      source: "base-rpc",
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Cross-DEX arbs                                                      */
/* ------------------------------------------------------------------ */

async function scanCrossDexArbs({ gt, now, lastTradeCache }) {
  const results = [];
  for (const cfg of ARB_TOKENS) {
    const tok = cfg.token.toLowerCase();
    let pools = [];
    try {
      const d = await gt("/tokens/" + tok + "/pools?page=1");
      pools = Array.isArray(d?.data) ? d.data : [];
    } catch (err) {
      console.warn("[ARB] pools failed for " + cfg.symbol + ": " + err.message);
      continue;
    }
    const allowedQuote = tok === WETH ? new Set([USDC, USDBC]) : new Set([USDC, USDBC, WETH, CBBTC]);
    const cands = [];
    for (const p of pools) {
      const a = p?.attributes;
      if (!a) continue;
      const base = String(p?.relationships?.base_token?.data?.id || "").replace(/^base_/i, "").toLowerCase();
      const quote = String(p?.relationships?.quote_token?.data?.id || "").replace(/^base_/i, "").toLowerCase();
      const dexId = String(p?.relationships?.dex?.data?.id || "");
      let price = null;
      let counter = null;
      if (base === tok) {
        price = Number(a.base_token_price_usd);
        counter = quote;
      } else if (quote === tok) {
        price = Number(a.quote_token_price_usd);
        counter = base;
      }
      if (!price || !(price > 0)) continue;
      if (!allowedQuote.has(counter)) continue; // only pools vs USDC/WETH/cbBTC majors
      if (dexId === "curve-base" && String(a.name || "").split("/").length > 2) continue;
      const liq = Number(a.reserve_in_usd || 0);
      if (liq < 100000 || liq > 500000000) continue; // min $100k; drop absurd spoofed reserves
      const m5 = a.transactions?.m5 || {};
      const m5n = Number(m5.buys || 0) + Number(m5.sells || 0);
      cands.push({
        pool: String(a.address || "").toLowerCase(),
        name: a.name,
        dexId,
        dex: titleDex(dexName(dexId)),
        price,
        liq,
        feePct: parseFeePct(a.name, dexId),
        m5n,
        vol24h: Number(a.volume_usd?.h24 || 0),
      });
    }
    // Recency: m5 trades prove activity; otherwise verify the pool's last trade is <= 30 min old.
    const fresh = [];
    for (const c of cands) {
      let lastMs = null;
      if (c.m5n > 0) {
        lastMs = now;
      } else {
        const lt = await poolLastTradeMs(gt, c.pool, lastTradeCache);
        lastMs = lt.ts;
      }
      c.lastTradeAgeMin = lastMs ? Math.max(0, Math.round((now - lastMs) / 60000)) : null;
      c.recent = Boolean(lastMs) && now - lastMs <= 30 * 60000;
      if (c.recent) fresh.push(c);
    }
    const med = median(fresh.map((c) => c.price));
    const sane = med ? fresh.filter((c) => Math.abs(c.price / med - 1) <= 0.02) : [];
    const rejectedOutliers = fresh.length - sane.length;
    if (sane.length < 2) {
      results.push({
        chain: "base",
        type: "cross_dex",
        token: cfg.symbol,
        poolsCompared: sane.length,
        staleOrExcluded: cands.length - sane.length,
        note: "Fewer than 2 liquid, recently traded pools; no spread computed",
        actionable: false,
      });
      continue;
    }
    const low = sane.reduce((x, y) => (y.price < x.price ? y : x));
    const high = sane.reduce((x, y) => (y.price > x.price ? y : x));
    const gross = (high.price / low.price - 1) * 100;
    const fees = low.feePct + high.feePct;
    const net = gross - fees;
    results.push({
      chain: "base",
      type: "cross_dex",
      token: cfg.symbol,
      buyDex: low.dex,
      buyPool: low.pool,
      buyPoolName: low.name,
      buyPrice: round(low.price, low.price >= 100 ? 2 : 6),
      buyFeePct: low.feePct,
      buyLiquidityUsd: Math.round(low.liq),
      sellDex: high.dex,
      sellPool: high.pool,
      sellPoolName: high.name,
      sellPrice: round(high.price, high.price >= 100 ? 2 : 6),
      sellFeePct: high.feePct,
      sellLiquidityUsd: Math.round(high.liq),
      grossSpreadPct: round(gross, 3),
      estFeePct: round(fees, 3),
      netSpreadPct: round(net, 3),
      poolsCompared: sane.length,
      staleOrExcluded: cands.length - fresh.length,
      outliersExcluded: rejectedOutliers,
      route: low.pool === high.pool ? "no spread (single price)" : low.dex + " (" + low.name + ") -> " + high.dex + " (" + high.name + ")",
      url: poolUrl(low.pool),
      actionable: net >= 0.25,
      note: "Pool mid-price spread before price impact and gas; both legs >= $100k liquidity and traded within 30m",
    });
    console.log("[ARB] " + cfg.symbol + ": " + sane.length + " live pools, " + low.dex + " $" + round(low.price, 4) + " -> " + high.dex + " $" + round(high.price, 4) + " gross " + round(gross, 3) + "% net " + round(net, 3) + "%");
  }
  return results;
}


const DS_CHAIN = { base: "base", ethereum: "ethereum", solana: "solana", arbitrum: "arbitrum", bsc: "bsc" };
const DS_DEX = { aerodrome: "Aerodrome", aero: "Aerodrome", uniswap: "Uniswap", pancakeswap: "PancakeSwap", sushiswap: "SushiSwap", orca: "Orca", raydium: "Raydium", meteora: "Meteora", baseswap: "BaseSwap", curve: "Curve", camelot: "Camelot", balancer: "Balancer" };
function dsDexName(p) {
  const base = DS_DEX[p.dexId] || (/^0x[0-9a-fA-F]{40}$/.test(String(p.dexId || "")) ? "DEX " + String(p.dexId).slice(0, 6) + "…" : String(p.dexId || "DEX"));
  const lab = Array.isArray(p.labels) && p.labels.length ? " " + p.labels.join("/") : "";
  return base + lab;
}
function dsFeePct(p) {
  const d = String(p.dexId || "");
  const labels = (p.labels || []).map((l) => String(l).toLowerCase());
  if (d === "uniswap" && labels.includes("v2")) return 0.3;
  if (d === "aerodrome" && !labels.length) return 0.3; // Aerodrome v1 volatile/stable default
  if (d === "baseswap") return 0.25;
  if (d === "pancakewap" || d === "pancakeswap") return labels.includes("v3") ? 0.25 : 0.25;
  if (d === "orca" || d === "raydium" || d === "meteora") return 0.3;
  return 0.3; // conservative when the tier is not exposed
}

/** Cross-DEX spreads from DexScreener token pairs (no GeckoTerminal quota): >= $100k liquidity, traded in last 5m, within 2% of median, major quote assets only. */
export async function crossDexFromDexScreener({ chain, symbol, token, quotes, now }) {
  const tok = token.toLowerCase();
  let pairs = [];
  try {
    const res = await fetch("https://api.dexscreener.com/token-pairs/v1/" + DS_CHAIN[chain] + "/" + token, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error("DexScreener HTTP " + res.status);
    pairs = await res.json();
  } catch (err) {
    console.warn("[ARB] " + chain + " " + symbol + " DexScreener failed: " + err.message);
  }
  const q = new Set(quotes.map((x) => x.toLowerCase()));
  const cands = [];
  for (const p of Array.isArray(pairs) ? pairs : []) {
    const base = String(p?.baseToken?.address || "").toLowerCase();
    const quote = String(p?.quoteToken?.address || "").toLowerCase();
    let price = null;
    let counter = null;
    let csym = "";
    if (base === tok) {
      price = Number(p.priceUsd);
      counter = quote;
      csym = p.quoteToken?.symbol || "";
    } else if (quote === tok) {
      const pn = Number(p.priceNative);
      price = pn > 0 ? Number(p.priceUsd) / pn : null;
      counter = base;
      csym = p.baseToken?.symbol || "";
    }
    if (!price || !(price > 0) || counter === tok) continue;
    if (!q.has(counter)) continue;
    const liq = Number(p.liquidity?.usd || 0);
    if (liq < 100000 || liq > 5e8) continue;
    const m5n = Number(p.txns?.m5?.buys || 0) + Number(p.txns?.m5?.sells || 0);
    if (m5n === 0) continue; // stale-pool guard
    const dex = dsDexName(p);
    cands.push({ pool: String(p.pairAddress || "").toLowerCase(), name: symbol + " / " + csym, dex, price, liq, feePct: dsFeePct(p) });
  }
  const med = median(cands.map((c) => c.price));
  const sane = med ? cands.filter((c) => Math.abs(c.price / med - 1) <= 0.02) : [];
  if (sane.length < 2) {
    return { chain, type: "cross_dex", token: symbol, poolsCompared: sane.length, staleOrExcluded: cands.length - sane.length, note: "Fewer than 2 liquid pools traded in the last 5 minutes; no spread computed", actionable: false };
  }
  const low = sane.reduce((x, y) => (y.price < x.price ? y : x));
  const high = sane.reduce((x, y) => (y.price > x.price ? y : x));
  const gross = (high.price / low.price - 1) * 100;
  const fees = low.feePct + high.feePct;
  const net = gross - fees;
  console.log("[ARB] " + chain + " " + symbol + ": " + sane.length + " live pools, " + low.dex + " $" + round(low.price, 4) + " -> " + high.dex + " $" + round(high.price, 4) + " gross " + round(gross, 3) + "% net " + round(net, 3) + "%");
  return {
    chain, type: "cross_dex", token: symbol,
    buyDex: low.dex, buyPool: low.pool, buyPoolName: low.name, buyPrice: round(low.price, low.price >= 100 ? 2 : 6), buyFeePct: low.feePct, buyLiquidityUsd: Math.round(low.liq),
    sellDex: high.dex, sellPool: high.pool, sellPoolName: high.name, sellPrice: round(high.price, high.price >= 100 ? 2 : 6), sellFeePct: high.feePct, sellLiquidityUsd: Math.round(high.liq),
    grossSpreadPct: round(gross, 3), estFeePct: round(fees, 3), netSpreadPct: round(net, 3),
    poolsCompared: sane.length, staleOrExcluded: (Array.isArray(pairs) ? pairs.length : 0) - sane.length, outliersExcluded: cands.length - sane.length,
    route: low.pool === high.pool ? "no spread (single price)" : low.dex + " (" + low.name + ") -> " + high.dex + " (" + high.name + ")",
    url: chain === "base" ? poolUrl(low.pool) : "https://dexscreener.com/" + chain + "/" + low.pool,
    actionable: net >= 0.25,
    note: "Mid-price spread before price impact and gas; fees estimated conservatively (0.25-0.30% per leg when tier unknown); both legs >= $100k liquidity and traded within 5m",
  };
}

export async function scanBaseCrossDexArbs({ now }) {
  const out = [];
  for (const cfg of ARB_TOKENS) {
    const tok = cfg.token.toLowerCase();
    const quotes = tok === WETH.toLowerCase() ? [USDC, USDBC] : [USDC, USDBC, WETH, CBBTC];
    out.push(await crossDexFromDexScreener({ chain: "base", symbol: cfg.symbol, token: cfg.token, quotes, now }));
    await sleep(250);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Tokenized stock vs equity spot                                      */
/* ------------------------------------------------------------------ */

function usMarketState(meta, now) {
  const per = meta?.currentTradingPeriod;
  const s = Math.floor(now / 1000);
  if (per?.regular && s >= per.regular.start && s < per.regular.end) return "REGULAR";
  if (per?.pre && s >= per.pre.start && s < per.pre.end) return "PRE";
  if (per?.post && s >= per.post.start && s < per.post.end) return "POST";
  return "CLOSED";
}

async function fetchYahoo(symbol) {
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + symbol + "?interval=1m&range=1d&includePrePost=true";
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error("Yahoo HTTP " + res.status);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error("Yahoo empty");
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  let lastTs = null;
  let lastPx = null;
  for (let i = ts.length - 1; i >= 0; i--) {
    if (closes[i] != null && Number.isFinite(closes[i])) {
      lastTs = ts[i] * 1000;
      lastPx = closes[i];
      break;
    }
  }
  return { meta: r.meta || {}, lastTs, lastPx };
}

async function scanStockSpreads({ gt, now, lastTradeCache }) {
  const out = [];
  for (const cfg of STOCK_TOKENS) {
    try {
      const lt = await poolLastTradeMs(gt, cfg.pool, lastTradeCache);
      const dexAgeMin = lt.ts ? Math.round((now - lt.ts) / 60000) : null;
      let dexPrice = null;
      if (lt.last) {
        const a = lt.last;
        dexPrice = String(a.to_token_address).toLowerCase() === cfg.token ? Number(a.price_to_in_usd) : Number(a.price_from_in_usd);
      }
      const y = await fetchYahoo(cfg.underlying);
      const state = usMarketState(y.meta, now);
      const spot = state === "REGULAR" ? Number(y.meta.regularMarketPrice) : (y.lastPx ?? Number(y.meta.regularMarketPrice));
      const spotTs = state === "REGULAR" ? Number(y.meta.regularMarketTime) * 1000 : (y.lastTs ?? Number(y.meta.regularMarketTime) * 1000);
      if (!dexPrice || !spot) throw new Error("missing price");
      // Corporate-action guard: if the token trades at a near-integer multiple of the share
      // price (e.g. SanDisk 8-for-1 split not yet reflected on the token), compare per-share equivalent.
      let shareMultiple = 1;
      const ratio = dexPrice / spot;
      const near = Math.round(ratio);
      if (near >= 2 && Math.abs(ratio / near - 1) <= 0.04) shareMultiple = near;
      const inv = Math.round(1 / ratio);
      if (inv >= 2 && Math.abs((1 / ratio) / inv - 1) <= 0.04) shareMultiple = 1 / inv;
      const dexPerShare = dexPrice / shareMultiple;
      const spread = (dexPerShare / spot - 1) * 100;
      const dexFresh = dexAgeMin != null && dexAgeMin <= 30;
      const live = state === "REGULAR";
      out.push({
        chain: "base",
        type: "stock_vs_spot",
        token: cfg.symbol,
        underlying: cfg.underlying,
        dexPrice: round(dexPrice, 3),
        shareMultiple,
        dexPricePerShare: round(dexPerShare, 3),
        corporateActionNote: shareMultiple !== 1 ? "Token price is ~" + shareMultiple + "x the split-adjusted share price (stock split not reflected on token); spread uses per-share equivalent" : null,
        dexPool: cfg.pool,
        dexLastTradeAgeMin: dexAgeMin,
        spotPrice: round(spot, 3),
        spotPriceAt: spotTs ? new Date(spotTs).toISOString() : null,
        spotPriceKind: live ? "live regular session" : state === "CLOSED" ? "last session close/after-hours print" : "extended-hours print",
        spreadPct: round(spread, 3),
        grossSpreadPct: round(Math.abs(spread), 3),
        marketState: state,
        basis: live ? "live-market spread" : "off-hours basis (US market " + state.toLowerCase() + ")",
        direction: spread > 0 ? cfg.symbol + " above " + cfg.underlying : cfg.symbol + " below " + cfg.underlying,
        dexFresh,
        url: poolUrl(cfg.pool),
        actionable: live && dexFresh && Math.abs(spread) >= 0.5,
      });
      console.log("[STOCK] " + cfg.symbol + " $" + round(dexPrice, 3) + " vs " + cfg.underlying + " $" + round(spot, 3) + " (" + state + ") spread " + round(spread, 3) + "%");
    } catch (err) {
      console.warn("[STOCK] " + cfg.symbol + " failed: " + err.message);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Predictive order-flow signals                                       */
/* ------------------------------------------------------------------ */

async function scanPredictive({ gt, pools, snapshot, newsAlerts, whaleSwaps, now }) {
  const signals = [];
  const snapBy = new Map((snapshot || []).map((s) => [s.symbol, s]));
  for (const p of pools) {
    let rows = [];
    try {
      const d = await gt("/pools/" + p.pool.toLowerCase() + "/trades");
      rows = (d?.data || []).map((t) => t?.attributes).filter((a) => a && !a.is_anomalous);
    } catch (err) {
      console.warn("[PRED] trades failed for " + p.symbol + ": " + err.message);
      continue;
    }
    const tok = p.token.toLowerCase();
    const norm = [];
    for (const a of rows) {
      const ts = Date.parse(a.block_timestamp || "");
      if (!Number.isFinite(ts)) continue;
      const to = String(a.to_token_address || "").toLowerCase();
      const from = String(a.from_token_address || "").toLowerCase();
      if (to !== tok && from !== tok) continue;
      norm.push({ ts, side: to === tok ? "BUY" : "SELL", usd: Number(a.volume_in_usd || 0), maker: String(a.tx_from_address || "").toLowerCase() });
    }
    if (!norm.length) continue;
    const win = (mins) => norm.filter((t) => now - t.ts <= mins * 60000);
    const sum = (arr, side) => arr.filter((t) => t.side === side).reduce((s, t) => s + t.usd, 0);
    const w15 = win(15);
    const w60 = win(60);
    const w5 = win(5);
    const b15 = sum(w15, "BUY");
    const s15 = sum(w15, "SELL");
    const b60 = sum(w60, "BUY");
    const s60 = sum(w60, "SELL");
    const imbalance15 = b15 + s15 > 0 ? ((b15 - s15) / (b15 + s15)) * 100 : 0;
    const imbalance60 = b60 + s60 > 0 ? ((b60 - s60) / (b60 + s60)) * 100 : 0;
    const buys15 = w15.filter((t) => t.side === "BUY").length;
    const sells15 = w15.filter((t) => t.side === "SELL").length;
    const vol15 = b15 + s15;
    const vol60 = b60 + s60;
    const coverageMin = Math.round((now - Math.min(...norm.map((t) => t.ts))) / 60000);
    // Volume acceleration: 15m pace vs 1h average pace (skip if the 300-trade window doesn't cover 60m and 1h volume unknown)
    let accel = null;
    if (coverageMin >= 55 && vol60 > 0) accel = vol15 / (vol60 / 4);
    else if (w5.length && vol15 > 0) accel = null;
    const largeBuys20 = norm.filter((t) => t.side === "BUY" && t.usd >= 5000 && now - t.ts <= 20 * 60000);
    const largeSells20 = norm.filter((t) => t.side === "SELL" && t.usd >= 5000 && now - t.ts <= 20 * 60000);
    const distinctLargeBuyers = new Set(largeBuys20.map((t) => t.maker)).size;
    const whaleBuyers = new Set(whaleSwaps.filter((w) => w.token === p.symbol && w.side === "BUY" && w.ageMinutes <= 20).map((w) => w.maker));
    const snap = snapBy.get(p.symbol) || {};
    const newsHit = (newsAlerts || []).find((n) => {
      const txt = (String(n.title || "") + " " + String(n.description || "")).toLowerCase();
      return (p.newsRe && p.newsRe.test(txt));
    });

    const reasons = [];
    let score = 0;
    let direction = "neutral";
    if (w15.length >= 6 && imbalance15 >= 30) {
      score += imbalance15 >= 55 ? 2 : 1;
      direction = "bullish";
      reasons.push("15m buy flow imbalance +" + Math.round(imbalance15) + "% ($" + Math.round(b15).toLocaleString("en-US") + " buys vs $" + Math.round(s15).toLocaleString("en-US") + " sells, " + buys15 + "B/" + sells15 + "S)");
    } else if (w15.length >= 6 && imbalance15 <= -30) {
      score += imbalance15 <= -55 ? 2 : 1;
      direction = "bearish";
      reasons.push("15m sell flow imbalance " + Math.round(imbalance15) + "% ($" + Math.round(s15).toLocaleString("en-US") + " sells vs $" + Math.round(b15).toLocaleString("en-US") + " buys)");
    }
    if (accel != null && accel >= 1.8 && vol15 >= 20000) {
      score += 1;
      reasons.push("volume accelerating: 15m pace " + round(accel, 1) + "x the 1h average");
    }
    if (distinctLargeBuyers >= 2 && largeBuys20.length > largeSells20.length) {
      score += distinctLargeBuyers >= 3 ? 2 : 1;
      if (direction === "neutral") direction = "bullish";
      reasons.push(distinctLargeBuyers + " distinct large buyers (>= $5k) in 20m" + (whaleBuyers.size ? ", incl. " + whaleBuyers.size + " tracked whale" : ""));
    }
    if (whaleBuyers.size >= 1 && direction !== "bearish") {
      score += 1;
      if (direction === "neutral") direction = "bullish";
      reasons.push("tracked whale bought in last 20m");
    }
    if (newsHit && direction === "bullish" && imbalance15 > 0) {
      score += 1;
      reasons.push("fresh news aligns: " + String(newsHit.title).slice(0, 110));
    }
    if (snap.h1 != null && direction === "bullish" && snap.h1 > 0) reasons.push("price 1h " + (snap.h1 >= 0 ? "+" : "") + snap.h1 + "%");

    if (score === 0 || direction === "neutral") continue;
    const confidence = score >= 4 ? "high" : score >= 2 ? "medium" : "watch";
    signals.push({
      chain: "base",
      token: p.symbol,
      direction,
      confidence,
      score,
      reason: reasons.join("; "),
      flow: {
        imbalance15mPct: round(imbalance15, 1),
        imbalance1hPct: round(imbalance60, 1),
        buyUsd15m: Math.round(b15),
        sellUsd15m: Math.round(s15),
        buys15m: buys15,
        sells15m: sells15,
        volumeAcceleration: accel == null ? null : round(accel, 2),
        distinctLargeBuyers20m: distinctLargeBuyers,
        trackedWhaleBuyers20m: whaleBuyers.size,
        tradeWindowMinutes: coverageMin,
      },
      h1: snap.h1 ?? null,
      url: poolUrl(p.pool.toLowerCase()),
      loopStock: Boolean(p.loopStock),
    });
  }
  const order = { high: 0, medium: 1, watch: 2 };
  signals.sort((a, b) => order[a.confidence] - order[b.confidence] || b.score - a.score);
  return signals;
}

/* ------------------------------------------------------------------ */
/* Orchestrator                                                        */
/* ------------------------------------------------------------------ */

export async function scanTradesArbsPredictive({ whales, snapshot, newsAlerts, now, rpcCall, baseReadRpc }) {
  const gt = makeGtGetter();
  const lastTradeCache = new Map();

  const corePools = [
    { symbol: "cbBTC", token: CBBTC, pool: "0x7aea2e8a3843516afa07293a10ac8e49906dabd1", dex: "Uniswap v3", newsRe: /\b(bitcoin|btc)\b/ },
      { symbol: "WETH", token: WETH, pool: "0x4a7af46bc8abc00048c6c7920a1488daf568366c", dex: "Aerodrome Slipstream", newsRe: /\b(ether|ethereum|eth)\b/ },
    { symbol: "AERO", token: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", pool: "0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d", dex: "Aerodrome", newsRe: /\b(aerodrome|aero)\b/ },
    { symbol: "MORPHO", token: "0xbaa5cc21fd487b8fcc2f632f3f4e8d37262a0842", pool: "0x2f42df4af5312b492e9d7f7b2110d9c7bf2d9e4f", dex: null, newsRe: /\bmorpho\b/ },
    { symbol: "VIRTUAL", token: "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b", pool: "0x9c087eb773291e50cf6c6a90ef0f4500e349b903", dex: null, newsRe: /\bvirtuals?\b/ },
    { symbol: "PENDLE", token: "0xa99f6e6785da0f5d6fb42495fe424bce029eeb3e", pool: "0xf43582278505be181418c6d5a6ec2df479a2f260", dex: null, newsRe: /\bpendle\b/ },
    ...STOCK_TOKENS.map((s) => ({ symbol: s.symbol, token: s.token, pool: s.pool, dex: null, loopStock: ["NVDAc", "SNDKc", "SPCXc", "MSFTc", "AAPLc"].includes(s.symbol), newsRe: new RegExp("\\b(" + s.underlying.toLowerCase() + "|" + { NVDA: "nvidia", META: "meta", GOOGL: "alphabet|google", SNDK: "sandisk", SPCX: "spacex", AAPL: "apple", MSFT: "microsoft" }[s.underlying] + ")\\b") })),
  ];
  // Pool trades >= $10k over the returned window
  const pt = await collectPoolTrades({ gt, pools: corePools, whales, now, minUsd: 10000 });

  // Whale RPC scan (incoming = BUY, outgoing = SELL)
  let whaleSwaps = [];
  try {
    whaleSwaps = await scanWhaleRpc({ whales, rpcCall, baseReadRpc, now });
  } catch (err) {
    console.warn("[TRADES] whale RPC scan failed: " + err.message);
  }

  const byTx = new Map();
  for (const t of [...pt.trades, ...whaleSwaps]) {
    const k = t.txHash + "|" + t.token;
    const prev = byTx.get(k);
    if (!prev) byTx.set(k, t);
    else {
      // merge: prefer GT pool/dex details, keep whale flag
      const merged = prev.source === "geckoterminal" ? { ...prev } : { ...t, ...(prev.source === "base-rpc" ? {} : {}) };
      merged.isTrackedWhale = prev.isTrackedWhale || t.isTrackedWhale;
      merged.whaleLabel = prev.whaleLabel || t.whaleLabel;
      if (t.isTrackedWhale && prev.source === "geckoterminal") merged.maker = prev.maker;
      byTx.set(k, merged);
    }
  }
  const all = [...byTx.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  const trades6h = all.filter((t) => t.ageMinutes <= 360);
  const pool6h = trades6h.filter((t) => t.source !== "base-rpc");
  const whalesRecent = all.filter((t) => t.source === "base-rpc" || t.isTrackedWhale);
  const picked = new Map();
  for (const t of [...whalesRecent, ...pool6h.sort((a, b) => b.usd - a.usd).slice(0, 25)]) picked.set(t.txHash + "|" + t.token + "|" + t.side, t);
  const trades = [...picked.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 30);

  const cross = await scanBaseCrossDexArbs({ now });
  const stocks = await scanStockSpreads({ gt, now, lastTradeCache });
  const arbs = [...cross, ...stocks];

  const predPools = corePools.filter((p, i, arr) => arr.findIndex((q) => q.symbol === p.symbol) === i);
  const predictiveSignals = await scanPredictive({ gt, pools: predPools, snapshot, newsAlerts, whaleSwaps, now });

  console.log("[INTEL] trades=" + trades.length + " (>= $10k pool trades or >= $5k tracked-whale swaps) whaleRpc=" + whaleSwaps.length + " arbs=" + arbs.length + " predictive=" + predictiveSignals.length + " tradePoolsOk=" + pt.poolsOk + "/" + corePools.length);
  return { trades, arbs, predictiveSignals, whaleSwaps };
}

async function scanWhaleRpc({ whales, rpcCall, baseReadRpc, now }) {
  if (!whales.length) return [];
  const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const padded = whales.map((w) => "0x" + w.address.toLowerCase().slice(2).padStart(64, "0"));
  const byAddr = new Map(whales.map((w) => [w.address.toLowerCase(), w]));
  const latest = parseInt(await baseReadRpc("eth_blockNumber", []), 16);
  const start = latest - 750;
  const events = [];
  const getLogs = async (topics, from, to) => {
    for (const url of ["https://base.drpc.org", "https://1rpc.io/base", "https://mainnet.base.org"]) {
      try {
        const r = await rpcCall(url, "eth_getLogs", [{ fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16), topics }], 10000);
        if (Array.isArray(r)) return r;
      } catch { /* next */ }
    }
    return [];
  };
  for (let to = latest; to > start; to -= 100) {
    const from = Math.max(start, to - 99);
    const [inc, outg] = await Promise.all([
      getLogs([TRANSFER, null, padded], from, to),
      getLogs([TRANSFER, padded, null], from, to),
    ]);
    for (const [logs, side, idx] of [[inc, "BUY", 2], [outg, "SELL", 1]]) {
      for (const l of logs) {
        const whaleAddr = ("0x" + String(l.topics?.[idx] || "").slice(26)).toLowerCase();
        const whale = byAddr.get(whaleAddr);
        if (!whale || !l.data || l.data === "0x") continue;
        const tokenAddr = String(l.address || "").toLowerCase();
        if (STABLES.has(tokenAddr)) continue;
        const other = ("0x" + String(l.topics?.[idx === 2 ? 1 : 2] || "").slice(26)).toLowerCase();
        const blk = parseInt(l.blockNumber || "0x0", 16);
        events.push({ whale, side, tokenAddr, other, rawAmount: BigInt(l.data), txHash: String(l.transactionHash || "").toLowerCase(), ageMinutes: Math.max(0, Math.round(((latest - blk) * 2) / 60)) });
      }
    }
    await sleep(300);
  }
  console.log("[TRADES] whale RPC raw movements: " + events.length);
  if (!events.length) return [];
  // Keep only movements whose transaction was sent to a contract (DEX router / pool manager), not wallet-to-wallet transfers.
  const contractTx = new Map();
  for (const h of [...new Set(events.map((e) => e.txHash))].slice(0, 40)) {
    try {
      const tx = await baseReadRpc("eth_getTransactionByHash", [h]);
      if (!tx?.to) { contractTx.set(h, false); continue; }
      const code = await baseReadRpc("eth_getCode", [tx.to, "latest"]);
      contractTx.set(h, Boolean(code && code !== "0x"));
    } catch { contractTx.set(h, false); }
  }
  for (let i = events.length - 1; i >= 0; i--) if (!contractTx.get(events[i].txHash)) events.splice(i, 1);
  console.log("[TRADES] whale RPC contract-routed movements: " + events.length);
  if (!events.length) return [];
  // A swap typically shows the whale receiving one token and sending another in the same tx.
  const txTokens = new Map();
  for (const e of events) {
    if (!txTokens.has(e.txHash)) txTokens.set(e.txHash, new Set());
    txTokens.get(e.txHash).add(e.side + e.tokenAddr);
  }
  // Price via DexScreener
  const tokens = [...new Set(events.map((e) => e.tokenAddr))].slice(0, 30);
  const prices = new Map();
  try {
    const res = await fetch("https://api.dexscreener.com/tokens/v1/base/" + tokens.join(","), { signal: AbortSignal.timeout(12000) });
    const arr = await res.json();
    for (const p of Array.isArray(arr) ? arr : []) {
      const a = String(p?.baseToken?.address || "").toLowerCase();
      if (!tokens.includes(a)) continue;
      const prev = prices.get(a);
      if (!prev || Number(p.liquidity?.usd || 0) > prev.liq) prices.set(a, { priceUsd: Number(p.priceUsd || 0), symbol: p.baseToken?.symbol || a.slice(0, 8), pool: String(p.pairAddress || "").toLowerCase(), liq: Number(p.liquidity?.usd || 0) });
    }
  } catch { /* ignore */ }
  const decimals = new Map();
  const out = [];
  const seen = new Set();
  for (const e of events) {
    const pr = prices.get(e.tokenAddr);
    if (!pr || !(pr.priceUsd > 0) || pr.liq < 100000) continue;
    if (!decimals.has(e.tokenAddr)) {
      let dec = 18;
      try {
        const hex = await baseReadRpc("eth_call", [{ to: e.tokenAddr, data: "0x313ce567" }, "latest"]);
        const d = parseInt(hex, 16);
        if (Number.isFinite(d) && d <= 36) dec = d;
      } catch { /* default */ }
      decimals.set(e.tokenAddr, dec);
    }
    const usd = (Number(e.rawAmount) / 10 ** decimals.get(e.tokenAddr)) * pr.priceUsd;
    if (usd < 5000) continue;
    const key = e.txHash + e.tokenAddr + e.side;
    if (seen.has(key)) continue;
    seen.add(key);
    const sides = txTokens.get(e.txHash) || new Set();
    const swapLike = [...sides].some((s) => s[0] !== e.side[0] || s.slice(1) === WETH);
    out.push({
      chain: "base",
      token: pr.symbol,
      side: e.side,
      usd: Math.round(usd),
      price: round(pr.priceUsd, pr.priceUsd >= 100 ? 2 : 6),
      dex: "DEX swap (Base RPC)",
      pool: pr.pool,
      poolUrl: poolUrl(pr.pool),
      maker: e.whale.address.toLowerCase(),
      makerShort: short(e.whale.address.toLowerCase()),
      isTrackedWhale: true,
      whaleLabel: e.whale.label,
      timestamp: new Date(now - e.ageMinutes * 60000).toISOString(),
      ageMinutes: e.ageMinutes,
      txHash: e.txHash,
      txUrl: txUrl(e.txHash),
      source: "base-rpc",
    });
  }
  console.log("[TRADES] whale RPC: " + events.length + " token movements, " + out.length + " >= $5k priced swaps/transfers" + (out.length ? " :: " + out.map((t) => t.whaleLabel + " " + t.side + " $" + t.usd + " " + t.token + " " + t.ageMinutes + "m").join("; ") : ""));
  return out;
}
