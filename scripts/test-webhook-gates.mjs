// Webhook noise gates. Run: node scripts/test-webhook-gates.mjs
import assert from "node:assert/strict";
import { webhookDipBounceGate, webhookLargeMoveGate, isDipExcluded, isXrpToken } from "../dip.mjs";

const NOW = Date.parse("2026-12-24T18:00:00Z");
const results = [];
function check(name, fn) {
  try { fn(); results.push("PASS " + name); }
  catch (e) { results.push("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

const goodDip = {
  symbol: "MORPHO",
  fire: true,
  higherLow: true,
  drawdownFrom24hHighPct: 5,
  largeFlowOk: true,
  largeNet1hUsd: 8000,
  largeBuyTimes: [NOW - 40 * 60000, NOW - 12 * 60000],
  m5: 0.2,
  h1: 0.4,
  h1Buys: 40,
  h1Sells: 20,
};

check("clean dip_bounce passes webhook gate", () => {
  const g = webhookDipBounceGate(goodDip);
  assert.equal(g.ok, true, g.reason);
});
check("no higher low is dropped", () => {
  const g = webhookDipBounceGate({ ...goodDip, higherLow: false });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "no_higher_low");
});
check("$0 large net is dropped", () => {
  const g = webhookDipBounceGate({ ...goodDip, largeNet1hUsd: 0 });
  assert.equal(g.ok, false);
  assert.match(g.reason, /large_net/);
});
check("large net under $3000 is dropped", () => {
  const g = webhookDipBounceGate({ ...goodDip, largeNet1hUsd: 1500 });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "large_net_below_3000");
});
check("single 5m burst of large buys is dropped", () => {
  const g = webhookDipBounceGate({ ...goodDip, largeBuyTimes: [NOW - 4 * 60000, NOW - 2 * 60000] });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "large_buys_single_5m_burst");
});
check("negative m5 is dropped", () => {
  const g = webhookDipBounceGate({ ...goodDip, m5: -0.3 });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "m5_negative_or_missing");
});
check("within 2% of 24h high is dropped", () => {
  const g = webhookDipBounceGate({ ...goodDip, drawdownFrom24hHighPct: 1.2 });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "within_2pct_of_24h_high");
});
check("XRP and cbXRP are excluded", () => {
  assert.equal(isXrpToken("XRP"), true);
  assert.equal(isXrpToken("cbXRP"), true);
  assert.equal(isDipExcluded("cbXRP"), true);
  assert.equal(webhookDipBounceGate({ ...goodDip, symbol: "cbXRP" }).ok, false);
  assert.equal(webhookLargeMoveGate({ symbol: "XRP", m5: 1, h1: 3, drawdownFrom24hHighPct: 5, largeFlowOk: true, largeTradeTimes: [NOW - 30 * 60000, NOW - 5 * 60000], higherLow: true }).ok, false);
});

const goodMove = {
  symbol: "AERO",
  m5: 0.4,
  h1: 3.1,
  drawdownFrom24hHighPct: 4,
  largeFlowOk: true,
  largeNet1hUsd: 9000,
  largeTradeTimes: [NOW - 45 * 60000, NOW - 10 * 60000],
  higherLow: true,
};
check("actionable large_move passes", () => {
  const g = webhookLargeMoveGate(goodMove);
  assert.equal(g.ok, true, g.reason);
});
check("downside slide large_move is dropped", () => {
  const g = webhookLargeMoveGate({ ...goodMove, m5: -0.4, h1: -3.2 });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "downside_slide");
});
check("upside chase near 24h high is dropped", () => {
  const g = webhookLargeMoveGate({ ...goodMove, drawdownFrom24hHighPct: 0.6 });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "upside_chase_near_24h_high");
});
check("single-burst large_move is dropped", () => {
  const g = webhookLargeMoveGate({ ...goodMove, largeTradeTimes: [NOW - 3 * 60000, NOW - 60000] });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "single_burst_move");
});

console.log(results.join("\n"));
