import { v4 as uuidv4 } from 'uuid';

import { Solana } from '../../../chains/solana/solana';
import { QuoteSwapResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { quoteCache } from '../../../services/quote-cache';
import { toRawAmount } from '../../../services/raw-amount';
import { sanitizeErrorMessage } from '../../../services/sanitize';
import { approximateBuyViaSellLeg } from '../../router-utils';
import { Bloxroute, BloxrouteSwapResponse } from '../bloxroute';
import { BloxrouteConfig } from '../bloxroute.config';

export async function quoteSwap(
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = BloxrouteConfig.config.slippagePct,
  approximateIfNoExactOut: boolean = true,
  walletAddress?: string,
): Promise<QuoteSwapResponseType> {
  const bloxroute = Bloxroute.getInstance(network);
  if (side === 'BUY' && !approximateIfNoExactOut) {
    throw httpErrors.badRequest(
      'bloXroute supports ExactIn only: BUY orders require approximateIfNoExactOut=true (approximated via a sell-leg quote) or use side=SELL',
    );
  }

  const solana = await Solana.getInstance(network);
  const baseTokenInfo = await solana.getToken(baseToken);
  const quoteTokenInfo = await solana.getToken(quoteToken);
  if (!baseTokenInfo || !quoteTokenInfo) {
    throw httpErrors.badRequest(sanitizeErrorMessage('Token not found: {}', !baseTokenInfo ? baseToken : quoteToken));
  }

  const [inputToken, outputToken] = side === 'SELL' ? [baseTokenInfo, quoteTokenInfo] : [quoteTokenInfo, baseTokenInfo];
  const slippageBps = Math.round(slippagePct * 100);

  logger.info(`Getting bloXroute quote for ${amount} ${baseTokenInfo.symbol}-${quoteTokenInfo.symbol} (${side})`);

  const getExactInQuote = (inputMint: string, outputMint: string, amountRaw: string) =>
    bloxroute.getQuote({ inputMint, outputMint, amountRaw, slippageBps }, walletAddress);

  let amountRaw: string;
  let quote: BloxrouteSwapResponse;
  if (side === 'SELL') {
    amountRaw = toRawAmount(amount, baseTokenInfo.decimals);
    quote = await getExactInQuote(inputToken.address, outputToken.address, amountRaw);
  } else {
    const approximated = await approximateBuyViaSellLeg<BloxrouteSwapResponse>({
      getExactInQuote: async (from, to, legAmountRaw) => {
        const leg = await getExactInQuote(from.address, to.address, legAmountRaw);
        return { inAmount: String(leg.inputAmount), outAmount: String(leg.outputAmount), quote: leg };
      },
      baseToken: baseTokenInfo,
      quoteToken: quoteTokenInfo,
      baseAmount: amount,
    });
    amountRaw = approximated.quoteAmountInRaw;
    quote = approximated.forwardQuote.quote;
  }

  const amountIn = Number(amountRaw) / 10 ** inputToken.decimals;
  const amountOut = quote.outputAmount / 10 ** outputToken.decimals;

  // The transaction in the quote is not cached: its blockhash expires in about a minute and
  // it may be built for a placeholder payer. executeQuote builds a fresh one from these.
  const quoteId = uuidv4();
  quoteCache.set(quoteId, 'bloxroute', {
    inputToken,
    outputToken,
    amountRaw,
    slippageBps,
    slippagePct,
    minAmountOutRaw: quote.outputAmountMin,
  });

  return {
    quoteId,
    tokenIn: inputToken.address,
    tokenOut: outputToken.address,
    amountIn,
    amountOut,
    price: side === 'SELL' ? amountOut / amountIn : amountIn / amountOut,
    // The API reports a loss as a negative percentage; Gateway's field is the size of the
    // loss. A route priced better than the reference has no adverse impact.
    priceImpactPct: Math.max(0, -(quote.priceImpact ?? 0)),
    minAmountOut: quote.outputAmountMin / 10 ** outputToken.decimals,
    maxAmountIn: amountIn,
    ...(side === 'BUY' ? { approximation: true } : {}),
  };
}
