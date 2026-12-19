# Smart-Money & Breaking News Watcher

Zero-dependency Node.js 20 GitHub Actions watcher that polls public Base DEX market data (DexScreener + GeckoTerminal) and public financial/crypto RSS feeds every 10 minutes, delivering an HMAC-SHA256 signed webhook only when high-conviction flow or breaking market catalysts trigger.

## What It Monitors

- **Base Smart-Money Flow:** `MORPHO`, `AERO`, `cbBTC`, `WETH`, `VIRTUAL`, `PENDLE`, `METAc`, `GOOGLc`
  - Requires positive short-term momentum (`m5 >= 0%`, `h1 >= 0.5%`) plus either dominant large-order buys (`>= $1,000` trades in last 1h with `largeBuyUsd >= 1.6 * largeSellUsd` and net `>= +$15,000`) or strong momentum (`h1 >= 2.5%`, `h1Buys >= 1.5 * h1Sells`, `h1Vol >= $50,000`).
- **Info-Only Market Moves (>3% 1h):** `SNDKc`, `NVDAc`, `SPCXc`
- **Breaking Market & Crypto News:** CNBC (Top, Markets, Tech), Yahoo Finance Tickers, Google News (Stocks & Macro/Crypto), Cointelegraph, Decrypt, The Block — filtered to items published within the last 30 minutes matching high-impact catalyst keywords.

## State & Deduplication

- Persists `.watcher-state.json` via `actions/cache` (no repository commit spam).
- 90-minute per-token cooldown for DEX alerts.
- 48-hour normalized headline & URL hash deduplication for breaking news.

## Required Repository Secrets

Configure these under **Settings → Secrets and variables → Actions**:

- `WEBHOOK_URL`: Target HTTPS webhook endpoint.
- `WEBHOOK_SECRET`: Shared secret used to sign payloads via `X-Watcher-Signature: t=<unix_sec>,v1=<hmac_sha256_hex>`.
