/**
 * Dip-bounce detection for the $20 smart-money sleeve (Andy, Dec 22 2026):
 * buy only the bottoms of dips that have stopped falling and started to base/bounce.
 * Pure functions, no network. Candles are 15-minute OHLCV, oldest first:
 *   { t: openTimeMs, o, h, l, c, v }
 */

export const DIP_EXCLUDED_SYMBOLS = new Set(["nvdac", "spcxc", "sndkc", "msftc", "aaplc", "youcog"]);
export const DIP_EXCLUDED_ADDRS = new Set([
  "0xb20000000000000000000078ee7ce2fe4908108c", // NVDAc
  "0xb2000000000000000000007b9fcbd005511acbd5", // SPCXc
  "0xb200000000000000000000397293cb8cda9a10c5", // SNDKc
  "0xb200000000000000000000ab99cfa739e253872b", // MSFTc
  "0xb200000000000000000000c2e324d24d7eecd1fb", // AAPLc
  "0x92bff5d88157114dfc4a0a00f3496aa7e2e7eba3", // YOUCOG
]);

export const DIP_RULES = {
  minLiquidityUsd: 500000,
  minDrawdownPctToken: 4,
  minDrawdownPctStock: 3,
  lookbackMs: 7 * 24 * 3600 * 1000,
  minHistoryMs: 24 * 3600 * 1000,
  noNewLowMs: 60 * 60 * 1000,
  maxLastCandleAgeMs: 45 * 60 * 1000,
  candleMs: 15 * 60 * 1000,
  // Bounce off the low, as a share of the drop from the reference high to the low.
  minBounceFrac: 0.08,
  maxBounceFrac: 0.4, // above this the move has already run up off the bottom
  higherLowMinAbovePct: 0.25, // post-low pullback low must sit >= 0.25% above the low
  higherLowMinRallyPct: 0.6, // ... after a rally of >= 0.6% off the low
};

export function isDipExcluded(symbol, addr) {
  return DIP_EXCLUDED_SYMBOLS.has(String(symbol || "").toLowerCase()) ||
    DIP_EXCLUDED_ADDRS.has(String(addr || "").toLowerCase());
}

const pct = (a, b) => (b ? ((a - b) / b) * 100 : 0);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

/**
 * Measure the dip without the buy/sell flow test.
 * Returns { ok, inDip, reason, metrics }.
 *  - ok=false  : cannot evaluate (no/stale candles) -> never fire
 *  - inDip     : price is >= threshold under its 24h-7d high (used for news matching)
 */
export function measureDip({ candles, now, priceUsd, isStock }) {
  const R = DIP_RULES;
  const cs = (Array.isArray(candles) ? candles : [])
    .filter((c) => c && Number.isFinite(c.t) && c.h > 0 && c.l > 0 && c.c > 0 && c.t + R.candleMs <= now + 60000)
    .filter((c) => c.t >= now - R.lookbackMs)
    .sort((a, b) => a.t - b.t);
  if (cs.length < 48) return { ok: false, inDip: false, reason: "candles_unavailable" };
  const last = cs[cs.length - 1];
  if (now - (last.t + R.candleMs) > R.maxLastCandleAgeMs) return { ok: false, inDip: false, reason: "candles_stale" };
  if (now - cs[0].t < R.minHistoryMs) return { ok: false, inDip: false, reason: "history_under_24h" };

  const price = Number(priceUsd) > 0 ? Number(priceUsd) : last.c;
  let hiIdx = 0;
  for (let i = 1; i < cs.length; i++) if (cs[i].h > cs[hiIdx].h) hiIdx = i;
  const refHigh = cs[hiIdx].h;
  const hi24 = Math.max(...cs.filter((c) => c.t >= now - 24 * 3600 * 1000).map((c) => c.h));
  const dd = ((refHigh - price) / refHigh) * 100;
  const threshold = isStock ? R.minDrawdownPctStock : R.minDrawdownPctToken;

  // Dip low = lowest low since the reference high.
  let loIdx = hiIdx;
  for (let i = hiIdx; i < cs.length; i++) if (cs[i].l < cs[loIdx].l) loIdx = i;
  const low = cs[loIdx].l;
  const lowEndMs = cs[loIdx].t + R.candleMs; // the low could have printed at the end of its candle
  const lowAgeMin = (now - lowEndMs) / 60000;

  const drop = refHigh - low;
  const bounceFrac = drop > 0 ? (price - low) / drop : 0;
  const bounceFromLowPct = pct(price, low);

  // Higher low: a rally off the dip low (>= 0.6%), then a pullback low that holds
  // >= 0.25% above the dip low, and the latest close does not break that pullback low.
  let higherLow = false;
  let higherLowPct = null;
  const post = cs.slice(loIdx + 1);
  if (post.length >= 3) {
    let runHigh = post[0].h;
    let rallied = false;
    let pullLow = Infinity;
    for (let i = 1; i < post.length; i++) {
      if (!rallied) {
        runHigh = Math.max(runHigh, post[i].h);
        if (pct(runHigh, low) >= R.higherLowMinRallyPct) rallied = true;
      } else {
        pullLow = Math.min(pullLow, post[i].l);
        runHigh = Math.max(runHigh, post[i].h);
      }
    }
    if (rallied && Number.isFinite(pullLow)) {
      higherLowPct = pct(pullLow, low);
      const pullIsPullback = pullLow < runHigh * 0.999;
      if (higherLowPct >= R.higherLowMinAbovePct && pullIsPullback && price >= pullLow * 0.998) higherLow = true;
    }
  }

  // Still sliding: the dip low printed inside the last 60 minutes.
  const newLowInLastHour = lowEndMs > now - R.noNewLowMs;
  const last3 = cs.slice(-3);
  const steppingLower = last3.length === 3 && last3[2].c < last3[1].c && last3[1].c < last3[0].c &&
    pct(last3[2].c, last3[0].o) <= -0.5;
  const nearLow = bounceFrac < R.minBounceFrac;

  const metrics = {
    priceUsd: price,
    refHigh,
    refHighAt: new Date(cs[hiIdx].t).toISOString(),
    high24h: hi24,
    drawdownPct: r2(dd),
    drawdownFrom24hHighPct: r2(((hi24 - price) / hi24) * 100),
    thresholdPct: threshold,
    dipLow: low,
    dipLowAt: new Date(cs[loIdx].t).toISOString(),
    lowAgeMin: Math.round(lowAgeMin),
    bounceFromLowPct: r2(bounceFromLowPct),
    bounceFracOfDrop: r2(bounceFrac),
    higherLow,
    higherLowAboveLowPct: r2(higherLowPct),
    candles: cs.length,
    historyHours: r2((now - cs[0].t) / 3600000),
  };

  const inDip = dd >= threshold;
  let reason = null;
  if (!inDip) reason = "not_in_dip";
  else if (newLowInLastHour) reason = "still_sliding_new_low_within_60m";
  else if (steppingLower) reason = "still_sliding_lower_closes";
  else if (nearLow) reason = "no_bounce_yet";
  else if (!(bounceFrac >= R.minBounceFrac && (higherLow || bounceFrac >= R.minBounceFrac * 1.5))) reason = "no_higher_low_or_bounce";
  else if (bounceFrac > R.maxBounceFrac) reason = "already_run_up";
  return { ok: true, inDip, based: inDip && !reason, reason, metrics };
}

/**
 * Full dip_bounce decision.
 * flow: { h1Buys, h1Sells, largeNet1hUsd } from DexScreener / GeckoTerminal.
 */
export function evaluateDipBounce({ candles, now, priceUsd, isStock, liquidityUsd, flow }) {
  const m = measureDip({ candles, now, priceUsd, isStock });
  if (!m.ok) return { fire: false, inDip: false, reason: m.reason, metrics: m.metrics || null };
  const metrics = { ...m.metrics, liquidityUsd: Math.round(Number(liquidityUsd) || 0) };
  if (!(Number(liquidityUsd) >= DIP_RULES.minLiquidityUsd)) {
    return { fire: false, inDip: m.inDip, reason: m.inDip ? "liquidity_below_500k" : m.reason, metrics };
  }
  if (!m.based) return { fire: false, inDip: m.inDip, reason: m.reason, metrics };

  const b = Number(flow?.h1Buys);
  const s = Number(flow?.h1Sells);
  if (!Number.isFinite(b) || !Number.isFinite(s) || b + s === 0) {
    return { fire: false, inDip: true, reason: "flow_unavailable", metrics };
  }
  metrics.h1Buys = b;
  metrics.h1Sells = s;
  if (flow?.largeNet1hUsd != null) metrics.largeNet1hUsd = Math.round(flow.largeNet1hUsd);
  const countsOk = b > s;
  const largeOk = flow?.largeNet1hUsd == null || flow.largeNet1hUsd >= 0;
  if (!countsOk || !largeOk) return { fire: false, inDip: true, reason: "selling_outweighs_buying", metrics };
  return { fire: true, inDip: true, reason: "dip_bounce", metrics };
}
