#!/usr/bin/env node
/**
 * Zero-dependency Base smart-money flow & breaking market news watcher.
 * Polls public DexScreener, GeckoTerminal, and RSS feeds and fires a signed
 * HMAC-SHA256 webhook only when high-conviction setups or breaking catalysts hit.
 */

import crypto from "node:crypto";
import fs from "node:fs";

const STATE_FILE = process.env.STATE_FILE || ".watcher-state.json";
const WEBHOOK_URL = process.env.WEBHOOK_URL || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
const TEST_WEBHOOK = String(process.env.TEST_WEBHOOK || "").toLowerCase() === "true";
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";

const TOKEN_COOLDOWN_MS = 90 * 60 * 1000; // 90 minutes per token
const NEWS_MAX_AGE_MS = 30 * 60 * 1000;   // Only items published within last 30 min
const NEWS_PRUNE_MS = 48 * 60 * 60 * 1000; // Keep seen news hashes for 48h

// Verified Base mainnet token & primary liquidity pool addresses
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
    pool: "0x6c561b446416e1a00e8e93e221854d6ea4171372",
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

// Info-only move alerts (>3% 1h move) — never emits smart_money buy triggers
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

// Tracked entities / macro relevance filter for broad general-news feeds
const RELEVANCE_RE = /\b(nvda|nvidia|sndk|sandisk|spacex|starship|aapl|apple|msft|microsoft|meta|googl|alphabet|google|bitcoin|btc|ethereum|eth|coinbase|base chain|morpho|aerodrome|aero|pendle|virtuals|federal reserve|\bfed\b|fomc|powell|cpi|inflation|tariff|export ban|sec|etf|nasdaq|s&p 500)\b/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        tokenCooldowns: parsed.tokenCooldowns || {},
        seenNews: parsed.seenNews || {},
      };
    }
  } catch (err) {
    console.warn("Could not read state file, starting fresh:", err.message);
  }
  return { tokenCooldowns: {}, seenNews: {} };
}

function saveState(state, now) {
  // Prune expired entries
  for (const [sym, ts] of Object.entries(state.tokenCooldowns)) {
    if (now - ts > TOKEN_COOLDOWN_MS * 4) delete state.tokenCooldowns[sym];
  }
  for (const [hash, ts] of Object.entries(state.seenNews)) {
    if (now - ts > NEWS_PRUNE_MS) delete state.seenNews[hash];
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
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

async function scanDexFlows(state, now) {
  const alerts = [];
  const allTokens = [...SMART_MONEY_TOKENS, ...MARKET_MOVE_TOKENS];
  const addrList = allTokens.map((t) => t.token).join(",");

  let pairs = [];
  try {
    const data = await fetchJson(`https://api.dexscreener.com/tokens/v1/base/${addrList}`, {}, 1);
    pairs = Array.isArray(data) ? data : [];
  } catch (err) {
    console.error("DexScreener batch fetch failed:", err.message);
    return { alerts, checkedTokens: 0 };
  }

  // Index highest-liquidity Base pair per token address
  const bestByToken = new Map();
  for (const p of pairs) {
    const baseAddr = p?.baseToken?.address?.toLowerCase();
    if (!baseAddr) continue;
    const prev = bestByToken.get(baseAddr);
    if (!prev || (p.liquidity?.usd || 0) > (prev.liquidity?.usd || 0)) {
      bestByToken.set(baseAddr, p);
    }
  }

  let geckoCalls = 0;

  // 1. Smart-money sleeve tokens
  for (const cfg of SMART_MONEY_TOKENS) {
    const pair = bestByToken.get(cfg.token.toLowerCase());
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

    // Price action gate: never alert on sliding tokens
    if (m5 < 0 || h1 < 0.5) continue;

    // Cooldown check
    const lastAlert = state.tokenCooldowns[cfg.symbol] || 0;
    if (now - lastAlert < TOKEN_COOLDOWN_MS) {
      console.log(`[DEX] ${cfg.symbol} on cooldown, skipping.`);
      continue;
    }

    // Fetch GeckoTerminal recent large trades (>= $1,000) for qualifying green tokens
    let largeBuyUsd = 0;
    let largeSellUsd = 0;
    let largeBuyCount = 0;
    let largeSellCount = 0;
    const largeBuyers = new Set();

    try {
      if (geckoCalls > 0) await sleep(2200);
      geckoCalls++;
      const poolAddr = (cfg.pool || pair.pairAddress).toLowerCase();
      const gtUrl = `https://api.geckoterminal.com/api/v2/networks/base/pools/${poolAddr}/trades?trade_volume_in_usd_greater_than=1000`;
      const td = await fetchJson(gtUrl, { Accept: "application/json;version=20230302" }, 1);
      const trades = td?.data || [];
      const cutoff = now - 60 * 60 * 1000; // Last 60 minutes

      for (const t of trades) {
        const attr = t?.attributes;
        if (!attr || attr.is_anomalous) continue;
        const ts = Date.parse(attr.block_timestamp || "");
        if (!Number.isFinite(ts) || ts < cutoff) continue;
        const vol = Number(attr.volume_in_usd || 0);
        if (vol < 1000) continue;
        if (attr.kind === "buy") {
          largeBuyUsd += vol;
          largeBuyCount++;
          if (attr.tx_from_address) largeBuyers.add(attr.tx_from_address.toLowerCase());
        } else if (attr.kind === "sell") {
          largeSellUsd += vol;
          largeSellCount++;
        }
      }
    } catch (err) {
      console.warn(`[GT] Trades fetch failed for ${cfg.symbol}: ${err.message}`);
    }

    const netLargeUsd = largeBuyUsd - largeSellUsd;
    const whaleFlowHit = largeBuyUsd >= 1.6 * largeSellUsd && netLargeUsd >= 15000;
    const momentumHit = h1 >= 2.5 && h1Buys >= 1.5 * Math.max(1, h1Sells) && h1Vol >= 50000;

    if (whaleFlowHit || momentumHit) {
      const reasons = [];
      if (whaleFlowHit) {
        reasons.push(
          `Large trades (>= $1k, 1h): $${Math.round(largeBuyUsd)} buys (${largeBuyCount}) vs $${Math.round(largeSellUsd)} sells (${largeSellCount}), net +$${Math.round(netLargeUsd)}`
        );
      }
      if (momentumHit) {
        reasons.push(`Momentum: h1 +${h1}%, ${h1Buys}B/${h1Sells}S, h1Vol $${Math.round(h1Vol)}`);
      }

      alerts.push({
        category: "smart_money",
        symbol: cfg.symbol,
        tokenAddress: cfg.token,
        poolAddress: cfg.pool,
        priceUsd,
        priceChange: { m5, h1, h24 },
        h1Txns: { buys: h1Buys, sells: h1Sells },
        h1VolumeUsd: Math.round(h1Vol),
        liquidityUsd: Math.round(liqUsd),
        largeTrades1h: {
          buyUsd: Math.round(largeBuyUsd),
          sellUsd: Math.round(largeSellUsd),
          netUsd: Math.round(netLargeUsd),
          buyCount: largeBuyCount,
          sellCount: largeSellCount,
          uniqueBuyers: largeBuyers.size,
        },
        triggers: reasons,
      });
      state.tokenCooldowns[cfg.symbol] = now;
    }
  }

  // 2. Info-only market_move tokens (>3% 1h move)
  for (const cfg of MARKET_MOVE_TOKENS) {
    const pair = bestByToken.get(cfg.token.toLowerCase());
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

  return { alerts, checkedTokens: allTokens.length };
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
    .replace(/\s+-\s+[^-]+$/, "") // strip trailing publisher suffix in Google News
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function scanNewsFeeds(state, now) {
  const alerts = [];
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

    for (const item of items) {
      const ageMs = now - item.pubMs;
      if (ageMs < -5 * 60 * 1000 || ageMs > NEWS_MAX_AGE_MS) continue;
      freshCount++;

      const text = `${item.title} ${item.description.slice(0, 240)}`;
      const matchedTags = CATALYST_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.tag);
      if (matchedTags.length === 0) continue;

      // Broad general feeds must also match a tracked ticker/asset/macro entity
      if (!feed.targeted && !RELEVANCE_RE.test(text)) continue;

      const normTitle = normalizeHeadline(item.title);
      const titleHash = crypto.createHash("sha256").update(normTitle).digest("hex").slice(0, 24);
      const linkHash = item.link
        ? crypto.createHash("sha256").update(item.link.split("?")[0]).digest("hex").slice(0, 24)
        : titleHash;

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
      });
    }
    console.log(`[RSS] ${feed.name}: ${items.length} items, ${freshCount} fresh (<=30m)`);
  }

  return { alerts, feedsOk };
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

async function main() {
  const now = Date.now();
  const state = loadState();

  const [dexRes, newsRes] = await Promise.all([
    scanDexFlows(state, now),
    scanNewsFeeds(state, now),
  ]);

  const alerts = [...dexRes.alerts, ...newsRes.alerts];
  saveState(state, now);

  console.log(
    `[SUMMARY] tokens=${dexRes.checkedTokens}, feedsOk=${newsRes.feedsOk}/${RSS_FEEDS.length}, alerts=${alerts.length}, testWebhook=${TEST_WEBHOOK}`
  );

  if (TEST_WEBHOOK) {
    await sendWebhook({
      type: "test",
      silent: true,
      source: "github-actions",
      ts: new Date(now).toISOString(),
      checked: {
        tokens: dexRes.checkedTokens,
        feedsOk: newsRes.feedsOk,
        feedsTotal: RSS_FEEDS.length,
      },
    });
    return;
  }

  if (alerts.length > 0) {
    await sendWebhook({
      type: "alerts",
      source: "github-actions",
      ts: new Date(now).toISOString(),
      count: alerts.length,
      alerts,
    });
  } else {
    console.log("[SUMMARY] No qualifying alerts; skipping webhook.");
  }
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
