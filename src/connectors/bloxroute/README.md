# bloXroute Router Connector

bloXroute's Solana aggregator routes swaps across Raydium, Orca, Meteora, Pump and other
venues. Like every router connector it is reached through the unified trading routes,
naming `bloxroute` as the `connector`:

- `GET  /trading/router/quote-swap`
- `POST /trading/router/execute-quote`
- `POST /trading/router/execute-swap`

Network support: `mainnet-beta` only. To make it the default router, set
`swapProvider: bloxroute/router` in `conf/chains/solana/mainnet-beta.yml`.

## Free tier

The connector uses `https://api-dev.blox.ag`, which needs no account or API key. It is
rate-limited per IP address to about 5 requests per second. A rate-limited request is
retried up to twice, after the delay the API asks for, and then fails with a 429.

A SELL quote costs one request and a BUY quote two. Executing a quote costs one more, or up
to three when the price is moving.

## Configuration (`conf/connectors/bloxroute.yml`)

| Field | Description |
|---|---|
| `apiUrl` | Base URL of the aggregator API |
| `slippagePct` | Default slippage percentage for swaps (e.g., `1` = 1%) |
| `priorityFeeLamports` | Total priority fee per swap, in lamports; `0` = Gateway's network estimate |

**Upgrading an existing install:** Gateway does not start until `conf/root.yml` has the
`$namespace bloxroute` entry. Re-run `pnpm run setup` and update the configs, or copy the entry
from `src/templates/root.yml`.

## Behavior notes

- **Version-1 transactions:** the API returns only version-1 Solana transactions (SIMD-0385),
  which can exceed the older 1,232-byte limit. web3.js 1.x cannot handle them, so Gateway
  decodes and signs them with Solana Kit 8. It is installed as `@solana/kit-v8` because the
  Orca SDKs need Kit 5. The RPC node must accept version-1 transactions.
- **Local wallets only:** hardware (Ledger) wallets are refused with a 400 before anything
  is sent.
- **Quote, then execute:** the API has no quote-only endpoint, so a quote discards the
  transaction it comes with. Without a `walletAddress` it is built for a placeholder payer.
  `execute-quote` requests a new transaction for the executing wallet, and tightens its
  slippage if the price has fallen, so the swap never accepts less than the quote's
  `minAmountOut`. If the price is already below that, it fails with `SLIPPAGE_EXCEEDED`.
- **BUY orders:** the API is ExactIn-only. With `approximateIfNoExactOut` true (default) the
  required input is approximated from a sell-leg quote and the response is flagged
  `approximation: true`; with it false, BUY requests fail with a 400.
