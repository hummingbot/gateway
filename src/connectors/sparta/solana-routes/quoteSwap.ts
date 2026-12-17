import { Static } from '@sinclair/typebox';
import { v4 as uuidv4 } from 'uuid';

import { Solana } from '../../../chains/solana/solana';
import { httpErrors } from '../../../services/error-handler';
import { quoteCache } from '../../../services/quote-cache';
import { toRawAmount } from '../../../services/raw-amount';
import { JupiterQuoteSwapResponse } from '../../jupiter/schemas';
import { SpartaConfig } from '../sparta.config';
import { Sparta } from '../sparta';

export async function quoteSwap(
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = SpartaConfig.config.slippagePct,
  takerAddress?: string,
): Promise<Static<typeof JupiterQuoteSwapResponse>> {
  if (network !== 'mainnet-beta') throw httpErrors.badRequest('SPARTA partner Solana routing is available on mainnet-beta only.');
  if (side !== 'SELL') throw httpErrors.badRequest('SPARTA partner Solana routing currently supports SELL (exact-input) swaps only.');
  if (!Number.isFinite(amount) || amount <= 0) throw httpErrors.badRequest('Swap amount must be a positive number.');
  const solana = await Solana.getInstance(network);
  const input = await solana.getToken(baseToken);
  const output = await solana.getToken(quoteToken);
  if (!input || !output) throw httpErrors.badRequest('Token not found for SPARTA Solana quote.');
  if (!takerAddress) throw httpErrors.badRequest('A wallet address is required for a SPARTA partner Solana quote.');
  const walletAddress = takerAddress;
  const amountIn = toRawAmount(amount, input.decimals);
  const slippageBps = Math.max(10, Math.min(5000, Math.round(slippagePct * 100)));
  const effectiveSlippagePct = slippageBps / 100;
  const quote = await Sparta.getInstance().getSolanaQuote({
    amountIn, tokenIn: input.address, tokenOut: output.address, taker: walletAddress,
    slippageBps,
  });
  if (quote.inputMint !== input.address || quote.outputMint !== output.address || quote.inAmount !== amountIn || !/^\d+$/.test(quote.inAmount) || !/^\d+$/.test(quote.outAmount) || BigInt(quote.inAmount) <= 0n || BigInt(quote.outAmount) <= 0n) {
    throw httpErrors.badRequest('SPARTA returned a malformed quote or a different Solana token pair.');
  }
  const inAmount = Number(quote.inAmount) / Math.pow(10, input.decimals);
  const outAmount = Number(quote.outAmount) / Math.pow(10, output.decimals);
  const minOutAmount = Number(quote.minOutAmount || quote.outAmount) / Math.pow(10, output.decimals);
  const quoteId = uuidv4();
  quoteCache.set(quoteId, 'sparta-solana', quote, {
    network, baseToken, quoteToken, amount, side, slippagePct: effectiveSlippagePct, input, output, walletAddress,
  });
  return {
    quoteId, tokenIn: input.address, tokenOut: output.address,
    amountIn: inAmount, amountOut: outAmount, price: outAmount / inAmount,
    priceImpactPct: Number(quote.priceImpactPct || 0), minAmountOut: minOutAmount,
    maxAmountIn: inAmount,
    quoteResponse: {
      inputMint: input.address, inAmount: quote.inAmount, outputMint: output.address,
      outAmount: quote.outAmount, otherAmountThreshold: quote.minOutAmount || quote.outAmount,
      swapMode: 'ExactIn', slippageBps,
      priceImpactPct: String(quote.priceImpactPct || '0'), routePlan: quote.route || [],
    },
  };
}
