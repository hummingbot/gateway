import { Static } from '@sinclair/typebox';
import { v4 as uuidv4 } from 'uuid';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { HttpError, httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { quoteCache } from '../../../services/quote-cache';
import { toRawAmount } from '../../../services/raw-amount';
import { sanitizeErrorMessage, sanitizeString } from '../../../services/sanitize';
import { approximateBuyViaSellLeg, attemptedRoute, RouterToken } from '../../router-utils';
import { LcxLiberty, LcxLibertyQuote } from '../lcx-liberty';
import { LcxLibertyConfig } from '../lcx-liberty.config';
import { LcxLibertyQuoteSwapResponse } from '../schemas';

export const CONNECTOR = 'lcx-liberty';

// Drop a cached quote this long after Liberty's expiry (execute-quote already refuses it then).
const QUOTE_EVICTION_GRACE_MS = 5000;

/** What execute-quote needs from a quote, cached under the Gateway quoteId. */
export interface LcxLibertyCachedQuote {
  network: string;
  side: 'BUY' | 'SELL';
  inputToken: RouterToken;
  outputToken: RouterToken;
  slippagePct: number;
  isApproximation: boolean;
  /** Liberty's own quote: its quoteId is what /v1/build turns into calldata */
  libertyQuote: LcxLibertyQuote;
}

const toHuman = (raw: string, decimals: number): number => Number(raw) / 10 ** decimals;

export async function quoteSwap(
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = LcxLibertyConfig.config.slippagePct,
  approximateIfNoExactOut: boolean = true,
): Promise<Static<typeof LcxLibertyQuoteSwapResponse>> {
  const ethereum = await Ethereum.getInstance(network);
  const liberty = await LcxLiberty.getInstance(network);
  const slippageBps = LcxLiberty.slippageBps(slippagePct);

  const baseTokenInfo = await ethereum.getToken(baseToken);
  const quoteTokenInfo = await ethereum.getToken(quoteToken);
  if (!baseTokenInfo || !quoteTokenInfo) {
    throw httpErrors.badRequest(sanitizeErrorMessage('Token not found: {}', !baseTokenInfo ? baseToken : quoteToken));
  }

  const inputToken = side === 'SELL' ? baseTokenInfo : quoteTokenInfo;
  const outputToken = side === 'SELL' ? quoteTokenInfo : baseTokenInfo;

  const getExactIn = (tokenIn: RouterToken, tokenOut: RouterToken, amountIn: string) =>
    liberty.getQuote({ tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn, slippageBps });

  logger.info(`Getting LCX Liberty quote for ${amount} ${baseTokenInfo.symbol} (${side}) vs ${quoteTokenInfo.symbol}`);

  // Liberty DEX quotes exact input only. A SELL is exact input as asked; a BUY is
  // approximated by pricing the base amount on the sell leg, then quoting the forward leg
  // with that much quote token in.
  let libertyQuote: LcxLibertyQuote;
  const isApproximation = side === 'BUY';
  try {
    if (side === 'SELL') {
      libertyQuote = await getExactIn(baseTokenInfo, quoteTokenInfo, toRawAmount(amount, baseTokenInfo.decimals));
    } else {
      if (!approximateIfNoExactOut) {
        const route = attemptedRoute(side, sanitizeString(baseToken), sanitizeString(quoteToken));
        throw httpErrors.noRouteFound(
          `No route found for ${route}: LCX Liberty DEX quotes exact input only. Allow approximateIfNoExactOut to approximate the BUY.`,
        );
      }
      const approximated = await approximateBuyViaSellLeg<LcxLibertyQuote>({
        getExactInQuote: async (tokenIn, tokenOut, amountRaw) => {
          const q = await getExactIn(tokenIn, tokenOut, amountRaw);
          return { inAmount: q.input.amount, outAmount: q.output.amount, quote: q };
        },
        baseToken: baseTokenInfo,
        quoteToken: quoteTokenInfo,
        baseAmount: amount,
      });
      libertyQuote = approximated.forwardQuote.quote;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const route = attemptedRoute(side, sanitizeString(baseToken), sanitizeString(quoteToken), 'ExactIn');
    throw httpErrors.noRouteFound(`No route found for ${route}. ${error?.message || String(error)}`);
  }

  const amountIn = toHuman(libertyQuote.input.amount, inputToken.decimals);
  const amountOut = toHuman(libertyQuote.output.amount, outputToken.decimals);
  // Liberty's floor is the one the built transaction enforces, so report it rather than
  // recomputing it from the slippage.
  const minAmountOut = toHuman(libertyQuote.output.minimumAmount, outputToken.decimals);
  if (!(amountIn > 0) || !(amountOut > 0)) {
    throw httpErrors.noRouteFound('LCX Liberty DEX returned a quote with no output');
  }

  const price = side === 'SELL' ? amountOut / amountIn : amountIn / amountOut;

  const quoteId = uuidv4();
  const cached: LcxLibertyCachedQuote = {
    network,
    side,
    inputToken,
    outputToken,
    slippagePct,
    isApproximation,
    libertyQuote,
  };
  quoteCache.set(quoteId, CONNECTOR, cached, { network, baseToken, quoteToken, amount, side, slippagePct });
  // A Liberty quote cannot be built after it expires, so drop it then: a bot that polls prices
  // without executing them must not grow the cache without bound.
  const ttlMs = Math.max(0, libertyQuote.expiresAt * 1000 - Date.now());
  setTimeout(() => quoteCache.delete(quoteId), ttlMs + QUOTE_EVICTION_GRACE_MS).unref();

  return {
    quoteId,
    tokenIn: inputToken.address,
    tokenOut: outputToken.address,
    amountIn,
    amountOut,
    price,
    // Liberty already reports percent (0.185 = 0.185%). Null means a side could not be
    // priced; 0 is the schema's only way to say "not computed".
    priceImpactPct: libertyQuote.priceImpactPct ?? 0,
    minAmountOut,
    // Exact input on both sides, so the input is never exceeded.
    maxAmountIn: amountIn,
    ...(isApproximation ? { approximation: true } : {}),
    expirationTime: libertyQuote.expiresAt * 1000,
    ...(libertyQuote.gasEstimateWei ? { gasEstimate: libertyQuote.gasEstimateWei } : {}),
    // The pinned router, which getQuote has already checked the quote's spender against.
    allowanceTarget: liberty.router,
    venues: libertyQuote.venues,
  };
}
