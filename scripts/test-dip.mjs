// Fixture tests for dip_bounce detection. Run: node scripts/test-dip.mjs
import assert from "node:assert/strict";
import { evaluateDipBounce, measureDip, isDipExcluded } from "../dip.mjs";

const STEP = 15 * 60 * 1000;
const NOW = Date.parse("2026-12-22T12:00:00Z");

function candlesFrom(closes) {
  const n = closes.length;
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return { t: NOW - (n - i) * STEP, o, h: Math.max(o, c) * 1.0015, l: Math.min(o, c) * 0.9985, c };
  });
}
function ramp(from, to, n) {
  return Array.from({ length: n }, (_, i) => from + ((to - from) * (i + 1)) / n);
}

const base = [...ramp(99, 100, 200), ...ramp(100, 99.5, 20)];

// 1) Still sliding: falls from 100 to 93.5 with the low in the latest candles.
const sliding = candlesFrom([...base, ...ramp(99.5, 93.5, 24)]);

// 2) Based and bouncing: low ~2h ago, bounce, pullback holds a higher low.
const bouncing = candlesFrom([
  ...base,
  ...ramp(99.5, 94.0, 20),
  93.8,
  94.2, 94.7, 95.1,
  94.8, 94.6,
  94.8, 95.0,
]);

// 3) Already run up: same dip low, price recovered most of the drop.
// Deeper dip (100 -> 88) so the token is still >= 4% under its high after recovering ~60% of the drop.
const runUp = candlesFrom([
  ...base,
  ...ramp(99.5, 88.3, 24),
  88.0,
  89.5, 91.0, 92.5, 93.6, 94.3, 94.8, 95.1, 95.3, 95.4,
]);

const buyFlow = { h1Buys: 140, h1Sells: 90, largeNet1hUsd: 25000 };
const sellFlow = { h1Buys: 80, h1Sells: 150, largeNet1hUsd: -30000 };
const liq = 2_000_000;

const results = [];
function check(name, fn) {
  try { fn(); results.push("PASS " + name); }
  catch (e) { results.push("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

check("still sliding -> no fire", () => {
  const r = evaluateDipBounce({ candles: sliding, now: NOW, isStock: false, liquidityUsd: liq, flow: buyFlow });
  console.log("sliding:", r.reason, JSON.stringify(r.metrics));
  assert.equal(r.fire, false);
  assert.match(r.reason, /still_sliding/);
});

check("based and bouncing -> fire", () => {
  const r = evaluateDipBounce({ candles: bouncing, now: NOW, isStock: false, liquidityUsd: liq, flow: buyFlow });
  console.log("bouncing:", r.reason, JSON.stringify(r.metrics));
  assert.equal(r.fire, true, r.reason);
});

check("based and bouncing but selling dominates -> no fire", () => {
  const r = evaluateDipBounce({ candles: bouncing, now: NOW, isStock: false, liquidityUsd: liq, flow: sellFlow });
  assert.equal(r.fire, false);
  assert.equal(r.reason, "selling_outweighs_buying");
});

check("already run up -> no fire", () => {
  const r = evaluateDipBounce({ candles: runUp, now: NOW, isStock: false, liquidityUsd: liq, flow: buyFlow });
  console.log("runUp:", r.reason, JSON.stringify(r.metrics));
  assert.equal(r.fire, false);
  assert.equal(r.inDip, true);
  assert.equal(r.reason, "already_run_up");
});

check("thin liquidity -> no fire", () => {
  const r = evaluateDipBounce({ candles: bouncing, now: NOW, isStock: false, liquidityUsd: 200_000, flow: buyFlow });
  assert.equal(r.fire, false);
  assert.equal(r.reason, "liquidity_below_500k");
});

check("candles unavailable or stale -> no fire (no guess)", () => {
  const r = evaluateDipBounce({ candles: [], now: NOW, isStock: false, liquidityUsd: liq, flow: buyFlow });
  assert.equal(r.fire, false);
  assert.equal(r.reason, "candles_unavailable");
  const stale = bouncing.map((c) => ({ ...c, t: c.t - 3 * 3600 * 1000 }));
  const r2 = evaluateDipBounce({ candles: stale, now: NOW, isStock: false, liquidityUsd: liq, flow: buyFlow });
  assert.equal(r2.fire, false);
  assert.equal(r2.reason, "candles_stale");
});

check("tokenized stock uses 3% threshold", () => {
  const stock = candlesFrom([...base, ...ramp(99.5, 96.4, 16), 96.2, 96.5, 96.8, 97.1, 96.9, 96.8, 96.95, 97.05]);
  const m = measureDip({ candles: stock, now: NOW, isStock: true });
  const tok = measureDip({ candles: stock, now: NOW, isStock: false });
  console.log("stock:", m.reason, m.metrics.drawdownPct, "| same candles at token threshold:", tok.reason);
  assert.equal(tok.inDip, false);
  assert.equal(m.inDip, true);
});

check("excluded symbols/addresses", () => {
  for (const s of ["NVDAc", "SPCXc", "SNDKc", "MSFTc", "AAPLc", "YOUCOG"]) assert.equal(isDipExcluded(s), true, s);
  assert.equal(isDipExcluded("x", "0xb20000000000000000000078ee7ce2fe4908108c"), true);
  assert.equal(isDipExcluded("GOOGLc"), false);
  assert.equal(isDipExcluded("WETH"), false);
});

console.log(results.join("\n"));
