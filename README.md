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
