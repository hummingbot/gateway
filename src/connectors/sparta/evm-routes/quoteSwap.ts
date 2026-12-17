import { Static } from '@sinclair/typebox';
import { utils } from 'ethers';
import { v4 as uuidv4 } from 'uuid';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { httpErrors } from '../../../services/error-handler';
import { quoteCache } from '../../../services/quote-cache';
import { toRawAmount } from '../../../services/raw-amount';
import { SpartaConfig } from '../sparta.config';
import { Sparta } from '../sparta';
import { ZeroXQuoteSwapResponse } from '../../0x/schemas';

export async function quoteSwap(
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = SpartaConfig.config.slippagePct,
  _indicativePrice = false,
  takerAddress?: string,
): Promise<Static<typeof ZeroXQuoteSwapResponse>> {
  if (side !== 'SELL') {
    throw httpErrors.badRequest('SPARTA partner EVM routing currently supports SELL (exact-input) swaps only.');
  }
  if (!takerAddress) throw httpErrors.badRequest('A wallet address is required for an executable SPARTA partner quote.');

  if (!SpartaConfig.evmNetworks.includes(network)) {
    throw httpErrors.badRequest(`SPARTA partner EVM routing is not enabled for Gateway network: ${network}.`);
  }
  const ethereum = await Ethereum.getInstance(network);
  const sellInfo = await ethereum.getToken(baseToken);
  const buyInfo = await ethereum.getToken(quoteToken);
  if (!sellInfo || !buyInfo) throw httpErrors.badRequest('Token not found for SPARTA quote.');

  if (!Number.isFinite(amount) || amount <= 0) throw httpErrors.badRequest('Swap amount must be a positive number.');
  const providers = SpartaConfig.config.evmProviders.filter((provider) => provider === '0x' || provider === 'lifi') as Array<'0x' | 'lifi'>;
  if (!providers.length) throw httpErrors.badRequest('Configure at least one supported SPARTA EVM provider (0x or lifi).');
  const amountRaw = toRawAmount(amount, sellInfo.decimals);
  const slippageBps = Math.max(1, Math.min(5000, Math.round(slippagePct * 100)));
  const effectiveSlippagePct = slippageBps / 100;
  let quote: Awaited<ReturnType<Sparta['getEvmQuote']>> | undefined;
  let lastError: unknown;
  for (const provider of providers) {
    try {
      quote = await Sparta.getInstance().getEvmQuote({
        provider,
        chainId: ethereum.chainId,
        sell: sellInfo.address,
        buy: buyInfo.address,
        amount: amountRaw,
        taker: takerAddress,
        slippageBps,
      });
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!quote) throw lastError instanceof Error ? lastError : new Error('No configured SPARTA EVM provider returned a quote.');

  if (quote.chainId !== ethereum.chainId || quote.sellToken.toLowerCase() !== sellInfo.address.toLowerCase() || quote.buyToken.toLowerCase() !== buyInfo.address.toLowerCase() || quote.sellAmount !== amountRaw) {
    throw httpErrors.badRequest('SPARTA quote chain or token pair does not match this Gateway request.');
  }
  if (!providers.includes(quote.provider)) throw httpErrors.badRequest('SPARTA returned an upstream provider that is not enabled in Gateway configuration.');
  if (!/^\d+$/.test(quote.sellAmount) || !/^\d+$/.test(quote.buyAmount) || !/^\d+$/.test(quote.minBuyAmount) || BigInt(quote.sellAmount) <= 0n || BigInt(quote.buyAmount) <= 0n) {
    throw httpErrors.badRequest('SPARTA returned invalid token amounts.');
  }
  if (quote.indicative || !quote.tx?.to || !quote.tx.data) {
    throw httpErrors.badRequest('SPARTA did not return an executable transaction for this wallet.');
  }
  if (!utils.isAddress(quote.tx.to) || (quote.spender && !utils.isAddress(quote.spender))) {
    throw httpErrors.badRequest('SPARTA returned an invalid transaction target or spender.');
  }
  if (sellInfo.address !== ethereum.nativeTokenSymbol && !quote.spender) {
    throw httpErrors.badRequest('SPARTA did not return a token approval spender; refusing an unexecutable quote.');
  }
  const amountIn = Number(utils.formatUnits(quote.sellAmount, sellInfo.decimals));
  const amountOut = Number(utils.formatUnits(quote.buyAmount, buyInfo.decimals));
  const minAmountOut = Number(utils.formatUnits(quote.minBuyAmount, buyInfo.decimals));
  const quoteId = uuidv4();
  quoteCache.set(quoteId, 'sparta-evm', quote, {
    network, baseToken, quoteToken, amount, side, slippagePct: effectiveSlippagePct, walletAddress: takerAddress,
    sellInfo, buyInfo,
  });

  return {
    quoteId,
    tokenIn: sellInfo.address,
    tokenOut: buyInfo.address,
    amountIn,
    amountOut,
    price: amountOut / amountIn,
    priceImpactPct: 0,
    minAmountOut,
    maxAmountIn: amountIn,
    expirationTime: Date.now() + 30000,
    gasEstimate: quote.gasUnits || quote.tx.gas || '300000',
    allowanceTarget: quote.spender || undefined,
    to: quote.tx.to,
    data: quote.tx.data,
    value: quote.tx.value,
  };
}
