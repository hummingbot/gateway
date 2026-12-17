# SPARTA Gateway Router

SPARTA is registered as two Gateway Router connector names because Gateway binds each router instance to one chain:

- `sparta-evm`: EVM networks supported by both this Gateway checkout and SPARTA's partner quote API.
- `sparta-solana`: Solana mainnet-beta only.

Both connectors route exact-input (`SELL`) spot swaps. They do not expose AMM/CLMM pool operations, perpetuals, or lending through Gateway's Router interface.

## Configuration

After generating Gateway's configuration files, edit `conf/connectors/sparta.yml`:

```yaml
apiUrl: https://spartann.world
apiKey: 'spk_your_partner_key'
slippagePct: 0.5
requestTimeout: 30000
evmProviders:
  - 0x
  - lifi
solanaProvider: jupiter
```

The API key stays on the Gateway server and is sent in the `x-api-key` header. Do not put it in Hummingbot Client strategy files or browser code.

Before trading, configure the partner fee and payout wallets in SPARTA using the same partner key:

- `PUT /api/v1/fees` with `{"feeBps":10}` (10 bps = 0.10%).
- `PUT /api/v1/payout-wallets` with the partner's EVM and/or Solana payout wallet.

SPARTA blocks partner quotes/builds when the required fee or payout setup is missing, and blocks unsupported fee routes. Gateway does not add a fee-free fallback.

## Signing and execution

Gateway requests executable quotes with the operator's wallet address. For EVM, it validates the returned chain, token pair, transaction target and spender, checks token allowance, and submits the returned transaction with the configured Gateway wallet. The operator must approve the spender before requesting execution when allowance is insufficient.

For Solana, SPARTA returns a serialized unsigned VersionedTransaction containing the swap and partner/SPARTA fee transfers. Gateway deserializes it and signs/sends it through Gateway's wallet-type-aware signing path, including hardware wallets. The SPARTA Solana partner swap builder currently accepts only WSOL, USDC or USDT as the output/fee mint; unsupported fee mints fail closed.

The API key is not a wallet key. SPARTA does not receive the operator's private key. Gateway is the signing and broadcasting client in this adapter, so the wallet configured in Gateway is the wallet that executes the trade.

## Current limits

- EVM upstream providers: 0x and LI.FI only, as exposed by SPARTA's partner API.
- Solana upstream provider: Jupiter only, mainnet-beta only.
- Exact-input SELL swaps only. Exact-output BUY support needs a matching SPARTA partner API contract and is deliberately rejected rather than approximated silently.
- Spot Router only. Hummingbot Gateway does not provide a generic lending connector or perpetual-derivative connector.
- SPARTA partner fees are set by the partner in SPARTA and forwarded by supported routes. Gateway does not calculate or override the 65/35 partner/SPARTA split.

## Operator checks

1. Keep the SPARTA API key private.
2. Use a wallet with enough native gas for the selected chain.
3. Approve the exact returned EVM spender when required.
4. Review token addresses, chain, quote expiry, minimum output and fee setup before execution.
5. Start with small real trades and verify settlement on-chain.
