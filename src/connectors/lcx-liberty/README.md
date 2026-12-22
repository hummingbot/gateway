# LCX Liberty DEX connector

[LCX Liberty DEX](https://dex.lcx.com) is a DEX aggregator by LCX Liberty Labs. It indexes
liquidity across 100+ venues (Uniswap V2/V3/V4 and forks, Solidly/Aerodrome/Velodrome,
Algebra, Curve, Balancer, WOOFi, Fluid, Liquidity Book), splits a route across up to eight
pools, and settles through its own router contract. It charges no swap fee; the pools' own
fees and network gas still apply.

- Website: https://dex.lcx.com
- Docs: https://dex.lcx.com/docs/introduction
- API reference: https://dex.lcx.com/docs/api-overview
- API base URL: `https://swap-api.lcx.com`

## Trading type

`router` only, on chain `ethereum`, through the unified routes:

- `GET /trading/router/quote-swap?connector=lcx-liberty`
- `POST /trading/router/execute-quote`
- `POST /trading/router/execute-swap`

## Networks

| Gateway network | Chain ID |
|-----------------|----------|
| mainnet         | 1        |
| arbitrum        | 42161    |
| avalanche       | 43114    |
| base            | 8453     |
| bsc             | 56       |
| optimism        | 10       |
| polygon         | 137      |
| robinhoodchain  | 4663     |
| unichain        | 130      |

Liberty DEX serves more chains than these (Monad, HyperEVM, Linea, World Chain, Sonic, ...);
each can be added to `LcxLibertyConfig.chainIds` once Gateway has a network config for it.
Whether execution is live on a chain is reported by `routerDeployed` on `GET /v1/chains`;
the connector refuses to build a swap where it is not.

## Configuration

`conf/connectors/lcx-liberty.yml`:

| Key | Default | Meaning |
|-----|---------|---------|
| `apiKey` | `''` | Required. Free key (150,000 calls/month) at https://dex.lcx.com/dashboard |
| `slippagePct` | `0.5` | Default slippage in percent; Liberty accepts up to 20% |
| `deadlineSecs` | `300` | How long a built swap transaction stays valid on-chain (1-3600) |
| `requestTimeout` | 30000 | Optional API timeout in ms |

## How a swap runs

1. **Quote** — `POST /v1/quote` with `amountIn` in base units and `slippageBps`. Gateway caches
   Liberty's quote under its own `quoteId`.
2. **Approve** — the input token must be approved to the quote's `spender` (returned as
   `allowanceTarget` in the quote response), e.g.
   `POST /chains/ethereum/approve` with `spender` set to that address.
3. **Execute** — `POST /v1/build` turns Liberty's `quoteId` into calldata paying the executing
   wallet. The minimum output is the one from the quote that was shown, not a fresh price.
   Gateway refuses to send a transaction whose `to` is not the quoted router, then signs and
   broadcasts it itself; keys never leave Gateway.

Liberty quotes can be built for 120 seconds; an older quote is refused with a request to
re-quote.

### BUY orders

Liberty DEX quotes exact input only. A BUY is approximated (`approximation: true` in the
response): the base amount is priced on the sell leg, and the forward leg spends that much
quote token. The output is therefore an estimate close to, not exactly, the requested base
amount. Pass `approximateIfNoExactOut=false` to have a BUY fail instead.

## Errors

Liberty error codes are mapped to Gateway's: `no_route`, `insufficient_liquidity`,
`impact_too_high` → `NO_ROUTE_FOUND`; `RATE_LIMITED`, `QUOTA_EXCEEDED` → `RATE_LIMITED` (429);
`price_moved` → `SLIPPAGE_EXCEEDED`; key errors → 400 naming the config key; service-side
codes → 503.
