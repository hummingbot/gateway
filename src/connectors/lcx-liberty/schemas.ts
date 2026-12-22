import { Type } from '@sinclair/typebox';

// LCX Liberty DEX quote-swap response (superset of the base router QuoteSwapResponse)
export const LcxLibertyQuoteSwapResponse = Type.Object({
  quoteId: Type.String({
    description: 'Identifier to pass to /trading/router/execute-quote',
  }),
  tokenIn: Type.String({
    description: 'Address of the token being swapped from',
  }),
  tokenOut: Type.String({
    description: 'Address of the token being swapped to',
  }),
  amountIn: Type.Number({
    description: 'Amount of tokenIn to be swapped',
  }),
  amountOut: Type.Number({
    description: 'Expected amount of tokenOut to receive',
  }),
  price: Type.Number({
    description: 'Exchange rate between tokenIn and tokenOut',
  }),
  priceImpactPct: Type.Number({
    description: 'Estimated price impact percentage (0-100)',
  }),
  minAmountOut: Type.Number({
    description: 'Minimum amount of tokenOut that will be accepted',
  }),
  maxAmountIn: Type.Number({
    description: 'Maximum amount of tokenIn that will be spent',
  }),
  approximation: Type.Optional(
    Type.Boolean({
      description:
        'True when a BUY was approximated via a sell-leg exact-input quote (Liberty DEX quotes exact input only); amountOut is an estimate',
    }),
  ),
  expirationTime: Type.Number({
    description: 'Unix timestamp (ms) after which the quote can no longer be executed',
  }),
  gasEstimate: Type.Optional(
    Type.String({
      description: 'Estimated network fee for the swap, in wei',
    }),
  ),
  allowanceTarget: Type.Optional(
    Type.String({
      description: 'Router contract that needs token approval (approve it with /chains/ethereum/approve)',
    }),
  ),
  venues: Type.Optional(
    Type.Array(Type.String(), {
      description: 'Liquidity venues the route uses',
    }),
  ),
});
