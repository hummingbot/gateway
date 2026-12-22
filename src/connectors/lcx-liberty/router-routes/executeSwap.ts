import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { LcxLibertyConfig } from '../lcx-liberty.config';

import { executeQuote } from './executeQuote';
import { quoteSwap } from './quoteSwap';

async function executeSwap(
  walletAddress: string,
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = LcxLibertyConfig.config.slippagePct,
  approximateIfNoExactOut: boolean = true,
): Promise<SwapExecuteResponseType> {
  const quote = await quoteSwap(network, baseToken, quoteToken, amount, side, slippagePct, approximateIfNoExactOut);
  return executeQuote(walletAddress, network, quote.quoteId);
}

export { executeSwap };
