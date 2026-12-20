/** Lean multi-chain scan (Ethereum, Solana, Arbitrum, BSC) using free GeckoTerminal endpoints. */
import { gtGet } from "./intel.mjs";

const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export const OTHER_CHAINS = [
  { chain: "ethereum", gt: "eth", flagship: { symbol: "WETH", token: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" }, quotes: ["0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "0xdac17f958d2ee523a2206206994597c13d831ec7"], explorer: "https://etherscan.io/tx/" },
  { chain: "solana", gt: "solana", flagship: { symbol: "SOL", token: "So11111111111111111111111111111111111111112" }, quotes: ["So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"], explorer: "https://solscan.io/tx/" },
  { chain: "arbitrum", gt: "arbitrum", flagship: { symbol: "WETH", token: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1" }, quotes: ["0x82af49447d8a07e3bd95bd0d56f35241523fbab1", "0xaf88d065e77c8cc2239327c5edb3a432268e5831", "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9"], explorer: "https://arbiscan.io/tx/" },
  { chain: "bsc", gt: "bsc", flagship: { symbol: "WBNB", token: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c" }, quotes: ["0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", "0x55d398326f99059ff775485246999027b3197955", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d"], explorer: "https://bscscan.com/tx/" },
];

const STABLE_RE = /^(usdc|usdt|usdg|dai|usdbc|usde|susde|usds|pyusd|fdusd|usd1|eurc|frax|lusd|gho|usdt0|susds)(\.|$)/i;
const dexLabel = (id) => String(id || "dex").replace(/[-_](eth|solana|arbitrum|bsc)$/, "").replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).replace(/V(\d)/, "v$1");
const feeOf = (name) => { const m = String(name || "").match(/(\d+(?:\.\d+)?)\s*%/); return m ? Number(m[1]) : 0.3; };
const idAddr = (id) => String(id || "").replace(/^[a-z0-9-]+_/i, "");

export async function scanOtherChains({ now }) {
  const trades = [];
  const arbs = [];
  const predictiveSignals = [];
  const trending = [];
  const coverage = {};

  for (const cfg of OTHER_CHAINS) {
    let pools = [];
    try {
      const d = await gtGet("/networks/" + cfg.gt + "/trending_pools?page=1");
      pools = Array.isArray(d?.data) ? d.data : [];
    } catch (err) {
      console.warn("[CHAIN] " + cfg.chain + " trending failed: " + err.message);
    }
    const parsed = pools.map((p) => {
      const a = p.attributes || {};
      return {
        pool: String(a.address || ""),
        name: String(a.name || ""),
        symbol: String(a.name || "").split("/")[0].trim(),
        base: idAddr(p?.relationships?.base_token?.data?.id),
        dex: dexLabel(p?.relationships?.dex?.data?.id),
        liq: Number(a.reserve_in_usd || 0),
        vol24h: Number(a.volume_usd?.h24 || 0),
        m5: Number(a.price_change_percentage?.m5 ?? 0),
        h1: Number(a.price_change_percentage?.h1 ?? 0),
        h24: Number(a.price_change_percentage?.h24 ?? 0),
        price: Number(a.base_token_price_usd || 0),
        h1Buys: Number(a.transactions?.h1?.buys || 0),
        h1Sells: Number(a.transactions?.h1?.sells || 0),
        m5n: Number(a.transactions?.m5?.buys || 0) + Number(a.transactions?.m5?.sells || 0),
      };
    }).filter((p) => p.pool);

    const liquid = parsed.filter((p) => p.liq >= 100000 && p.liq < 5e8 && !STABLE_RE.test(p.symbol)).sort((a, b) => b.vol24h - a.vol24h);
    for (const p of liquid.slice(0, 5)) {
      trending.push({ chain: cfg.chain, symbol: p.symbol, poolName: p.name, dex: p.dex, priceUsd: p.price, h1: p.h1, h24: p.h24, vol24h: Math.round(p.vol24h), liquidityUsd: Math.round(p.liq), url: "https://www.geckoterminal.com/" + cfg.gt + "/pools/" + p.pool });
    }

    // Flagship cross-DEX spread
    try {
      const d = await gtGet("/networks/" + cfg.gt + "/tokens/" + cfg.flagship.token + "/pools?page=1");
      const tok = cfg.flagship.token.toLowerCase();
      const quotes = new Set(cfg.quotes.map((q) => q.toLowerCase()));
      const cands = [];
      for (const p of d?.data || []) {
        const a = p.attributes || {};
        const base = idAddr(p?.relationships?.base_token?.data?.id).toLowerCase();
        const quote = idAddr(p?.relationships?.quote_token?.data?.id).toLowerCase();
        let price = null, counter = null;
        if (base === tok) { price = Number(a.base_token_price_usd); counter = quote; }
        else if (quote === tok) { price = Number(a.quote_token_price_usd); counter = base; }
        if (!price || !(price > 0) || counter === tok) continue;
        if (!quotes.has(counter)) continue;
        const liq = Number(a.reserve_in_usd || 0);
        if (liq < 100000 || liq > 5e8) continue;
        const m5n = Number(a.transactions?.m5?.buys || 0) + Number(a.transactions?.m5?.sells || 0);
        const h1n = Number(a.transactions?.h1?.buys || 0) + Number(a.transactions?.h1?.sells || 0);
        // Recency guard without extra calls: traded in last 5m, or >= 12 trades in last hour (active pool)
        if (m5n === 0) continue; // stale-pool guard: leg must have traded in the last 5 minutes
        cands.push({ pool: String(a.address), name: a.name, dex: dexLabel(p?.relationships?.dex?.data?.id), price, liq, fee: feeOf(a.name) });
      }
      const med = median(cands.map((c) => c.price));
      const sane = med ? cands.filter((c) => Math.abs(c.price / med - 1) <= 0.02) : [];
      if (sane.length >= 2) {
        const low = sane.reduce((x, y) => (y.price < x.price ? y : x));
        const high = sane.reduce((x, y) => (y.price > x.price ? y : x));
        const gross = (high.price / low.price - 1) * 100;
        const fees = low.fee + high.fee;
        arbs.push({ chain: cfg.chain, type: "cross_dex", token: cfg.flagship.symbol, buyDex: low.dex, buyPoolName: low.name, buyPrice: round(low.price, 3), sellDex: high.dex, sellPoolName: high.name, sellPrice: round(high.price, 3), grossSpreadPct: round(gross, 3), estFeePct: round(fees, 3), netSpreadPct: round(gross - fees, 3), poolsCompared: sane.length, route: low.pool === high.pool ? "no spread" : low.dex + " (" + low.name + ") -> " + high.dex + " (" + high.name + ")", url: "https://www.geckoterminal.com/" + cfg.gt + "/pools/" + low.pool, actionable: gross - fees >= 0.25 });
      } else {
        arbs.push({ chain: cfg.chain, type: "cross_dex", token: cfg.flagship.symbol, poolsCompared: sane.length, note: "Fewer than 2 liquid, recently active pools; no spread computed", actionable: false });
      }
    } catch (err) {
      console.warn("[CHAIN] " + cfg.chain + " flagship pools failed: " + err.message);
    }

    // Large trades + predictive flow on top 2 liquid trending pools
    let tradeCount = 0;
    for (const p of liquid.slice(0, 2)) {
      let rows = [];
      try {
        const d = await gtGet("/networks/" + cfg.gt + "/pools/" + p.pool + "/trades");
        rows = (d?.data || []).map((t) => t?.attributes).filter((a) => a && !a.is_anomalous);
      } catch (err) {
        console.warn("[CHAIN] " + cfg.chain + " trades failed: " + err.message);
        continue;
      }
      const base = p.base.toLowerCase();
      const norm = [];
      for (const a of rows) {
        const ts = Date.parse(a.block_timestamp || "");
        if (!Number.isFinite(ts)) continue;
        const to = String(a.to_token_address || "").toLowerCase();
        const from = String(a.from_token_address || "").toLowerCase();
        let side, price;
        if (to === base) { side = "BUY"; price = Number(a.price_to_in_usd); }
        else if (from === base) { side = "SELL"; price = Number(a.price_from_in_usd); }
        else continue;
        const usd = Number(a.volume_in_usd || 0);
        norm.push({ ts, side, usd, price, maker: String(a.tx_from_address || ""), hash: String(a.tx_hash || "") });
      }
      for (const t of norm) {
        if (t.usd < 10000 || now - t.ts > 6 * 3600000) continue;
        tradeCount++;
        trades.push({ chain: cfg.chain, token: p.symbol, side: t.side, usd: Math.round(t.usd), price: round(t.price, t.price >= 100 ? 2 : 6), dex: p.dex, pool: p.pool, poolUrl: "https://www.geckoterminal.com/" + cfg.gt + "/pools/" + p.pool, makerShort: t.maker ? t.maker.slice(0, 6) + "…" + t.maker.slice(-4) : null, isTrackedWhale: false, whaleLabel: null, timestamp: new Date(t.ts).toISOString(), ageMinutes: Math.max(0, Math.round((now - t.ts) / 60000)), txUrl: cfg.explorer + t.hash, source: "geckoterminal" });
      }
      const w15 = norm.filter((t) => now - t.ts <= 15 * 60000);
      const b = w15.filter((t) => t.side === "BUY").reduce((s, t) => s + t.usd, 0);
      const sl = w15.filter((t) => t.side === "SELL").reduce((s, t) => s + t.usd, 0);
      const imb = b + sl > 0 ? ((b - sl) / (b + sl)) * 100 : 0;
      const bigBuyers = new Set(norm.filter((t) => t.side === "BUY" && t.usd >= 5000 && now - t.ts <= 20 * 60000).map((t) => t.maker)).size;
      let score = 0; let dir = "neutral"; const reasons = [];
      if (w15.length >= 6 && Math.abs(imb) >= 30) { score += Math.abs(imb) >= 55 ? 2 : 1; dir = imb > 0 ? "bullish" : "bearish"; reasons.push("15m " + (imb > 0 ? "buy" : "sell") + " flow imbalance " + (imb > 0 ? "+" : "") + Math.round(imb) + "% ($" + Math.round(b).toLocaleString("en-US") + " buys vs $" + Math.round(sl).toLocaleString("en-US") + " sells)"); }
      if (bigBuyers >= 2) { score += bigBuyers >= 3 ? 2 : 1; if (dir === "neutral") dir = "bullish"; reasons.push(bigBuyers + " distinct large buyers (>= $5k) in 20m"); }
      if (dir === "bullish" && p.h1 >= 3) { score += 1; reasons.push("price 1h +" + p.h1 + "%"); }
      if (score > 0 && dir !== "neutral") {
        predictiveSignals.push({ chain: cfg.chain, token: p.symbol, direction: dir, confidence: score >= 4 ? "high" : score >= 2 ? "medium" : "watch", score, reason: reasons.join("; "), flow: { imbalance15mPct: round(imb, 1), buyUsd15m: Math.round(b), sellUsd15m: Math.round(sl), distinctLargeBuyers20m: bigBuyers }, h1: p.h1, url: "https://www.geckoterminal.com/" + cfg.gt + "/pools/" + p.pool });
      }
    }
    coverage[cfg.chain] = { trendingPools: pools.length, liquidTrending: liquid.length, largeTrades: tradeCount };
    console.log("[CHAIN] " + cfg.chain + ": trending=" + pools.length + " liquid=" + liquid.length + " largeTrades=" + tradeCount);
  }
  return { trades, arbs, predictiveSignals, trending, coverage };
}
