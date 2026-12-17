import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { SpartaConfig } from '../sparta.config';
import { executeQuote } from './executeQuote';
import { quoteSwap } from './quoteSwap';

export async function executeSwap(
  walletAddress: string,
  network: string,
  baseToken: string,
  quoteToken: string,
  amount: number,
  side: 'BUY' | 'SELL',
  slippagePct: number = SpartaConfig.config.slippagePct,
): Promise<SwapExecuteResponseType> {
  const quote = await quoteSwap(network, baseToken, quoteToken, amount, side, slippagePct, false, walletAddress);
  return executeQuote(walletAddress, network, quote.quoteId);
}
