#!/usr/bin/env node
/**
 * Zero-dependency Base smart-money flow, named whale wallet, trending pool &
 * breaking market news watcher.
 * Polls public Base RPC, DexScreener, GeckoTerminal, and RSS feeds and fires a
 * signed HMAC-SHA256 webhook only when high-conviction setups or catalysts hit.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { scanTradesArbsPredictive, gtStats } from "./intel.mjs";
import { scanMarketFactors, tagCatalystFactors } from "./factors.mjs";
import { scanOtherChains } from "./chains.mjs";
import { evaluateDipBounce, isDipExcluded, isXrpToken, webhookDipBounceGate, webhookLargeMoveGate, WEBHOOK_GATE } from "./dip.mjs";

const STATE_FILE = process.env.STATE_FILE || ".watcher-state.json";
const WHALES_FILE = new URL("./whales.json", import.meta.url);
const WEBHOOK_URL = process.env.WEBHOOK_URL || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
const TEST_WEBHOOK = String(process.env.TEST_WEBHOOK || "").toLowerCase() === "true";
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";

const TOKEN_COOLDOWN_MS = 90 * 60 * 1000;  // 90 minutes per token
const NEWS_MAX_AGE_MS = 30 * 60 * 1000;    // Only items published within last 30 min
const NEWS_FEED_MAX_AGE_MS = 48 * 60 * 60 * 1000; // Rolling 48h public news window
const MAX_PUBLIC_NEWS = 30;
const NEWS_PRUNE_MS = 48 * 60 * 60 * 1000; // Keep seen hashes for 48h
const FRESH_TRADE_WINDOW_MS = 20 * 60 * 1000; // 20-minute recency gate
const WHALE_LOOKBACK_BLOCKS = 750;         // ~25 min at Base's 2s block time
const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const BASE_READ_RPCS = [
  "https://mainnet.base.org",
  "https://base.publicnode.com",
];

// Primary Base tokens & primary low-fee/deep-liquidity pools (avoids 0.3% arb pools)
const SMART_MONEY_TOKENS = [
  {
    symbol: "MORPHO",
    token: "0xbaa5cc21fd487b8fcc2f632f3f4e8d37262a0842",
    pool: "0x2f42df4af5312b492e9d7f7b2110d9c7bf2d9e4f",
  },
  {
    symbol: "AERO",
    token: "0x940181a94A35A4569E4529A3CDfB74e38FD98631",
    pool: "0x6cDcb1C4A4D1C3C6d054b27AC5B77e89eAFb971d",
  },
  {
    symbol: "cbBTC",
    token: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
    pool: "0x7AeA2E8A3843516afa07293a10Ac8E49906dabD1",
  },
  {
    symbol: "WETH",
    token: "0x4200000000000000000000000000000000000006",
    // Primary Aerodrome Slipstream 0.04% WETH/USDC pool (avoids noisy 0.3% UniV3 arb pool)
    pool: "0x4a7af46bc8abc00048c6c7920a1488daf568366c",
  },
  {
    symbol: "VIRTUAL",
    token: "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b",
    pool: "0x9c087eb773291e50cf6c6a90ef0f4500e349b903",
  },
  {
    symbol: "PENDLE",
    token: "0xA99F6e6785Da0F5d6fB42495Fe424BCE029Eeb3E",
    pool: "0xF43582278505bE181418c6D5a6Ec2df479A2f260",
  },
  {
    symbol: "METAc",
    token: "0xb2000000000000000000008bc8786b856e61707c",
    pool: "0xd072410fa13d242e1d53721bcf7af02e3455dc96",
  },
  {
    symbol: "GOOGLc",
    token: "0xb2000000000000000000002D0BA3164cc74f58B7",
    pool: "0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3",
  },
];

// Info-only move alerts (>3% 1h move) — never emits buy triggers
const MARKET_MOVE_TOKENS = [
  {
    symbol: "SNDKc",
    token: "0xb200000000000000000000397293Cb8cda9a10c5",
    pool: "0x2836e062a3fe75943a7F4A552E2365b98E414E75",
  },
  {
    symbol: "NVDAc",
    token: "0xb20000000000000000000078ee7ce2fe4908108c",
    pool: "0xf668e21993f0acd7ab00bb1cfbaed0df28a3c8ec",
  },
  {
    symbol: "SPCXc",
    token: "0xb2000000000000000000007b9fcbd005511acbd5",
    pool: "0x880db7dda4407d99508574e680d067d1164b3cfe",
  },
];

// Excluded from buy-signal alerts (whale_buy & trending_smart_money)
const EXCLUDED_LOOP_STOCK_ADDRS = new Set([
  "0xb20000000000000000000078ee7ce2fe4908108c", // NVDAc
  "0xb2000000000000000000007b9fcbd005511acbd5", // SPCXc
  "0xb200000000000000000000397293cb8cda9a10c5", // SNDKc
  "0xb200000000000000000000ab99cfa739e253872b", // MSFTc
  "0xb200000000000000000000c2e324d24d7eecd1fb", // AAPLc
]);
const EXCLUDED_LOOP_STOCK_SYMBOLS = new Set(["nvdac", "spcxc", "sndkc", "msftc", "aaplc"]);

const STABLECOIN_ADDRS = new Set([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
  "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", // USDbC
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", // DAI
  "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", // USDT
  "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42", // EURC
  "0x820c137fa70c8691f0e44dc420a5e53c168921dc", // USDS
]);
const STABLECOIN_SYMBOL_RE =
  /^(usdc|usdt|dai|usdbc|usde|susde|eurc|pyusd|fdusd|tusd|busd|frax|crvusd|gho|lusd|usds|susds|eura|usdc\.e)$/i;

const WETH_ADDR = "0x4200000000000000000000000000000000000006";
const CBBTC_ADDR = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";

const RSS_FEEDS = [
  {
    name: "CNBC Top News",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
    targeted: false,
  },
  {
    name: "CNBC Markets",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
    targeted: false,
  },
  {
    name: "CNBC Tech",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19854910",
    targeted: false,
  },
  {
    name: "Yahoo Finance Tickers",
    url: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA,AAPL,MSFT,META,GOOGL,SNDK&region=US&lang=en-US",
    targeted: true,
  },
  {
    name: "Google News Stocks",
    url: "https://news.google.com/rss/search?q=(NVDA+OR+Nvidia+OR+SpaceX+OR+SanDisk+OR+SNDK+OR+Apple+OR+Microsoft+OR+Meta+OR+Alphabet)+when:1d&hl=en-US&gl=US&ceid=US:en",
    targeted: true,
  },
  {
    name: "Google News Macro/Crypto",
    url: "https://news.google.com/rss/search?q=(Federal+Reserve+OR+CPI+OR+tariff+OR+SEC+ETF+OR+Coinbase+Base)+when:1d&hl=en-US&gl=US&ceid=US:en",
    targeted: true,
  },
  {
    name: "Cointelegraph",
    url: "https://cointelegraph.com/rss",
    targeted: true,
  },
  {
    name: "Decrypt",
    url: "https://decrypt.co/feed",
    targeted: true,
  },
  {
    name: "The Block",
    url: "https://www.theblock.co/rss.xml",
    targeted: true,
  },
];

// High-impact catalyst keywords
const CATALYST_PATTERNS = [
  { tag: "earnings_guidance", re: /\b(earnings|guidance|revenue|eps|quarterly results|beat[s]? estimates|miss(?:es|ed)? estimates|profit warning|outlook raised|outlook cut)\b/i },
  { tag: "mna", re: /\b(acquir(?:e|es|ed|ing)|acquisition|merger|buyout|takeover bid|spin-?off|ipo filing)\b/i },
  { tag: "fed_macro", re: /\b(federal reserve|\bfed\b|fomc|powell|rate cut|rate hike|interest rate decision|emergency cut|cpi\b|pce\b|inflation surprise|payrolls|jobs report|recession)\b/i },
  { tag: "trade_policy", re: /\b(tariff[s]?|export ban|export curb|chip ban|sanction[s]?|trade war|antitrust|doj lawsuit|ftc sues)\b/i },
  { tag: "sec_etf", re: /\b(sec approves|sec rejects|sec sues|spot etf|etf approval|etf inflow|etf outflow|wells notice|crypto bill)\b/i },
  { tag: "spacex", re: /\b(starship|spacex).{0,40}\b(launch|anomaly|explosion|scrub|faa|ipo|valuation|starlink)\b|\b(launch|anomaly|explosion|ipo|valuation).{0,40}\b(starship|spacex)\b/i },
  { tag: "security_incident", re: /\b(hack(?:ed|s)?|exploit(?:ed|s)?|drained|depeg(?:ged|s)?|halted|insolven(?:t|cy)|bankruptcy)\b/i },
  { tag: "whale_flow", re: /\b(whale[s]? (?:buy|buys|bought|accumulat|dump|sold|move)|treasury buy|billion in btc|billion in eth|major listing|coinbase lists)\b/i },
];

const RELEVANCE_RE = /\b(nvda|nvidia|sndk|sandisk|spacex|starship|aapl|apple|msft|microsoft|meta|googl|alphabet|google|bitcoin|btc|ethereum|eth|coinbase|base chain|morpho|aerodrome|aero|pendle|virtuals|federal reserve|\bfed\b|fomc|powell|cpi|inflation|tariff|export ban|sec|etf|nasdaq|s&p 500)\b/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        tokenCooldowns: parsed.tokenCooldowns || {},
        seenNews: parsed.seenNews || {},
        seenWhaleTxs: parsed.seenWhaleTxs || {},
        publicRecentAlerts: Array.isArray(parsed.publicRecentAlerts) ? parsed.publicRecentAlerts : [],
        publicNews: Array.isArray(parsed.publicNews) ? parsed.publicNews : [],
        dipSent: parsed.dipSent || {},
        largeMoveSent: parsed.largeMoveSent || {},
        dipNewsSent: parsed.dipNewsSent || {},
        candleCache: parsed.candleCache || {},
        dipWatch: parsed.dipWatch || {},
        webhookTokenSent: parsed.webhookTokenSent || {},
      };
    }
  } catch (err) {
    console.warn("Could not read state file, starting fresh:", err.message);
  }
  return { tokenCooldowns: {}, seenNews: {}, seenWhaleTxs: {}, publicRecentAlerts: [], publicNews: [],
    dipSent: {}, largeMoveSent: {}, dipNewsSent: {}, candleCache: {}, dipWatch: {}, webhookTokenSent: {} };
}

function saveState(state, now) {
  for (const [sym, ts] of Object.entries(state.tokenCooldowns)) {
    if (now - ts > TOKEN_COOLDOWN_MS * 4) delete state.tokenCooldowns[sym];
  }
  for (const [hash, ts] of Object.entries(state.seenNews)) {
    if (now - ts > NEWS_PRUNE_MS) delete state.seenNews[hash];
  }
  for (const [tx, ts] of Object.entries(state.seenWhaleTxs)) {
    if (now - ts > NEWS_PRUNE_MS) delete state.seenWhaleTxs[tx];
  }
  for (const k of ["dipSent", "largeMoveSent", "dipNewsSent", "webhookTokenSent"]) {
    for (const [key, ts] of Object.entries(state[k] || {})) {
      if (now - ts > 48 * 60 * 60 * 1000) delete state[k][key];
    }
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function loadWhales() {
  try {
    const raw = JSON.parse(fs.readFileSync(WHALES_FILE, "utf8"));
    return Array.isArray(raw) ? raw.filter((w) => w?.address && /^0x[0-9a-fA-F]{40}$/.test(w.address)) : [];
  } catch (err) {
    console.warn("[WHALE] Could not read whales.json:", err.message);
    return [];
  }
}

async function fetchJson(url, headers = {}, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "MarketWatcher/1.0",
        Accept: "application/json",
        ...headers,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429 && attempt < retries) {
      await sleep(3000 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return res.json();
  }
}

async function rpcCall(rpcUrl, method, params, timeoutMs = 10000) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) {
    const err = new Error(json.error.message || JSON.stringify(json.error));
    err.code = json.error.code;
    throw err;
  }
  return json.result;
}

async function baseReadRpc(method, params) {
  let lastErr;
  for (const url of BASE_READ_RPCS) {
    try {
      return await rpcCall(url, method, params, 10000);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function isExcludedBuyToken(addr, symbol = "") {
  const a = String(addr || "").toLowerCase();
  const s = String(symbol || "").toLowerCase();
  return (
    STABLECOIN_ADDRS.has(a) ||
    STABLECOIN_SYMBOL_RE.test(s) ||
    EXCLUDED_LOOP_STOCK_ADDRS.has(a) ||
    EXCLUDED_LOOP_STOCK_SYMBOLS.has(s)
  );
}

/**
 * Pick the highest-liquidity primary Base pair for a token, preferring the
 * configured primary low-fee pool when present and avoiding 0.3% arb pools
 * when a deeper/higher-volume Aerodrome Slipstream or low-fee pool exists.
 */
function selectPrimaryPair(pairs, cfg) {
  const addrLower = cfg.token.toLowerCase();
  const matching = pairs.filter((p) => p?.baseToken?.address?.toLowerCase() === addrLower);
  if (matching.length === 0) return null;

  if (cfg.pool) {
    const exact = matching.find((p) => p?.pairAddress?.toLowerCase() === cfg.pool.toLowerCase());
    if (exact) return exact;
  }

  // Prefer high-volume Aerodrome / low-fee primary pools over passive 0.3% arb pools
  return matching.sort((a, b) => {
    const score = (p) => {
      const liq = Number(p.liquidity?.usd || 0);
      const vol = Number(p.volume?.h24 || 0);
      const dex = String(p.dexId || "").toLowerCase();
      const aeroBonus = dex.includes("aero") ? 1.25 : 1.0;
      return (vol * 2 + liq) * aeroBonus;
    };
    return score(b) - score(a);
  })[0];
}

async function fetchPoolLargeTrades(poolAddr, now) {
  const { gtGet } = await import("./intel.mjs");
  const td = await gtGet("/networks/base/pools/" + poolAddr.toLowerCase() + "/trades");
  const trades = td?.data || [];

  const cutoff1h = now - 60 * 60 * 1000;
  const cutoff20m = now - FRESH_TRADE_WINDOW_MS;

  const stats = {
    buyUsd1h: 0,
    sellUsd1h: 0,
    buyCount1h: 0,
    sellCount1h: 0,
    buyUsd20m: 0,
    sellUsd20m: 0,
    buyCount20m: 0,
    sellCount20m: 0,
    uniqueBuyers: new Set(),
    largeBuyTimes: [],
    largeTradeTimes: [],
  };

  for (const t of trades) {
    const attr = t?.attributes;
    if (!attr || attr.is_anomalous) continue;
    const ts = Date.parse(attr.block_timestamp || "");
    if (!Number.isFinite(ts) || ts < cutoff1h) continue;
    const vol = Number(attr.volume_in_usd || 0);
    if (vol < 1000) continue;

    const isFresh = ts >= cutoff20m;
    stats.largeTradeTimes.push(ts);
    if (attr.kind === "buy") {
      stats.buyUsd1h += vol;
      stats.buyCount1h++;
      stats.largeBuyTimes.push(ts);
      if (isFresh) {
        stats.buyUsd20m += vol;
        stats.buyCount20m++;
      }
      if (attr.tx_from_address) stats.uniqueBuyers.add(attr.tx_from_address.toLowerCase());
    } else if (attr.kind === "sell") {
      stats.sellUsd1h += vol;
      stats.sellCount1h++;
      if (isFresh) {
        stats.sellUsd20m += vol;
        stats.sellCount20m++;
      }
    }
  }
  return stats;
}

async function scanDexFlows(state, now) {
  const alerts = [];
  const snapshot = [];
  const largeNetBySymbol = new Map();
  const allTokens = [...SMART_MONEY_TOKENS, ...MARKET_MOVE_TOKENS];
  const addrList = allTokens.map((t) => t.token).join(",");

  let pairs = [];
  try {
    const data = await fetchJson(`https://api.dexscreener.com/tokens/v1/base/${addrList}`, {}, 1);
    pairs = Array.isArray(data) ? data : [];
  } catch (err) {
    console.error("DexScreener batch fetch failed:", err.message);
    return { alerts, checkedTokens: 0, snapshot };
  }

  let geckoCalls = 0;

  // 1. Smart-money core tokens (with primary pool + 20-minute fresh recency gate)
  for (const cfg of SMART_MONEY_TOKENS) {
    const pair = selectPrimaryPair(pairs, cfg);
    if (!pair) {
      console.warn(`[DEX] Missing pair for ${cfg.symbol}`);
      continue;
    }

    const priceUsd = Number(pair.priceUsd || 0);
    const m5 = Number(pair.priceChange?.m5 ?? 0);
    const h1 = Number(pair.priceChange?.h1 ?? 0);
    const h24 = Number(pair.priceChange?.h24 ?? 0);
    const h1Buys = Number(pair.txns?.h1?.buys || 0);
    const h1Sells = Number(pair.txns?.h1?.sells || 0);
    const h1Vol = Number(pair.volume?.h1 || 0);
    const liqUsd = Number(pair.liquidity?.usd || 0);

    console.log(
      `[DEX] ${cfg.symbol}: $${priceUsd} | m5=${m5}% h1=${h1}% h24=${h24}% | h1Tx=${h1Buys}B/${h1Sells}S h1Vol=$${Math.round(h1Vol)}`
    );

    if (m5 < 0 || h1 < 0.5) continue;

    const lastAlert = state.tokenCooldowns[cfg.symbol] || 0;
    if (now - lastAlert < TOKEN_COOLDOWN_MS) {
      console.log(`[DEX] ${cfg.symbol} on cooldown, skipping.`);
      continue;
    }

    const poolAddr = (cfg.pool || pair.pairAddress).toLowerCase();
    let stats = {
      buyUsd1h: 0, sellUsd1h: 0, buyCount1h: 0, sellCount1h: 0,
      buyUsd20m: 0, sellUsd20m: 0, buyCount20m: 0, sellCount20m: 0,
      uniqueBuyers: new Set(),
    };

    try {
      if (geckoCalls > 0) await sleep(2200);
      geckoCalls++;
      stats = await fetchPoolLargeTrades(poolAddr, now);
      largeNetBySymbol.set(cfg.symbol, Math.round(stats.buyUsd20m - stats.sellUsd20m));
    } catch (err) {
      console.warn(`[GT] Trades fetch failed for ${cfg.symbol}: ${err.message}`);
    }

    const net1h = stats.buyUsd1h - stats.sellUsd1h;
    const net20m = stats.buyUsd20m - stats.sellUsd20m;

    // Require BOTH 1h dominance AND fresh 20-minute net large-buy flow (>= +$10k)
    const whaleFlowHit =
      stats.buyUsd1h >= 1.6 * stats.sellUsd1h &&
      net1h >= 15000 &&
      stats.buyUsd20m > stats.sellUsd20m &&
      net20m >= 10000;

    // Momentum hit also requires recent 20m large trades not to be net-sell
    const momentumHit =
      h1 >= 2.5 &&
      h1Buys >= 1.5 * Math.max(1, h1Sells) &&
      h1Vol >= 50000 &&
      net20m >= 0;

    if (whaleFlowHit || momentumHit) {
      const reasons = [];
      if (whaleFlowHit) {
        reasons.push(
          `Large trades (>= $1k): 20m +$${Math.round(net20m)} ($${Math.round(stats.buyUsd20m)}B/$${Math.round(stats.sellUsd20m)}S), 1h +$${Math.round(net1h)} ($${Math.round(stats.buyUsd1h)}B/$${Math.round(stats.sellUsd1h)}S)`
        );
      }
      if (momentumHit) {
        reasons.push(`Momentum: h1 +${h1}%, ${h1Buys}B/${h1Sells}S, h1Vol $${Math.round(h1Vol)}`);
      }

      alerts.push({
        category: "smart_money",
        symbol: cfg.symbol,
        tokenAddress: cfg.token,
        poolAddress: poolAddr,
        priceUsd,
        priceChange: { m5, h1, h24 },
        h1Txns: { buys: h1Buys, sells: h1Sells },
        h1VolumeUsd: Math.round(h1Vol),
        liquidityUsd: Math.round(liqUsd),
        largeTrades20m: {
          buyUsd: Math.round(stats.buyUsd20m),
          sellUsd: Math.round(stats.sellUsd20m),
          netUsd: Math.round(net20m),
          buyCount: stats.buyCount20m,
          sellCount: stats.sellCount20m,
        },
        largeTrades1h: {
          buyUsd: Math.round(stats.buyUsd1h),
          sellUsd: Math.round(stats.sellUsd1h),
          netUsd: Math.round(net1h),
          buyCount: stats.buyCount1h,
          sellCount: stats.sellCount1h,
          uniqueBuyers: stats.uniqueBuyers.size,
        },
        triggers: reasons,
      });
      state.tokenCooldowns[cfg.symbol] = now;
    }
  }

  // 2. Info-only market_move tokens (>3% 1h move)
  for (const cfg of MARKET_MOVE_TOKENS) {
    const pair = selectPrimaryPair(pairs, cfg);
    if (!pair) continue;

    const priceUsd = Number(pair.priceUsd || 0);
    const m5 = Number(pair.priceChange?.m5 ?? 0);
    const h1 = Number(pair.priceChange?.h1 ?? 0);
    const h24 = Number(pair.priceChange?.h24 ?? 0);
    const h1Vol = Number(pair.volume?.h1 || 0);

    console.log(`[MOVE] ${cfg.symbol}: $${priceUsd} | m5=${m5}% h1=${h1}% h24=${h24}% | h1Vol=$${Math.round(h1Vol)}`);

    if (Math.abs(h1) < 3.0) continue;
    const lastAlert = state.tokenCooldowns[cfg.symbol] || 0;
    if (now - lastAlert < TOKEN_COOLDOWN_MS) continue;

    alerts.push({
      category: "market_move",
      infoOnly: true,
      symbol: cfg.symbol,
      tokenAddress: cfg.token,
      poolAddress: cfg.pool,
      priceUsd,
      priceChange: { m5, h1, h24 },
      h1VolumeUsd: Math.round(h1Vol),
      direction: h1 > 0 ? "up" : "down",
      triggers: [`1h price move ${h1 > 0 ? "+" : ""}${h1}% (info-only)`],
    });
    state.tokenCooldowns[cfg.symbol] = now;
  }

  for (const cfg of allTokens) {
    const pair = selectPrimaryPair(pairs, cfg);
    if (!pair) continue;
    snapshot.push({
      symbol: cfg.symbol,
      priceUsd: Number(pair.priceUsd || 0),
      h1: Number(pair.priceChange?.h1 ?? 0),
      h24: Number(pair.priceChange?.h24 ?? 0),
      vol24h: Math.round(Number(pair.volume?.h24 || 0)),
      netLarge20mUsd: largeNetBySymbol.has(cfg.symbol) ? largeNetBySymbol.get(cfg.symbol) : null,
      role: MARKET_MOVE_TOKENS.includes(cfg) ? "loop_stock_info" : "smart_money",
    });
  }
  snapshot.sort((a, b) => Math.abs(b.h1) - Math.abs(a.h1) || b.vol24h - a.vol24h);

  return { alerts, checkedTokens: allTokens.length, snapshot };
}

/**
 * Poll GeckoTerminal Base trending pools with strict liquidity, volume,
 * anti-chase, buy-dominance, and fresh 20-minute large-trade confirmation.
 */
async function scanTrendingPools(state, now) {
  const alerts = [];
  const topTrending = [];
  let pools = [];

  try {
    const { gtGet } = await import("./intel.mjs");
    const data = await gtGet("/networks/base/trending_pools?page=1");
    pools = Array.isArray(data?.data) ? data.data : [];
  } catch (err) {
    console.warn("[TREND] Trending pools fetch failed:", err.message);
    return { alerts, trendingChecked: 0, candidates: 0, topTrending };
  }

  for (const p of pools) {
    const attr = p?.attributes;
    if (!attr) continue;
    const poolAddr = String(attr.address || "").toLowerCase();
    const liqUsd = Number(attr.reserve_in_usd || 0);
    if (!poolAddr || liqUsd < 250000) continue;
    topTrending.push({
      symbol: String(attr.name || "").split("/")[0].trim(),
      h1: Number(attr.price_change_percentage?.h1 ?? 0),
      h24: Number(attr.price_change_percentage?.h24 ?? 0),
      vol24h: Math.round(Number(attr.volume_usd?.h24 || 0)),
      liquidityUsd: Math.round(liqUsd),
      url: `https://www.geckoterminal.com/base/pools/${poolAddr}`,
    });
  }
  topTrending.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  topTrending.splice(3);

  const candidates = [];
  const seenTokens = new Set();

  for (const p of pools) {
    const attr = p?.attributes;
    if (!attr) continue;
    const poolAddr = String(attr.address || "").toLowerCase();
    const baseId = String(p?.relationships?.base_token?.data?.id || "");
    const baseAddr = baseId.replace(/^base_/i, "").toLowerCase();
    const symbol = String(attr.name || "").split("/")[0].trim();

    if (!poolAddr || !baseAddr || seenTokens.has(baseAddr)) continue;
    if (baseAddr === WETH_ADDR || baseAddr === CBBTC_ADDR) continue;
    if (isExcludedBuyToken(baseAddr, symbol)) continue;

    const liqUsd = Number(attr.reserve_in_usd || 0);
    const vol24h = Number(attr.volume_usd?.h24 || 0);
    const m5 = Number(attr.price_change_percentage?.m5 ?? 0);
    const h1 = Number(attr.price_change_percentage?.h1 ?? 0);
    const h24 = Number(attr.price_change_percentage?.h24 ?? 0);
    const h1Buys = Number(attr.transactions?.h1?.buys || 0);
    const h1Sells = Number(attr.transactions?.h1?.sells || 0);

    if (liqUsd < 250000 || vol24h < 250000) continue;
    if (h24 > 35) continue;
    if (m5 < 0 || h1 < 0.8) continue;
    if (h1Buys < 1.5 * Math.max(1, h1Sells)) continue;

    const cooldownKey = symbol || baseAddr;
    if (now - (state.tokenCooldowns[cooldownKey] || 0) < TOKEN_COOLDOWN_MS) continue;

    seenTokens.add(baseAddr);
    candidates.push({
      symbol,
      baseAddr,
      poolAddr,
      poolName: attr.name,
      priceUsd: Number(attr.base_token_price_usd || 0),
      liqUsd,
      vol24h,
      m5,
      h1,
      h24,
      h1Buys,
      h1Sells,
      cooldownKey,
    });
  }

  console.log(`[TREND] Checked ${pools.length} Base trending pools, ${candidates.length} passed pre-filter`);

  // Confirm top 3 candidates with fresh 20-minute >= $1k trade flow
  for (let i = 0; i < Math.min(3, candidates.length); i++) {
    const c = candidates[i];
    try {
      if (i > 0) await sleep(2200);
      const stats = await fetchPoolLargeTrades(c.poolAddr, now);
      const net20m = stats.buyUsd20m - stats.sellUsd20m;

      console.log(
        `[TREND] ${c.symbol} (${c.poolName}): liq=$${Math.round(c.liqUsd)} vol24=$${Math.round(c.vol24h)} | 20m $${Math.round(stats.buyUsd20m)}B/$${Math.round(stats.sellUsd20m)}S net=$${Math.round(net20m)}`
      );

      if (stats.buyUsd20m >= 1.6 * stats.sellUsd20m && net20m >= 10000) {
        alerts.push({
          category: "trending_smart_money",
          symbol: c.symbol,
          tokenAddress: c.baseAddr,
          poolAddress: c.poolAddr,
          poolName: c.poolName,
          priceUsd: c.priceUsd,
          priceChange: { m5: c.m5, h1: c.h1, h24: c.h24 },
          h1Txns: { buys: c.h1Buys, sells: c.h1Sells },
          volume24hUsd: Math.round(c.vol24h),
          liquidityUsd: Math.round(c.liqUsd),
          largeTrades20m: {
            buyUsd: Math.round(stats.buyUsd20m),
            sellUsd: Math.round(stats.sellUsd20m),
            netUsd: Math.round(net20m),
            buyCount: stats.buyCount20m,
            sellCount: stats.sellCount20m,
            uniqueBuyers: stats.uniqueBuyers.size,
          },
          triggers: [
            `Trending pool smart money (20m): $${Math.round(stats.buyUsd20m)} buys vs $${Math.round(stats.sellUsd20m)} sells (net +$${Math.round(net20m)}), h1 +${c.h1}% (${c.h1Buys}B/${c.h1Sells}S)`,
          ],
        });
        state.tokenCooldowns[c.cooldownKey] = now;
      }
    } catch (err) {
      console.warn(`[TREND] Trades check failed for ${c.symbol}: ${err.message}`);
    }
  }

  return { alerts, trendingChecked: pools.length, candidates: candidates.length, topTrending };
}

/**
 * Scan ERC-20 incoming transfers to verified Base whale EOAs over the last
 * ~25 minutes (750 blocks) via public Base RPC eth_getLogs (100-block chunks
 * on base.drpc.org with retry + 1rpc fallback).
 */
async function fetchWhaleTransferLogs(whales, latestBlock) {
  const paddedAddrs = whales.map((w) => "0x" + w.address.toLowerCase().slice(2).padStart(64, "0"));
  const startBlock = Math.max(0, latestBlock - WHALE_LOOKBACK_BLOCKS);
  const logs = [];
  let chunksOk = 0;
  let chunksTotal = 0;

  for (let to = latestBlock; to > startBlock; to -= 100) {
    const from = Math.max(startBlock, to - 99);
    chunksTotal++;
    let done = false;

    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      if (attempt > 0) await sleep(900 * attempt);
      try {
        const res = await rpcCall(
          "https://base.drpc.org",
          "eth_getLogs",
          [{
            fromBlock: "0x" + from.toString(16),
            toBlock: "0x" + to.toString(16),
            topics: [ERC20_TRANSFER_TOPIC, null, paddedAddrs],
          }],
          10000
        );
        if (Array.isArray(res)) {
          logs.push(...res);
          chunksOk++;
          done = true;
        }
      } catch (err) {
        if (attempt === 2) {
          // Fallback to 1rpc.io/base in two 50-block sub-chunks
          try {
            const mid = Math.floor((from + to) / 2);
            const rA = await rpcCall("https://1rpc.io/base", "eth_getLogs", [{
              fromBlock: "0x" + from.toString(16),
              toBlock: "0x" + mid.toString(16),
              topics: [ERC20_TRANSFER_TOPIC, null, paddedAddrs],
            }], 10000);
            const rB = await rpcCall("https://1rpc.io/base", "eth_getLogs", [{
              fromBlock: "0x" + (mid + 1).toString(16),
              toBlock: "0x" + to.toString(16),
              topics: [ERC20_TRANSFER_TOPIC, null, paddedAddrs],
            }], 10000);
            if (Array.isArray(rA)) logs.push(...rA);
            if (Array.isArray(rB)) logs.push(...rB);
            chunksOk++;
            done = true;
          } catch (fbErr) {
            console.warn(`[WHALE] Log chunk ${from}-${to} failed: ${fbErr.message}`);
          }
        }
      }
    }
    if (to - 100 > startBlock) await sleep(450);
  }

  return { logs, chunksOk, chunksTotal };
}

async function getTokenDecimals(tokenAddr) {
  try {
    const hex = await baseReadRpc("eth_call", [{ to: tokenAddr, data: "0x313ce567" }, "latest"]);
    if (hex && hex !== "0x") {
      const dec = parseInt(hex, 16);
      if (Number.isFinite(dec) && dec >= 0 && dec <= 36) return dec;
    }
  } catch {
    // Fallback to 18 decimals
  }
  return 18;
}

async function scanWhaleWallets(state, now) {
  const alerts = [];
  const whales = loadWhales();
  if (whales.length === 0) {
    console.warn("[WHALE] No tracked whales configured.");
    return { alerts, whalesChecked: 0, chunksOk: 0, chunksTotal: 0 };
  }

  const whaleByAddr = new Map(whales.map((w) => [w.address.toLowerCase(), w]));

  let latestBlock = 0;
  try {
    const hex = await baseReadRpc("eth_blockNumber", []);
    latestBlock = parseInt(hex, 16);
  } catch (err) {
    console.warn("[WHALE] Failed to fetch latest Base block:", err.message);
    return { alerts, whalesChecked: whales.length, chunksOk: 0, chunksTotal: 0 };
  }

  const { logs, chunksOk, chunksTotal } = await fetchWhaleTransferLogs(whales, latestBlock);
  console.log(`[WHALE] Scanned ${whales.length} whales over ${WHALE_LOOKBACK_BLOCKS} blocks (${chunksOk}/${chunksTotal} RPC chunks OK), ${logs.length} ERC-20 inflows`);

  if (logs.length === 0) {
    return { alerts, whalesChecked: whales.length, chunksOk, chunksTotal };
  }

  // Group qualifying candidate inflows by txHash + token + whale
  const candidates = [];
  const tokenAddrs = new Set();

  for (const log of logs) {
    const tokenAddr = String(log.address || "").toLowerCase();
    const txHash = String(log.transactionHash || "").toLowerCase();
    const toTopic = log.topics?.[2];
    if (!tokenAddr || !txHash || !toTopic || !log.data || log.data === "0x") continue;

    if (tokenAddr === WETH_ADDR || isExcludedBuyToken(tokenAddr)) continue;
    if (state.seenWhaleTxs[txHash]) continue;

    const whaleAddr = ("0x" + toTopic.slice(26)).toLowerCase();
    const whale = whaleByAddr.get(whaleAddr);
    if (!whale) continue;

    const logBlock = parseInt(log.blockNumber || "0x0", 16);
    const ageMinutes = Math.max(0, Math.round(((latestBlock - logBlock) * 2) / 60));
    if (ageMinutes > 25) continue;

    let rawAmount = 0n;
    try {
      rawAmount = BigInt(log.data);
    } catch {
      continue;
    }
    if (rawAmount <= 0n) continue;

    tokenAddrs.add(tokenAddr);
    candidates.push({ whale, tokenAddr, txHash, rawAmount, ageMinutes });
  }

  if (candidates.length === 0) {
    return { alerts, whalesChecked: whales.length, chunksOk, chunksTotal };
  }

  // Batch-price candidate tokens via DexScreener (max 30 per call)
  const uniqueTokens = [...tokenAddrs].slice(0, 30);
  let pairs = [];
  try {
    const data = await fetchJson(`https://api.dexscreener.com/tokens/v1/base/${uniqueTokens.join(",")}`, {}, 1);
    pairs = Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn("[WHALE] DexScreener pricing failed:", err.message);
    return { alerts, whalesChecked: whales.length, chunksOk, chunksTotal };
  }

  const bestPairByToken = new Map();
  for (const p of pairs) {
    const a = p?.baseToken?.address?.toLowerCase();
    if (!a) continue;
    const prev = bestPairByToken.get(a);
    if (!prev || Number(p.liquidity?.usd || 0) > Number(prev.liquidity?.usd || 0)) {
      bestPairByToken.set(a, p);
    }
  }

  const decimalsCache = new Map();
  for (const c of candidates) {
    const pair = bestPairByToken.get(c.tokenAddr);
    if (!pair) continue;

    const symbol = pair.baseToken?.symbol || c.tokenAddr.slice(0, 10);
    if (isExcludedBuyToken(c.tokenAddr, symbol)) continue;

    if (!decimalsCache.has(c.tokenAddr)) {
      decimalsCache.set(c.tokenAddr, await getTokenDecimals(c.tokenAddr));
    }
    const decimals = decimalsCache.get(c.tokenAddr);
    const priceUsd = Number(pair.priceUsd || 0);
    const tokenAmount = Number(c.rawAmount) / 10 ** decimals;
    const usdValue = tokenAmount * priceUsd;

    const liqUsd = Number(pair.liquidity?.usd || 0);
    const m5 = Number(pair.priceChange?.m5 ?? 0);
    const h1 = Number(pair.priceChange?.h1 ?? 0);
    const h24 = Number(pair.priceChange?.h24 ?? 0);

    if (usdValue < 5000) continue;
    if (liqUsd < 250000) continue;
    if (h24 > 35 || m5 < 0) continue;

    const cooldownKey = symbol;
    if (now - (state.tokenCooldowns[cooldownKey] || 0) < TOKEN_COOLDOWN_MS) continue;

    state.seenWhaleTxs[c.txHash] = now;
    state.tokenCooldowns[cooldownKey] = now;

    alerts.push({
      category: "whale_buy",
      whaleLabel: c.whale.label,
      whaleAddress: c.whale.address,
      txHash: c.txHash,
      symbol,
      tokenAddress: c.tokenAddr,
      poolAddress: pair.pairAddress,
      usdValue: Math.round(usdValue),
      ageMinutes: c.ageMinutes,
      priceUsd,
      priceChange: { m5, h1, h24 },
      liquidityUsd: Math.round(liqUsd),
      triggers: [
        `${c.whale.label} received $${Math.round(usdValue)} ${symbol} (${c.ageMinutes}m ago), liq $${Math.round(liqUsd)}, m5 ${m5 >= 0 ? "+" : ""}${m5}%, h24 ${h24 >= 0 ? "+" : ""}${h24}%`,
      ],
    });
  }

  return { alerts, whalesChecked: whales.length, chunksOk, chunksTotal };
}

function decodeXml(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = block.match(re);
  return m ? decodeXml(m[1]) : "";
}

function extractLink(block) {
  const direct = extractTag(block, "link");
  if (direct) return direct;
  const href = block.match(/<link[^>]+href=["']([^"']+)["']/i);
  return href ? decodeXml(href[1]) : "";
}

function parseRssItems(xml) {
  const items = [];
  const blocks = xml.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks) {
    const title = extractTag(b, "title");
    const link = extractLink(b);
    const pubRaw =
      extractTag(b, "pubDate") ||
      extractTag(b, "published") ||
      extractTag(b, "updated") ||
      extractTag(b, "dc:date");
    const description = extractTag(b, "description") || extractTag(b, "summary");
    const pubMs = Date.parse(pubRaw);
    if (!title || !Number.isFinite(pubMs)) continue;
    items.push({ title, link, pubMs, pubIso: new Date(pubMs).toISOString(), description });
  }
  return items;
}

function normalizeHeadline(title) {
  return title
    .toLowerCase()
    .replace(/\s+-\s+[^-]+$/, "")
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}


const NEWS_TOKEN_MATCHERS = [
  { symbol: "NVDAc", re: /\b(nvda|nvdac|nvidia)\b/i },
  { symbol: "SPCXc", re: /\b(spacex|spcxc|starship|starlink)\b/i },
  { symbol: "SNDKc", re: /\b(sndk|sndkc|sandisk)\b/i },
  { symbol: "AAPLc", re: /\b(aapl|aaplc|apple)\b/i },
  { symbol: "MSFTc", re: /\b(msft|msftc|microsoft)\b/i },
  { symbol: "METAc", re: /\b(metac|meta platforms|mark zuckerberg|\bmeta\b)\b/i },
  { symbol: "GOOGLc", re: /\b(googl|googlc|alphabet|google)\b/i },
  { symbol: "cbBTC", re: /\b(cbbtc|bitcoin|\bbtc\b)\b/i },
  { symbol: "WETH", re: /\b(weth|ethereum|\beth\b)\b/i },
  { symbol: "AERO", re: /\b(aerodrome|\baero\b)\b/i },
  { symbol: "MORPHO", re: /\b(morpho)\b/i },
  { symbol: "VIRTUAL", re: /\b(virtuals|\bvirtual\b)\b/i },
  { symbol: "PENDLE", re: /\b(pendle)\b/i },
  { symbol: "VVV", re: /\b(venice token|\bvvv\b)\b/i },
  { symbol: "SOL", re: /\b(solana|\bsol\b)\b/i },
  { symbol: "BNB", re: /\b(binance|\bbnb\b)\b/i },
  { symbol: "ARB", re: /\b(arbitrum|\barb\b)\b/i },
  { symbol: "DOGE", re: /\b(dogecoin|\bdoge\b)\b/i },
];

function extractRelatedTokens(text) {
  const out = [];
  for (const m of NEWS_TOKEN_MATCHERS) {
    if (m.re.test(text)) out.push(m.symbol);
  }
  return out.slice(0, 6);
}

function cleanSnippet(description, title) {
  const raw = String(description || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  // Avoid repeating the exact title as summary
  if (normalizeHeadline(raw) === normalizeHeadline(title)) return "";
  return raw.length > 220 ? raw.slice(0, 217).trimEnd() + "..." : raw;
}

async function scanNewsFeeds(state, now) {
  const alerts = [];
  const recentNews = [];
  let feedsOk = 0;

  const results = await Promise.allSettled(
    RSS_FEEDS.map(async (feed) => {
      const res = await fetch(feed.url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MarketWatcher/1.0)" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      return { feed, items: parseRssItems(xml) };
    })
  );

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const feed = RSS_FEEDS[i];
    if (r.status === "rejected") {
      console.warn(`[RSS] ${feed.name} failed: ${r.reason?.message || r.reason}`);
      continue;
    }
    feedsOk++;
    const { items } = r.value;
    let freshCount = 0;
    let feedNewsCount = 0;

    for (const item of items) {
      const ageMs = now - item.pubMs;
      if (ageMs < -15 * 60 * 1000 || ageMs > NEWS_FEED_MAX_AGE_MS) continue;

      const text = `${item.title} ${item.description.slice(0, 280)}`;
      const matchedTags = CATALYST_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.tag);
      const factorTags = tagCatalystFactors(text);
      const relatedTokens = extractRelatedTokens(text);
      const isRelevant = feed.targeted || RELEVANCE_RE.test(text) || relatedTokens.length > 0;

      const normTitle = normalizeHeadline(item.title);
      const titleHash = crypto.createHash("sha256").update(normTitle).digest("hex").slice(0, 24);
      const linkHash = item.link
        ? crypto.createHash("sha256").update(item.link.split("?")[0]).digest("hex").slice(0, 24)
        : titleHash;

      // Include in rolling public news feed if it has catalyst/factor tags or is relevant market/token news
      if (isRelevant && (matchedTags.length > 0 || factorTags.length > 0 || relatedTokens.length > 0)) {
        feedNewsCount++;
        recentNews.push({
          id: titleHash.slice(0, 16),
          title: item.title,
          source: feed.name,
          publishedAt: item.pubIso,
          summary: cleanSnippet(item.description, item.title),
          category: matchedTags[0] || factorTags[0] || (relatedTokens.length ? "token_catalyst" : "market_news"),
          catalysts: [...new Set([...matchedTags, ...factorTags])].slice(0, 4),
          relatedTokens,
          url: item.link || null,
        });
      }

      // Webhook alert gate: strictly <= 30 min, must match high-impact catalyst pattern, deduplicated via seenNews
      if (ageMs < -5 * 60 * 1000 || ageMs > NEWS_MAX_AGE_MS) continue;
      freshCount++;
      if (matchedTags.length === 0) continue;
      if (!feed.targeted && !RELEVANCE_RE.test(text)) continue;
      if (state.seenNews[titleHash] || state.seenNews[linkHash]) continue;

      state.seenNews[titleHash] = now;
      state.seenNews[linkHash] = now;

      alerts.push({
        category: "breaking_news",
        source: feed.name,
        title: item.title,
        link: item.link,
        publishedAt: item.pubIso,
        ageMinutes: Math.max(0, Math.round(ageMs / 60000)),
        catalysts: matchedTags,
        relatedTokens,
        summary: cleanSnippet(item.description, item.title),
      });
    }
    console.log(`[RSS] ${feed.name}: ${items.length} items, ${freshCount} fresh (<=30m), ${feedNewsCount} feed-news (<=48h)`);
  }

  return { alerts, feedsOk, recentNews };
}

async function sendWebhook(payload) {
  if (DRY_RUN) {
    console.log("[DRY_RUN] Would POST webhook payload:", JSON.stringify(payload, null, 2));
    return;
  }
  if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
    throw new Error("Missing WEBHOOK_URL or WEBHOOK_SECRET environment variable");
  }

  const rawBody = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${rawBody}`).digest("hex");

  const res = await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Watcher-Signature": `t=${t},v1=${sig}`,
    },
    body: rawBody,
    signal: AbortSignal.timeout(20000),
  });

  const respText = await res.text().catch(() => "");
  console.log(`[WEBHOOK] HTTP ${res.status} ${res.statusText}`, respText.slice(0, 300));
  if (!res.ok) {
    throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
  }
}

const PUBLIC_FEED_DIR = ".public-feed";
const PUBLIC_FEED_FILE = `${PUBLIC_FEED_DIR}/latest-findings.json`;
const PUBLIC_FEED_URL =
  "https://raw.githubusercontent.com/GreentimeSolutions/smart-money-watcher/feed/latest-findings.json";
const MAX_PUBLIC_ALERTS = 25;

function gtPoolUrl(pool) {
  return pool ? `https://www.geckoterminal.com/base/pools/${String(pool).toLowerCase()}` : null;
}

function pctTxt(n) {
  const v = Number(n || 0);
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

/** Public, market-only alert record. Never includes wallet addresses, tx hashes, or balances. */
function toPublicAlert(a, now) {
  const ts = new Date(now).toISOString();
  const type = String(a.category || "alert");
  if (type === "breaking_news") {
    return {
      type,
      ts,
      symbol: null,
      headline: String(a.title || "Breaking news"),
      title: String(a.title || "Breaking news"),
      summary: `${a.source || "News"}${a.catalysts?.length ? " · " + a.catalysts.join(", ") : ""}`,
      url: a.link || null,
    };
  }
  const sym = String(a.symbol || "");
  const pc = a.priceChange || {};
  let headline = `${sym} alert`;
  if (type === "smart_money") headline = `${sym} smart-money buy flow`;
  else if (type === "trending_smart_money") headline = `${sym} trending pool smart-money buys`;
  else if (type === "whale_buy") headline = `${a.whaleLabel || "Tracked whale"} bought ~$${Math.round(Number(a.usdValue || 0)).toLocaleString("en-US")} ${sym}`;
  else if (type === "arb_spread") headline = sym + " cross-DEX spread net " + a.netSpreadPct + "%";
  else if (type === "whale_trade") headline = (a.whaleLabel || "Tracked whale") + " " + a.side + " ~$" + Math.round(Number(a.usdValue || 0)).toLocaleString("en-US") + " " + sym;
  else if (type === "whale_convergence") headline = sym + " multi-whale buying";
  else if (type === "predictive_breakout") headline = sym + " predictive order-flow signal";
  else if (type === "dip_bounce") headline = `${sym} dip bottom bounce (${a.dip?.drawdownPct}% under 7d high)`;
  else if (type === "large_move") headline = `${sym} moved ${pctTxt(pc.h1)} in 1h (exit watch)`;
  else if (type === "market_move") headline = `${sym} moved ${pctTxt(pc.h1)} in 1h (info only)`;
  const bits = [];
  if (a.priceUsd) bits.push(`$${Number(a.priceUsd).toLocaleString("en-US", { maximumFractionDigits: 6 })}`);
  if (pc.h1 != null) bits.push(`1h ${pctTxt(pc.h1)}`);
  if (pc.h24 != null) bits.push(`24h ${pctTxt(pc.h24)}`);
  if (a.largeTrades20m?.netUsd != null) bits.push(`20m large-trade net $${Math.round(a.largeTrades20m.netUsd).toLocaleString("en-US")}`);
  const trig = Array.isArray(a.triggers) ? a.triggers.join(" · ") : "";
  return {
    type,
    ts,
    symbol: sym || null,
    headline,
    title: headline,
    summary: [bits.join(" · "), trig].filter(Boolean).join(" — "),
    url: gtPoolUrl(a.poolAddress),
  };
}

async function loadPreviousPublicFeed(state) {
  const alertsFromState = Array.isArray(state.publicRecentAlerts) ? state.publicRecentAlerts : [];
  const newsFromState = Array.isArray(state.publicNews) ? state.publicNews : [];
  let alertsFromFeed = [];
  let newsFromFeed = [];
  try {
    const r = await fetch(PUBLIC_FEED_URL, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j?.recentAlerts)) alertsFromFeed = j.recentAlerts;
      if (Array.isArray(j?.news)) newsFromFeed = j.news;
    }
  } catch { /* first publish or transient */ }
  return {
    prevAlerts: [...alertsFromState, ...alertsFromFeed],
    prevNews: [...newsFromState, ...newsFromFeed],
  };
}

async function fillSnapshotLargeFlows(snapshot, now) {
  const pools = new Map([...SMART_MONEY_TOKENS, ...MARKET_MOVE_TOKENS].map((t) => [t.symbol, t.pool]));
  let calls = 0;
  for (const row of snapshot.slice(0, 6)) {
    if (row.netLarge20mUsd != null) continue;
    const pool = pools.get(row.symbol);
    if (!pool) continue;
    try {
      if (calls > 0) await sleep(2500);
      calls++;
      const st = await fetchPoolLargeTrades(pool.toLowerCase(), now);
      row.netLarge20mUsd = Math.round(st.buyUsd20m - st.sellUsd20m);
    } catch (err) {
      console.warn('[FEED] 20m flow unavailable for ' + row.symbol + ': ' + err.message);
    }
  }
}

/**
 * High-conviction webhook alerts from trades / arbs / predictive signals,
 * with 90-minute per-key cooldowns.
 */
function buildIntelAlerts(intel, state, now) {
  const out = [];
  const cool = (key) => {
    const k = "intel:" + key;
    if (now - (state.tokenCooldowns[k] || 0) < TOKEN_COOLDOWN_MS) return false;
    state.tokenCooldowns[k] = now;
    return true;
  };
  for (const a of intel.arbs || []) {
    if (a.type !== "cross_dex" || !a.actionable || !(a.netSpreadPct >= 0.35)) continue;
    if (!cool("arb:" + a.token)) continue;
    out.push({ category: "arb_spread", symbol: a.token, poolAddress: a.buyPool, netSpreadPct: a.netSpreadPct,
      triggers: ["Cross-DEX spread " + a.token + ": buy on " + a.buyDex + " $" + a.buyPrice + ", sell on " + a.sellDex + " $" + a.sellPrice + ", gross " + a.grossSpreadPct + "% minus est fees " + a.estFeePct + "% = net " + a.netSpreadPct + "%"] });
  }
  for (const t of intel.trades || []) {
    if (!t.isTrackedWhale || !(t.usd >= 50000) || t.ageMinutes > 30) continue;
    if (!cool("whalebig:" + t.token + ":" + t.side)) continue;
    out.push({ category: "whale_trade", symbol: t.token, poolAddress: t.pool, side: t.side, usdValue: t.usd, whaleLabel: t.whaleLabel,
      triggers: [(t.whaleLabel || "Tracked whale") + " " + t.side + " ~$" + t.usd.toLocaleString("en-US") + " " + t.token + " (" + t.ageMinutes + "m ago)"] });
  }
  const conv = new Map();
  for (const t of intel.whaleSwaps || []) {
    if (t.side !== "BUY" || t.ageMinutes > 20) continue;
    if (!conv.has(t.token)) conv.set(t.token, new Set());
    conv.get(t.token).add(t.maker);
  }
  for (const [sym, set] of conv) {
    if (set.size < 2 || !cool("converge:" + sym)) continue;
    out.push({ category: "whale_convergence", symbol: sym, triggers: [set.size + " distinct tracked whales bought " + sym + " within 20m"] });
  }
  for (const p of intel.predictiveSignals || []) {
    if (p.confidence !== "high" || p.direction !== "bullish" || p.loopStock) continue;
    if (!cool("pred:" + p.token)) continue;
    out.push({ category: "predictive_breakout", symbol: p.token, triggers: [p.token + " high-confidence bullish order-flow signal: " + p.reason] });
  }
  return out;
}

function detectTriggerSource() {
  if (process.env.TRIGGER_SOURCE) return process.env.TRIGGER_SOURCE;
  const ev = process.env.GITHUB_EVENT_NAME || "";
  if (ev === "schedule") return "schedule";
  if (ev === "workflow_dispatch") return process.env.TRIGGER_LABEL || "workflow_dispatch";
  return ev || "local";
}

async function writePublicFeed({ state, now, alerts, dexRes, whaleRes, trendRes, newsRes, intel, marketFactors, chainRes, baseTrending, dipRes }) {
  // Reuse cached GeckoTerminal trades from the intel scan instead of extra GT calls (avoids 429s).
  try {
    const { gtGet } = await import("./intel.mjs");
    const pools = new Map([...SMART_MONEY_TOKENS, ...MARKET_MOVE_TOKENS].map((t) => [t.symbol, t.pool]));
    for (const row of dexRes.snapshot || []) {
      if (row.netLarge20mUsd != null || !pools.get(row.symbol)) continue;
      const d = await gtGet("/networks/base/pools/" + pools.get(row.symbol).toLowerCase() + "/trades");
      let b = 0, sl = 0;
      for (const t of d?.data || []) {
        const a = t?.attributes;
        if (!a || a.is_anomalous) continue;
        const ts = Date.parse(a.block_timestamp || "");
        const vol = Number(a.volume_in_usd || 0);
        if (!Number.isFinite(ts) || now - ts > FRESH_TRADE_WINDOW_MS || vol < 1000) continue;
        if (a.kind === "buy") b += vol; else if (a.kind === "sell") sl += vol;
      }
      row.netLarge20mUsd = Math.round(b - sl);
    }
  } catch (err) {
    console.warn("[FEED] snapshot flow fill skipped:", err.message);
  }
  const { prevAlerts: prev, prevNews } = await loadPreviousPublicFeed(state);
  const fresh = alerts.map((a) => toPublicAlert(a, now));
  const seen = new Set();
  const merged = [];
  for (const a of [...fresh, ...prev]) {
    if (!a || !a.ts) continue;
    const key = `${a.type}|${a.ts}|${a.headline || a.title || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      type: a.type ?? null,
      ts: a.ts,
      symbol: a.symbol ?? null,
      headline: a.headline ?? a.title ?? "",
      title: a.title ?? a.headline ?? "",
      summary: a.summary ?? "",
      url: a.url ?? null,
      factors: a.type === "breaking_news" ? tagCatalystFactors(a.headline || a.title || "") : undefined,
    });
  }
  merged.sort((x, y) => Date.parse(y.ts) - Date.parse(x.ts));
  const recentAlerts = merged.slice(0, MAX_PUBLIC_ALERTS);
  state.publicRecentAlerts = recentAlerts;

  // Merge rolling 48h deduplicated breaking news & catalysts (keeps latest 30)
  const newsCandidates = [
    ...(Array.isArray(newsRes?.recentNews) ? newsRes.recentNews : []),
    ...prevNews,
  ];
  const seenNewsKeys = new Set();
  const mergedNews = [];
  for (const n of newsCandidates) {
    if (!n || !n.title) continue;
    const pubMs = Date.parse(n.publishedAt || "");
    if (!Number.isFinite(pubMs) || now - pubMs > NEWS_FEED_MAX_AGE_MS) continue;
    const titleKey = normalizeHeadline(n.title);
    const urlKey = n.url ? String(n.url).split("?")[0] : "";
    if (!titleKey || seenNewsKeys.has(titleKey) || (urlKey && seenNewsKeys.has(urlKey))) continue;
    seenNewsKeys.add(titleKey);
    if (urlKey) seenNewsKeys.add(urlKey);
    const text = `${n.title} ${n.summary || ""}`;
    const relatedTokens = Array.isArray(n.relatedTokens) && n.relatedTokens.length > 0
      ? n.relatedTokens
      : extractRelatedTokens(text);
    const catalysts = Array.isArray(n.catalysts) ? n.catalysts : [];
    mergedNews.push({
      id: n.id || crypto.createHash("sha256").update(titleKey).digest("hex").slice(0, 16),
      title: String(n.title),
      source: String(n.source || "Market News"),
      publishedAt: new Date(pubMs).toISOString(),
      summary: String(n.summary || ""),
      category: String(n.category || catalysts[0] || "market_news"),
      catalysts,
      relatedTokens,
      url: n.url ? String(n.url) : null,
    });
  }
  mergedNews.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  // Keep a balanced mix across feeds (max 14 from any single source so crypto/macro news stay visible alongside stocks)
  const perSource = new Map();
  const publicNews = [];
  for (const item of mergedNews) {
    if (publicNews.length >= MAX_PUBLIC_NEWS) break;
    const cnt = perSource.get(item.source) || 0;
    if (cnt >= 14) continue;
    perSource.set(item.source, cnt + 1);
    publicNews.push(item);
  }
  state.publicNews = publicNews;

  // Enrich marketFactors.catalysts with top rolling news items if empty/sparse
  if (marketFactors && Array.isArray(marketFactors.catalysts) && marketFactors.catalysts.length < 6) {
    const seenCat = new Set(marketFactors.catalysts.map((c) => normalizeHeadline(c.title || "")));
    const counts = { ...(marketFactors.catalystCounts || {}) };
    for (const n of publicNews) {
      if (marketFactors.catalysts.length >= 12) break;
      const k = normalizeHeadline(n.title);
      if (seenCat.has(k)) continue;
      const factors = tagCatalystFactors(`${n.title} ${n.summary}`);
      if (!factors.length) continue;
      seenCat.add(k);
      for (const f of factors) counts[f] = (counts[f] || 0) + 1;
      marketFactors.catalysts.push({ title: n.title, factors, url: n.url, source: n.source, publishedAt: n.publishedAt });
    }
    marketFactors.catalystCounts = counts;
  }

  const feed = {
    updatedAt: new Date(now).toISOString(),
    runId: process.env.GITHUB_RUN_ID || null,
    summary: {
      tokensScanned: dexRes.checkedTokens || 0,
      whalesScanned: whaleRes.whalesChecked || 0,
      trendingScanned: trendRes.trendingChecked || 0,
      feedsOk: newsRes.feedsOk || 0,
      alertsThisRun: alerts.length,
    },
    recentAlerts,
    news: publicNews,
    tokenSnapshot: dexRes.snapshot || [],
    topTrending: baseTrending || (trendRes.topTrending || []).map((t) => ({ chain: "base", ...t })),
    trendingByChain: [...(baseTrending || []), ...((chainRes && chainRes.trending) || [])],
    triggerSource: detectTriggerSource(),
    trades: (intel?.trades || []).map(({ txHash, maker, ...t }) => t),
    arbs: intel?.arbs || [],
    predictiveSignals: intel?.predictiveSignals || [],
    marketFactors: marketFactors || null,
    chains: ["base", "ethereum", "solana", "arbitrum", "bsc"],
    chainCoverage: { base: { largeTrades: (intel?.trades || []).filter((t) => t.chain === "base").length }, ...((chainRes && chainRes.coverage) || {}) },
    gtStats: gtStats(),
    dipWatch: dipRes?.watch ? { updatedAt: new Date(now).toISOString(), tokens: dipRes.watch } : (state.dipWatch?.tokens ? { updatedAt: new Date(state.dipWatch.at).toISOString(), tokens: state.dipWatch.tokens } : null),
  };
  fs.mkdirSync(PUBLIC_FEED_DIR, { recursive: true });
  fs.writeFileSync(PUBLIC_FEED_FILE, JSON.stringify(feed, null, 2) + "\n", "utf8");
  console.log(`[FEED] Wrote ${PUBLIC_FEED_FILE} (${recentAlerts.length} recent alerts, ${publicNews.length} news, ${feed.tokenSnapshot.length} tokens)`);
}


// ---------------------------------------------------------------------------
// Dip-bounce alerts + selective trading webhook (Andy, Dec 22 2026 dip strategy)
// ---------------------------------------------------------------------------
const DIP_COOLDOWN_MS = 6 * 60 * 60 * 1000;      // dip_bounce: once per token per ~6h
const LARGE_MOVE_COOLDOWN_MS = 6 * 60 * 60 * 1000; // large_move (exit watch): once per token per ~6h
const LARGE_MOVE_PCT = 2.5;
const DIP_NEWS_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const CANDLE_CACHE_MS = 25 * 60 * 1000;

// Liquid Base tokens + tradeable tokenized stocks. Excluded loop stocks and YOUCOG are never scanned.
const DIP_TOKENS = [
  ...SMART_MONEY_TOKENS.map((t) => ({ ...t, isStock: ["METAc", "GOOGLc"].includes(t.symbol) })),
];

function dipStateInit(state) {
  state.dipSent = state.dipSent || {};
  state.largeMoveSent = state.largeMoveSent || {};
  state.dipNewsSent = state.dipNewsSent || {};
  state.candleCache = state.candleCache || {};
  state.dipWatch = state.dipWatch || {};
  state.webhookTokenSent = state.webhookTokenSent || {};
}

async function fetchCandles15m(state, cfg, now) {
  const key = cfg.symbol;
  const cached = state.candleCache[key];
  if (cached && now - cached.at < CANDLE_CACHE_MS && Array.isArray(cached.c) && cached.c.length) return cached.c;
  const { gtGet } = await import("./intel.mjs");
  const pool = cfg.pool.toLowerCase();
  const d = await gtGet(`/networks/base/pools/${pool}/ohlcv/minute?aggregate=15&limit=700&currency=usd&token=${cfg.token.toLowerCase()}`);
  const baseAddr = String(d?.meta?.base?.address || "").toLowerCase();
  if (baseAddr && baseAddr !== cfg.token.toLowerCase()) throw new Error("ohlcv base token mismatch");
  const list = d?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list) || list.length === 0) throw new Error("empty ohlcv");
  const c = list
    .map((x) => ({ t: Number(x[0]) * 1000, o: Number(x[1]), h: Number(x[2]), l: Number(x[3]), c: Number(x[4]) }))
    .filter((x) => Number.isFinite(x.t) && x.h > 0 && x.l > 0 && x.c > 0);
  state.candleCache[key] = { at: now, c };
  return c;
}

async function tokenLiquidityUsd(cfg, primaryPair) {
  let best = Number(primaryPair?.liquidity?.usd || 0);
  try {
    const ps = await fetchJson(`https://api.dexscreener.com/token-pairs/v1/base/${cfg.token}`, {}, 1);
    if (Array.isArray(ps)) {
      const sum = ps
        .filter((p) => p?.chainId === "base" && Number(p.liquidity?.usd || 0) >= 10000)
        .reduce((s, p) => s + Number(p.liquidity?.usd || 0), 0);
      best = Math.max(best, sum);
    }
  } catch (err) {
    console.warn(`[DIP] token liquidity lookup failed for ${cfg.symbol}: ${err.message}`);
  }
  return best;
}

/**
 * Scans liquid Base tokens / tokenized stocks for dip bottoms and large 1h moves.
 * Returns { alerts, largeMoves, watch } — all published to the feed; webhook selection happens in main.
 */
async function scanDipBounces(state, now) {
  dipStateInit(state);
  const alerts = [];
  const largeMoves = [];
  const watch = [];
  const webhookDipCandidates = [];
  const largeMoveGates = new Map();
  const tokens = DIP_TOKENS.filter((t) => !isDipExcluded(t.symbol, t.token) && !isXrpToken(t.symbol, t.token));
  let pairs = [];
  try {
    const data = await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/base/${tokens.map((t) => t.pool).join(",")}`, {}, 1);
    pairs = Array.isArray(data?.pairs) ? data.pairs : [];
  } catch (err) {
    console.error("[DIP] DexScreener pair fetch failed:", err.message);
  }

  for (const cfg of tokens) {
    const pair = pairs.find((p) => String(p?.pairAddress || "").toLowerCase() === cfg.pool.toLowerCase()) || null;
    const priceUsd = Number(pair?.priceUsd || 0);
    const h1 = pair ? Number(pair.priceChange?.h1 ?? 0) : null;
    const h24 = pair ? Number(pair.priceChange?.h24 ?? 0) : null;
    const row = { symbol: cfg.symbol, isStock: !!cfg.isStock, priceUsd: priceUsd || null, h1, h24, inDip: false, fire: false, reason: null };

    // Exit watch: large 1h move in a tradeable non-excluded token (feed always; webhook deduped).
    if (pair && h1 != null && Math.abs(h1) >= LARGE_MOVE_PCT) {
      largeMoves.push({
        category: "large_move",
        symbol: cfg.symbol,
        tokenAddress: cfg.token,
        poolAddress: cfg.pool,
        priceUsd,
        priceChange: { m5: Number(pair.priceChange?.m5 ?? 0), h1, h24 },
        direction: h1 > 0 ? "up" : "down",
        triggers: [`${cfg.symbol} moved ${h1 > 0 ? "+" : ""}${h1}% in 1h (exit/entry watch for the dip strategy)`],
      });
    }

    if (!pair || !(priceUsd > 0)) {
      row.reason = "pair_unavailable";
      watch.push(row);
      continue;
    }

    let candles = null;
    try {
      candles = await fetchCandles15m(state, cfg, now);
    } catch (err) {
      row.reason = "candles_unavailable";
      console.warn(`[DIP] ${cfg.symbol}: candles unavailable (${err.message}); not evaluating dip.`);
      watch.push(row);
      continue;
    }

    const liquidityUsd = await tokenLiquidityUsd(cfg, pair);
    const flow = { h1Buys: pair.txns?.h1?.buys, h1Sells: pair.txns?.h1?.sells, largeNet1hUsd: null };
    let res = evaluateDipBounce({ candles, now, priceUsd, isStock: !!cfg.isStock, liquidityUsd, flow });
    const m5 = Number(pair.priceChange?.m5 ?? 0);
    const isLargeMove = h1 != null && Math.abs(h1) >= LARGE_MOVE_PCT;
    let largeFlowOk = false;
    let largeBuyTimes = [];
    let largeTradeTimes = [];

    // Fetch >=$1k trades when the feed dip qualifies, or when a large_move may reach the webhook.
    if (res.fire || isLargeMove) {
      try {
        const st = await fetchPoolLargeTrades(cfg.pool, now);
        largeFlowOk = true;
        largeBuyTimes = st.largeBuyTimes || [];
        largeTradeTimes = st.largeTradeTimes || [];
        if (res.fire) {
          flow.largeNet1hUsd = st.buyUsd1h - st.sellUsd1h;
          res = evaluateDipBounce({ candles, now, priceUsd, isStock: !!cfg.isStock, liquidityUsd, flow });
        } else {
          flow.largeNet1hUsd = st.buyUsd1h - st.sellUsd1h;
        }
      } catch (err) {
        console.warn(`[DIP] ${cfg.symbol}: large-trade flow unavailable (${err.message}); using DexScreener h1 counts only.`);
      }
    }

    Object.assign(row, {
      inDip: !!res.inDip,
      fire: !!res.fire,
      reason: res.reason,
      liquidityUsd: Math.round(liquidityUsd),
      drawdownPct: res.metrics?.drawdownPct ?? null,
      refHigh: res.metrics?.refHigh ?? null,
      dipLow: res.metrics?.dipLow ?? null,
      lowAgeMin: res.metrics?.lowAgeMin ?? null,
      bounceFromLowPct: res.metrics?.bounceFromLowPct ?? null,
      bounceFracOfDrop: res.metrics?.bounceFracOfDrop ?? null,
      higherLow: res.metrics?.higherLow ?? null,
      drawdownFrom24hHighPct: res.metrics?.drawdownFrom24hHighPct ?? null,
      m5,
      h1Buys: pair.txns?.h1?.buys ?? null,
      h1Sells: pair.txns?.h1?.sells ?? null,
      largeNet1hUsd: flow.largeNet1hUsd == null ? null : Math.round(flow.largeNet1hUsd),
      largeFlowOk,
      largeBuyCount1h: largeBuyTimes.length,
      largeTradeCount1h: largeTradeTimes.length,
    });
    console.log(`[DIP] ${cfg.symbol}: px=${priceUsd} dd=${row.drawdownPct}% liq=$${row.liquidityUsd} inDip=${row.inDip} fire=${row.fire} (${row.reason}) h1=${row.h1Buys}B/${row.h1Sells}S`);

    // Webhook candidate uses the live evaluation even when the public-feed alert is deduped.
    if (res.fire) {
      const m = res.metrics;
      webhookDipCandidates.push({
        alert: {
          category: "dip_bounce",
          symbol: cfg.symbol,
          tokenAddress: cfg.token,
          poolAddress: cfg.pool,
          priceUsd,
          priceChange: { m5, h1, h24 },
          liquidityUsd: Math.round(liquidityUsd),
          dip: m,
          h1Txns: { buys: flow.h1Buys, sells: flow.h1Sells },
          triggers: [
            `${cfg.symbol} is ${m.drawdownPct}% under its ${m.refHighAt.slice(0, 16).replace("T", " ")} UTC 7d high $${Number(m.refHigh.toPrecision(6))}`,
            `Dip low $${Number(m.dipLow.toPrecision(6))} held for ${m.lowAgeMin}m; bounce +${m.bounceFromLowPct}% off the low (${Math.round(m.bounceFracOfDrop * 100)}% of the drop)${m.higherLow ? ", higher low confirmed" : ""}`,
            `Recent buying outweighs selling: 1h ${flow.h1Buys} buys vs ${flow.h1Sells} sells${flow.largeNet1hUsd == null ? "" : `, >=$1k trades net $${Math.round(flow.largeNet1hUsd)}`}`,
            `Liquidity ~$${Math.round(liquidityUsd).toLocaleString("en-US")}`,
          ],
        },
        gate: {
          symbol: cfg.symbol,
          tokenAddress: cfg.token,
          fire: true,
          higherLow: m.higherLow,
          drawdownFrom24hHighPct: m.drawdownFrom24hHighPct,
          largeNet1hUsd: flow.largeNet1hUsd,
          largeFlowOk,
          largeBuyTimes,
          m5,
          h1,
          h1Buys: flow.h1Buys,
          h1Sells: flow.h1Sells,
        },
      });
    }

    if (isLargeMove) {
      largeMoveGates.set(cfg.symbol, {
        symbol: cfg.symbol,
        tokenAddress: cfg.token,
        drawdownFrom24hHighPct: res.metrics?.drawdownFrom24hHighPct ?? null,
        higherLow: res.metrics?.higherLow ?? null,
        largeNet1hUsd: flow.largeNet1hUsd,
        largeFlowOk,
        largeBuyTimes,
        largeTradeTimes,
        m5,
        h1,
      });
    }

    if (res.fire) {
      const m = res.metrics;
      const last = state.dipSent[cfg.symbol] || 0;
      if (now - last < DIP_COOLDOWN_MS) {
        row.reason = "dip_bounce_dedup_6h";
        console.log(`[DIP] ${cfg.symbol} dip_bounce deduplicated (last ${Math.round((now - last) / 60000)}m ago).`);
      } else {
        state.dipSent[cfg.symbol] = now;
        alerts.push({
          category: "dip_bounce",
          symbol: cfg.symbol,
          tokenAddress: cfg.token,
          poolAddress: cfg.pool,
          priceUsd,
          priceChange: { m5: Number(pair.priceChange?.m5 ?? 0), h1, h24 },
          liquidityUsd: Math.round(liquidityUsd),
          dip: m,
          h1Txns: { buys: flow.h1Buys, sells: flow.h1Sells },
          triggers: [
            `${cfg.symbol} is ${m.drawdownPct}% under its ${m.refHighAt.slice(0, 16).replace("T", " ")} UTC 7d high $${Number(m.refHigh.toPrecision(6))}`,
            `Dip low $${Number(m.dipLow.toPrecision(6))} held for ${m.lowAgeMin}m; bounce +${m.bounceFromLowPct}% off the low (${Math.round(m.bounceFracOfDrop * 100)}% of the drop)${m.higherLow ? ", higher low confirmed" : ""}`,
            `Recent buying outweighs selling: 1h ${flow.h1Buys} buys vs ${flow.h1Sells} sells${flow.largeNet1hUsd == null ? "" : `, >=$1k trades net $${Math.round(flow.largeNet1hUsd)}`}`,
            `Liquidity ~$${Math.round(liquidityUsd).toLocaleString("en-US")}`,
          ],
        });
      }
    }
    watch.push(row);
  }
  state.dipWatch = { at: now, tokens: watch };
  return { alerts, largeMoves, watch, webhookDipCandidates, largeMoveGates };
}

const OPINION_RE = /\b(opinion|op-ed|analysis:|why (?:i|we)\b|should you|could (?:surge|soar|rally|hit|reach)|price prediction|analysts? (?:says?|expects?|predicts?)|here's why|might be|sees|expects?|forecasts?|outlook)\b/i;
const RALLY_RE = /\b(rally|rallies|rallying|rebound(?:s|ed|ing)?|bounc(?:e|es|ed|ing)|surge[sd]?|surging|soar(?:s|ed|ing)?|jump(?:s|ed)?|climb(?:s|ed|ing)?|rise[sn]?|rising|rose|gain(?:s|ed|ing)?|upgrade[sd]?|bullish|recover(?:s|y|ed|ing)?|breakout|upside|record high|all-time high|beat(?:s)? estimates|raises? guidance|buyback)\b/i;
const BEARISH_RE = /\b(sell(?:s|ing)?|sold|dump(?:s|ed|ing)?|plunge[sd]?|slump(?:s|ed)?|drop(?:s|ped)?|fall(?:s|ing)?|fell|sink(?:s|ing)?|tumble[sd]?|slide[sd]?|sliding|downgrade[sd]?|bearish|investigation|probe|lawsuit|sues|wind-?down|shutdown|hack(?:ed)?|exploit|outflows?|liquidat(?:e|es|ed|ion|ions)|crash(?:es|ed)?|warning)\b/i;
const NAMED_BUYER_RE = /\b(blackrock|fidelity|grayscale|microstrategy|strategy(?: inc)?|saylor|ark invest|cathie wood|vanguard|jpmorgan|jp morgan|goldman(?: sachs)?|morgan stanley|citadel|millennium|berkshire|bitwise|vaneck|franklin templeton|coinbase|tesla|sovereign wealth|treasury company|whale)\b/i;
const BUY_OR_FILING_RE = /\b(buys?|bought|buying|purchas(?:e|es|ed|ing)|acquir(?:e|es|ed)|accumulat(?:e|es|ed|ing)|adds?|added|increas(?:es|ed) (?:its )?(?:stake|holdings)|stake|13f|13-f|13d|form 4|sec filing|fil(?:es|ed|ing)|disclos(?:es|ed)|inflows?)\b/i;
const TRADEABLE_NEWS_SYMBOLS = new Set(["METAc", "GOOGLc", "cbBTC", "WETH", "AERO", "MORPHO", "VIRTUAL", "PENDLE"]);

/**
 * Select which alerts go to the trading webhook. Everything else stays feed-only.
 */
function selectWebhookAlerts({ alerts, dipRes, newsRes, state, now }) {
  dipStateInit(state);
  const out = [];
  const sentTokens = new Set();
  const tokenCooling = (sym) => {
    const last = state.webhookTokenSent[sym] || 0;
    return now - last < WEBHOOK_GATE.tokenCooldownMs;
  };
  const markToken = (sym) => {
    state.webhookTokenSent[sym] = now;
    sentTokens.add(sym);
  };

  for (const c of dipRes.webhookDipCandidates || []) {
    const a = c.alert;
    const gate = webhookDipBounceGate(c.gate);
    if (!gate.ok) {
      console.log(`[WEBHOOK] drop dip_bounce:${a.symbol} (${gate.reason})`);
      continue;
    }
    if (tokenCooling(a.symbol) || sentTokens.has(a.symbol)) {
      console.log(`[WEBHOOK] drop dip_bounce:${a.symbol} (token_cooldown_6h)`);
      continue;
    }
    markToken(a.symbol);
    out.push(a);
  }

  for (const a of dipRes.largeMoves || []) {
    const gate = webhookLargeMoveGate({ ...a, ...(dipRes.largeMoveGates?.get(a.symbol) || {}) });
    if (!gate.ok) {
      console.log(`[WEBHOOK] drop large_move:${a.symbol} (${gate.reason})`);
      continue;
    }
    const last = state.largeMoveSent[a.symbol] || 0;
    if (now - last < LARGE_MOVE_COOLDOWN_MS || tokenCooling(a.symbol) || sentTokens.has(a.symbol)) {
      console.log(`[WEBHOOK] drop large_move:${a.symbol} (token_cooldown_6h)`);
      continue;
    }
    state.largeMoveSent[a.symbol] = now;
    markToken(a.symbol);
    out.push(a);
  }

  const inDip = new Set((dipRes.watch || []).filter((w) => w.inDip).map((w) => w.symbol));
  const candidates = [
    ...(alerts || []).filter((a) => a.category === "breaking_news").map((a) => ({
      title: a.title, link: a.link, source: a.source, publishedAt: a.publishedAt, summary: a.summary,
      relatedTokens: a.relatedTokens || [], catalysts: a.catalysts || [], original: a,
    })),
    ...(newsRes?.recentNews || [])
      .filter((n) => now - Date.parse(n.publishedAt || "") <= 60 * 60 * 1000)
      .map((n) => ({ title: n.title, link: n.url, source: n.source, publishedAt: n.publishedAt, summary: n.summary,
        relatedTokens: n.relatedTokens || [], catalysts: n.catalysts || [], original: null })),
  ];
  for (const n of candidates) {
    const text = `${n.title || ""} ${n.summary || ""}`;
    if (OPINION_RE.test(n.title || "")) continue;
    const related = (n.relatedTokens.length ? n.relatedTokens : extractRelatedTokens(text))
      .filter((s) => TRADEABLE_NEWS_SYMBOLS.has(s) && !isDipExcluded(s));
    if (!related.length) continue;
    const dipMatch = related.filter((s) => inDip.has(s));
    const credibleBuyer = NAMED_BUYER_RE.test(text) && BUY_OR_FILING_RE.test(text) && !BEARISH_RE.test(n.title || "");
    // Dip-token news must be rally chatter (rally/rebound/upgrade wording) and not bearish.
    const rallyChatter = dipMatch.length > 0 && RALLY_RE.test(text) && !BEARISH_RE.test(n.title || "");
    if (!rallyChatter && !credibleBuyer) continue;
    const key = normalizeHeadline(n.title || "");
    if (!key || now - (state.dipNewsSent[key] || 0) < DIP_NEWS_COOLDOWN_MS) continue;
    state.dipNewsSent[key] = now;
    out.push({
      ...(n.original || {
        category: "breaking_news", source: n.source, title: n.title, link: n.link,
        publishedAt: n.publishedAt, summary: n.summary, catalysts: n.catalysts, relatedTokens: n.relatedTokens,
      }),
      webhookReason: rallyChatter ? `rally_chatter_on_token_in_dip:${dipMatch.join(",")}` : `credible_named_buyer_or_filing:${related.join(",")}`,
    });
  }
  return out;
}

async function main() {
  const startedAt = Date.now();
  const now = startedAt;
  const state = loadState();

  // Run DEX core scan, whale RPC scan, and RSS feeds concurrently;
  // trending pool scan runs right after DEX core scan to avoid GeckoTerminal 429s.
  const factorsPromise = scanMarketFactors({ now, newsItems: [] }).catch((err) => {
    console.warn("[FACTORS] failed:", err.message);
    return null;
  });
  const [dexRes, whaleRes, newsRes] = await Promise.all([
    scanDexFlows(state, now),
    scanWhaleWallets(state, now),
    scanNewsFeeds(state, now),
  ]);

  const trendRes = await scanTrendingPools(state, now);

  let intel = { trades: [], arbs: [], predictiveSignals: [], whaleSwaps: [] };
  try {
    intel = await scanTradesArbsPredictive({
      whales: loadWhales(),
      snapshot: dexRes.snapshot || [],
      newsAlerts: [...(newsRes.alerts || []), ...(state.publicRecentAlerts || []).filter((a) => a.type === "breaking_news").map((a) => ({ title: a.headline }))],
      now,
      rpcCall,
      baseReadRpc,
    });
  } catch (err) {
    console.warn("[INTEL] scan failed:", err.message);
  }
  let chainRes = { trades: [], arbs: [], predictiveSignals: [], trending: [], coverage: {} };
  try {
    chainRes = await scanOtherChains({ now });
  } catch (err) {
    console.warn("[CHAIN] scan failed:", err.message);
  }
  intel.trades = [...(intel.trades || []), ...chainRes.trades].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  intel.arbs = [...(intel.arbs || []), ...chainRes.arbs];
  intel.predictiveSignals = [...(intel.predictiveSignals || []), ...chainRes.predictiveSignals];
  const baseTrending = (trendRes.topTrending || []).map((t) => ({ chain: "base", ...t }));
  const marketFactors = await factorsPromise;
  if (marketFactors) {
    const items = [
      ...(newsRes.alerts || []),
      ...(state.publicRecentAlerts || []).filter((a) => a.type === "breaking_news").slice(0, 10).map((a) => ({ title: a.headline, link: a.url, publishedAt: a.ts })),
    ];
    const seenT = new Set();
    const counts = {};
    for (const n of items) {
      const title = String(n.title || "");
      if (!title || seenT.has(title)) continue;
      seenT.add(title);
      const factors = tagCatalystFactors(title);
      if (!factors.length) continue;
      for (const f of factors) counts[f] = (counts[f] || 0) + 1;
      marketFactors.catalysts.push({ title, factors, url: n.link || null, source: n.source || null, publishedAt: n.publishedAt || null });
    }
    marketFactors.catalysts = marketFactors.catalysts.slice(0, 12);
    marketFactors.catalystCounts = counts;
  }
  const intelAlerts = buildIntelAlerts(intel, state, now);

  let dipRes = { alerts: [], largeMoves: [], watch: [] };
  try {
    dipRes = await scanDipBounces(state, now);
  } catch (err) {
    console.warn("[DIP] scan failed:", err.message);
  }

  // Everything (including dip_bounce and large_move) is published to the public feed.
  const alerts = [
    ...dexRes.alerts,
    ...whaleRes.alerts,
    ...trendRes.alerts,
    ...newsRes.alerts,
    ...intelAlerts,
    ...dipRes.alerts,
    ...dipRes.largeMoves,
  ];
  // Trading webhook: dip_bounce, large_move exit watch, and qualifying dip/credible-buyer news only.
  let webhookAlerts = [];
  try {
    webhookAlerts = selectWebhookAlerts({ alerts, dipRes, newsRes, state, now });
  } catch (err) {
    console.warn("[WEBHOOK] selection failed:", err.message);
  }
  try {
    await writePublicFeed({ state, now, alerts, dexRes, whaleRes, trendRes, newsRes, intel, marketFactors, chainRes, baseTrending, dipRes });
  } catch (err) {
    console.warn("[FEED] Could not write public feed:", err.message);
  }
  saveState(state, now);

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[SUMMARY] tokens=${dexRes.checkedTokens}, whales=${whaleRes.whalesChecked} (${whaleRes.chunksOk}/${whaleRes.chunksTotal} rpc), trending=${trendRes.trendingChecked} (${trendRes.candidates} cand), feedsOk=${newsRes.feedsOk}/${RSS_FEEDS.length}, alerts=${alerts.length}, elapsed=${elapsedSec}s, testWebhook=${TEST_WEBHOOK}`
  );

  if (TEST_WEBHOOK) {
    try {
    await sendWebhook({
      type: "test",
      silent: true,
      source: "github-actions",
      ts: new Date(now).toISOString(),
      checked: {
        tokens: dexRes.checkedTokens,
        whales: whaleRes.whalesChecked,
        trendingPools: trendRes.trendingChecked,
        feedsOk: newsRes.feedsOk,
        feedsTotal: RSS_FEEDS.length,
      },
    });
    } catch (err) {
      console.warn("[WEBHOOK] test delivery failed:", err.message);
    }
    return;
  }

  console.log(`[SUMMARY] webhook candidates=${webhookAlerts.length} of ${alerts.length} feed alerts: ${webhookAlerts.map((a) => (a.category || "?") + (a.symbol ? ":" + a.symbol : "")).join(", ") || "none"}`);
  if (webhookAlerts.length > 0) {
    try {
      await sendWebhook({
        type: "alerts",
        source: "github-actions",
        ts: new Date(now).toISOString(),
        count: webhookAlerts.length,
        alerts: webhookAlerts,
      });
    } catch (err) {
      // A failed webhook must never fail the scan or block feed publishing.
      console.warn("[WEBHOOK] delivery failed (feed already written):", err.message);
    }
  } else {
    console.log("[SUMMARY] No dip-strategy webhook alerts; skipping webhook.");
  }
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
