# Smart-Money, Whale Wallet & Breaking News Watcher

Zero-dependency Node.js 20 GitHub Actions watcher that polls public Base RPC, DexScreener, GeckoTerminal, and financial/crypto RSS feeds every 10 minutes, delivering an HMAC-SHA256 signed webhook only when high-conviction setups or breaking market catalysts trigger.

## What It Monitors

- **Core Base Smart-Money Flow:** `MORPHO`, `AERO`, `cbBTC`, `WETH` (Aerodrome Slipstream 0.04% primary pool), `VIRTUAL`, `PENDLE`, `METAc`, `GOOGLc`
  - Requires positive short-term momentum (`m5 >= 0%`, `h1 >= 0.5%`) plus either dominant large-order buys (`>= $1,000` trades: both **1h** `buy >= 1.6x sell` with `+$15k` net AND **fresh 20m** net buy `>= +$10k`) or strong momentum (`h1 >= 2.5%`, `h1Buys >= 1.5 * h1Sells`, `h1Vol >= $50k`, and non-negative 20m large-trade net flow).
- **Named Base Whale Wallet Tracker (`whales.json`):** 8 verified active Base EOA wallets scanned via Base RPC `eth_getLogs` over the last ~25 minutes (750 blocks).
  - Alerts (`whale_buy`) only on fresh (`<= 25m`) incoming non-stablecoin, non-WETH ERC-20 transfers worth `>= $5,000` with Base pool liquidity `>= $250,000`, `h24 <= +35%`, and `m5 >= 0%`.
- **Filtered Base Trending Pools:** Scans GeckoTerminal Base `trending_pools` for non-stablecoin, non-WETH/cbBTC setups with `liquidity >= $250,000`, `24h volume >= $250,000`, `h24 <= +35%`, `m5 >= 0%`, `h1 >= +0.8%`, `h1Buys >= 1.5 * h1Sells`, confirmed by fresh 20-minute `>= $1,000` trades (`buy >= 1.6x sell` and `>= +$10,000` net).
- **Info-Only Market Moves (>3% 1h):** `SNDKc`, `NVDAc`, `SPCXc`
- **Breaking Market & Crypto News:** CNBC (Top, Markets, Tech), Yahoo Finance Tickers, Google News (Stocks & Macro/Crypto), Cointelegraph, Decrypt, The Block — filtered to items published within the last 30 minutes matching high-impact catalyst keywords.

## State & Deduplication

- Persists `.watcher-state.json` via `actions/cache` (no repository commit spam).
- 90-minute per-token cooldown for DEX, whale, and trending alerts.
- 48-hour transaction-hash deduplication for whale buys and headline/URL deduplication for breaking news.

## Required Repository Secrets

Configure these under **Settings → Secrets and variables → Actions**:

- `WEBHOOK_URL`: Target HTTPS webhook endpoint.
- `WEBHOOK_SECRET`: Shared secret used to sign payloads via `X-Watcher-Signature: t=<unix_sec>,v1=<hmac_sha256_hex>`.

## Trades, Arbs, Predictive Signals, Market Factors & Multi-Chain (Dec 20 2026)

- `trades`: real GeckoTerminal DEX trades >= $10k on tracked Base pools plus tracked-whale swaps >= $5k from Base RPC (contract-routed only), deduped by tx.
- `arbs`: cross-DEX spreads for WETH, cbBTC, AERO, MORPHO, VIRTUAL, PENDLE (both legs >= $100k liquidity, traded within 30m, within 2% of median) and tokenized-stock vs Yahoo equity spot spreads with `marketState` (off-hours labeled as basis; SNDKc split-adjusted 8x).
- `predictiveSignals`: 15m buy/sell imbalance, volume acceleration, distinct large buyers / tracked whales, news alignment.
- `marketFactors`: Yahoo macro (S&P 500, Nasdaq 100, VIX, US 10Y, DXY, gold, WTI), BTC/ETH/SOL, Fear & Greed, Hyperliquid funding/OI, DeFiLlama chain TVL, categorized catalysts, regime label.
- Multi-chain: Ethereum, Solana, Arbitrum, BSC trending pools, flagship cross-DEX spreads, large trades and signals; every item carries `chain`.
- Scheduling: each run is a ~5.5h self-chain that scans every 10 minutes and re-dispatches itself with the built-in `GITHUB_TOKEN`; an hourly watchdog schedule restarts the chain if the feed is older than 25 minutes.

## Dip-bounce alerts & selective trading webhook (Dec 22 2026)

- `dip_bounce`: liquid Base tokens and tokenized stocks (MORPHO, AERO, cbBTC, WETH, VIRTUAL, PENDLE, METAc, GOOGLc; never NVDAc, SPCXc, SNDKc, MSFTc, AAPLc, YOUCOG). Uses GeckoTerminal 15m candles (~7d, cached 25 min), DexScreener prices/liquidity/1h buys-sells.
  - Price >= 4% under its 24h-7d high (3% for tokenized stocks).
  - Dip low at least 60 min old, and the last three 15m closes are not stepping lower.
  - Bounce of >= 8% of the drop off the low, plus a higher low or a bounce >= 12% of the drop.
  - Not already run up: bounce <= 40% of the drop.
  - Recent buying outweighs selling: 1h buys > sells, and >= $1k trades 1h net >= 0 when available.
  - Liquidity >= $500k (sum of Base pools >= $10k). No candles = no alert. Deduped per token for 6h.
- Trading webhook receives only: `dip_bounce`; `large_move` (|1h| >= 2.5% on tradeable non-excluded tokens, deduped 3h, for exit management); rally-chatter news about a token currently in a dip; credible named buyer/filing news for a tradeable non-excluded Base token. Arbs, whale trades, breakouts, opinion pieces and other news stay feed-only.
- The `TRADE_WEBHOOK` gate from 5778e4e is replaced by this filter. A failed webhook logs a warning and never fails the scan or feed publishing.
- Feed adds `dipWatch` with each token's dip status and reason.
- Fixture tests: `node scripts/test-dip.mjs`.

## Quieter trading webhook (Dec 24 2026)

The public feed still publishes dip_bounce and large_move as before. The trading webhook is stricter so noisy setups do not wake the bot:

- `dip_bounce` webhook requires a confirmed higher low, price at least 2% under the 24h high, >= $1k-trade net buying of at least $3,000 over the last 60 minutes, at least two >= $1k buys that are not all inside one 5-minute burst, `m5 >= 0`, and `h1 >= -1%` or 1h buys >= sells. $0 net or missing large-trade flow does not wake.
- `large_move` webhook does not wake on a pure downside slide (`m5 < 0` and `h1 < 0`), an upside chase within 2% of the 24h high, or a single-burst move. It wakes only for a higher-low recovery off the high, or an upside move at least 2% under the 24h high with >= $3,000 net large buying.
- XRP and cbXRP are excluded.
- Per-token webhook cooldown is 6 hours across dip_bounce and large_move.
- Breaking-news webhook rules and the signed payload shape are unchanged.
- Gate tests: `node scripts/test-webhook-gates.mjs`.
