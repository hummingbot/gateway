import { Solana } from '../../../chains/solana/solana';
import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { quoteCache } from '../../../services/quote-cache';
import { Bloxroute } from '../bloxroute';

export async function executeQuote(
  walletAddress: string,
  network: string,
  quoteId: string,
): Promise<SwapExecuteResponseType> {
  const cached = quoteCache.get(quoteId, 'bloxroute');
  if (!cached) {
    throw httpErrors.badRequest('Quote not found or expired');
  }
  const { inputToken, outputToken, amountRaw, slippageBps, slippagePct, minAmountOutRaw } = cached;

  const bloxroute = Bloxroute.getInstance(network);
  const solana = await Solana.getInstance(network);

  logger.info(`Executing bloXroute quote ${quoteId} for ${inputToken.symbol} -> ${outputToken.symbol}`);
  const transaction = await bloxroute.buildSwapTransaction(
    { inputMint: inputToken.address, outputMint: outputToken.address, amountRaw, slippageBps },
    walletAddress,
    minAmountOutRaw,
  );

  const { signature } = await solana.sendAndConfirmV1TransactionForWallet(
    transaction,
    walletAddress,
    bloxroute.config.priorityFeeLamports || undefined,
  );
  // Re-fetch with retry; a landed-but-failed transaction throws instead of being
  // misreported as confirmed or pending.
  const txData = await solana.getConfirmedTransactionData(signature);

  const result = await solana.handleConfirmation(
    signature,
    txData,
    inputToken.address,
    outputToken.address,
    walletAddress,
    undefined,
    slippagePct,
  );

  // Remove quote from cache only after successful execution (confirmed)
  if (result.status === 1) {
    quoteCache.delete(quoteId);
    logger.info(
      `Swap executed successfully: ${result.data?.amountIn.toFixed(4)} ${inputToken.symbol} -> ${result.data?.amountOut.toFixed(4)} ${outputToken.symbol}`,
    );
  }

  return result as SwapExecuteResponseType;
}
