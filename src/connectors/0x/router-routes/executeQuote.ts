import { BigNumber } from 'ethers';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { resolveSwapAmounts } from '../../../chains/ethereum/swap-amounts';
import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { quoteCache } from '../../../services/quote-cache';
import { ZeroX } from '../0x';

async function executeQuote(walletAddress: string, network: string, quoteId: string): Promise<SwapExecuteResponseType> {
  // Retrieve cached quote from global cache
  const quote = quoteCache.get(quoteId, '0x');
  if (!quote) {
    throw httpErrors.badRequest('Quote not found or expired');
  }

  const request = quoteCache.getRequest(quoteId, '0x');
  const ethereum = await Ethereum.getInstance(network);
  const zeroX = await ZeroX.getInstance(network);

  logger.info(`Executing quote ${quoteId} on ${network}`);

  // Check allowance for the sell token
  if (quote.sellTokenAddress !== ethereum.nativeTokenSymbol) {
    const sellTokenInfo = await ethereum.getToken(quote.sellTokenAddress);
    if (!sellTokenInfo) {
      throw httpErrors.badRequest(`Token ${quote.sellTokenAddress} not found`);
    }

    const tokenContract = ethereum.getContract(quote.sellTokenAddress, ethereum.provider);
    const allowance = await ethereum.getERC20AllowanceByAddress(
      tokenContract,
      walletAddress,
      quote.allowanceTarget,
      sellTokenInfo.decimals,
    );

    const requiredAllowance = BigNumber.from(quote.sellAmount);
    if (BigNumber.from(allowance.value).lt(requiredAllowance)) {
      throw httpErrors.badRequest(
        `Insufficient allowance for ${sellTokenInfo.symbol}. Required: ${zeroX.formatTokenAmount(quote.sellAmount, sellTokenInfo.decimals)}, Current: ${zeroX.formatTokenAmount(allowance.value.toString(), sellTokenInfo.decimals)}`,
      );
    }
  }

  // Execute the swap transaction. The gas figure 0x simulated is the floor under the node's
  // own estimate.
  const txResponse = await ethereum.sendTransactionForWallet(walletAddress, {
    to: quote.to,
    data: quote.data,
    value: quote.value,
    gasLimit: parseInt(quote.estimatedGas || quote.gas),
    description: `0x swap of ${quote.sellAmount} ${quote.sellTokenAddress}`,
  });
  const txReceipt = await ethereum.handleTransactionExecution(txResponse);

  // Get token info for formatting amounts
  const sellTokenInfo = await ethereum.getToken(quote.sellTokenAddress);
  const buyTokenInfo = await ethereum.getToken(quote.buyTokenAddress);

  if (!sellTokenInfo || !buyTokenInfo) {
    throw httpErrors.badRequest('Token info not found');
  }

  // Calculate expected amounts from the quote
  const expectedAmountIn = parseFloat(zeroX.formatTokenAmount(quote.sellAmount, sellTokenInfo.decimals));
  const expectedAmountOut = parseFloat(zeroX.formatTokenAmount(quote.buyAmount, buyTokenInfo.decimals));

  const { amountIn, amountOut, amountSources } = resolveSwapAmounts(
    txReceipt,
    walletAddress,
    { address: quote.sellTokenAddress, decimals: sellTokenInfo.decimals },
    { address: quote.buyTokenAddress, decimals: buyTokenInfo.decimals },
    expectedAmountIn,
    expectedAmountOut,
  );

  // Use the new handleExecuteQuoteTransactionConfirmation helper
  const result = ethereum.handleExecuteQuoteTransactionConfirmation(
    txReceipt,
    quote.sellTokenAddress,
    quote.buyTokenAddress,
    amountIn,
    amountOut,
    request?.side,
    txResponse.hash,
    request?.slippagePct,
  );

  // Handle different transaction states
  if (result.status === -1) {
    // Transaction failed
    throw httpErrors.internalServerError('Transaction failed on-chain');
  }

  if (result.status === 0) {
    // Transaction is still pending
    logger.info(`Transaction ${result.signature || 'pending'} is still pending`);
    return result;
  }

  // Transaction confirmed (status === 1)
  logger.info(
    `Swap executed successfully: ${amountIn.toFixed(4)} ${sellTokenInfo.symbol} -> ${amountOut.toFixed(4)} ${buyTokenInfo.symbol}`,
  );

  // Remove quote from cache only after successful execution (confirmed)
  quoteCache.delete(quoteId);

  return { ...result, data: result.data && { ...result.data, amountSources } };
}

export { executeQuote };
