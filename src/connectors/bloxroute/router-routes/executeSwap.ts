import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { BloxrouteConfig } from '../bloxroute.config';

import { executeQuote } from './executeQuote';
import { quoteSwap } from './quoteSwap';

export async function executeSwap(
  walletAddress: string,
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = BloxrouteConfig.config.slippagePct,
  approximateIfNoExactOut: boolean = true,
): Promise<SwapExecuteResponseType> {
  const { quoteId } = await quoteSwap(
    network,
    baseToken,
    quoteToken,
    amount,
    side,
    slippagePct,
    approximateIfNoExactOut,
    walletAddress,
  );
  return await executeQuote(walletAddress, network, quoteId);
}
