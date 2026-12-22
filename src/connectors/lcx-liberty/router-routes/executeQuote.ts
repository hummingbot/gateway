import { BigNumber, utils } from 'ethers';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { quoteCache } from '../../../services/quote-cache';
import { LcxLiberty } from '../lcx-liberty';
import { LcxLibertyConfig } from '../lcx-liberty.config';

import { CONNECTOR, LcxLibertyCachedQuote } from './quoteSwap';

// A multi-hop aggregator route; only a floor, the node's estimate is used when higher.
const DEFAULT_GAS_LIMIT = 350000;

const toHuman = (raw: string, decimals: number): number => Number(raw) / 10 ** decimals;

async function executeQuote(walletAddress: string, network: string, quoteId: string): Promise<SwapExecuteResponseType> {
  const cached: LcxLibertyCachedQuote | null = quoteCache.get(quoteId, CONNECTOR);
  if (!cached) {
    throw httpErrors.badRequest('Quote not found or expired');
  }
  if (cached.network !== network) {
    throw httpErrors.badRequest(`Quote ${quoteId} was priced on ${cached.network}, not ${network}`);
  }

  const { libertyQuote, inputToken, outputToken } = cached;
  if (Date.now() / 1000 >= libertyQuote.expiresAt) {
    quoteCache.delete(quoteId);
    throw httpErrors.badRequest('Quote expired: LCX Liberty DEX quotes can be executed for 120 seconds. Re-quote.');
  }

  const ethereum = await Ethereum.getInstance(network);
  const liberty = await LcxLiberty.getInstance(network);

  logger.info(`Executing LCX Liberty quote ${quoteId} (Liberty ${libertyQuote.quoteId}) on ${network}`);

  const spender = libertyQuote.spender;
  if (!spender) {
    throw httpErrors.serviceUnavailable(`LCX Liberty DEX has no router deployed on ${network}`);
  }

  // The input must be approved to the router the quote names (native coin needs none).
  if (!libertyQuote.nativeIn) {
    const tokenContract = ethereum.getContract(inputToken.address, ethereum.provider);
    const allowance = await ethereum.getERC20AllowanceByAddress(
      tokenContract,
      walletAddress,
      spender,
      inputToken.decimals,
    );
    const required = BigNumber.from(libertyQuote.input.amount);
    if (BigNumber.from(allowance.value).lt(required)) {
      throw httpErrors.badRequest(
        `Insufficient allowance for ${inputToken.symbol}. Required: ${toHuman(libertyQuote.input.amount, inputToken.decimals)}, ` +
          `Current: ${toHuman(allowance.value.toString(), inputToken.decimals)}. ` +
          `Approve ${spender} with /chains/ethereum/approve.`,
      );
    }
  }

  // Calldata for the quote the caller was shown, paying the output to the executing wallet.
  const build = await liberty.buildSwap(libertyQuote.quoteId, walletAddress, LcxLibertyConfig.config.deadlineSecs);

  // Only ever send to the router the allowance was checked against.
  if (utils.getAddress(build.swap.to) !== utils.getAddress(spender)) {
    throw httpErrors.internalServerError(
      `LCX Liberty DEX built a transaction to ${build.swap.to}, not to the quoted router ${spender}; refusing to send it`,
    );
  }

  // Liberty's gas estimate (or a conservative default) is the floor under the node's own.
  const builtGas = Number(build.swap.gas);
  const gasLimit = Number.isFinite(builtGas) && builtGas > 0 ? builtGas : DEFAULT_GAS_LIMIT;
  const txResponse = await ethereum.sendTransactionForWallet(walletAddress, {
    to: build.swap.to,
    data: build.swap.data,
    value: build.swap.value || '0',
    gasLimit,
    description: `LCX Liberty swap of ${libertyQuote.input.amount} ${inputToken.address}`,
  });
  const txReceipt = await ethereum.handleTransactionExecution(txResponse);

  const expectedAmountIn = toHuman(libertyQuote.input.amount, inputToken.decimals);
  const expectedAmountOut = toHuman(build.amountOut || libertyQuote.output.amount, outputToken.decimals);

  const result = ethereum.handleExecuteQuoteTransactionConfirmation(
    txReceipt,
    inputToken.address,
    outputToken.address,
    expectedAmountIn,
    expectedAmountOut,
    cached.side,
    txResponse.hash,
    cached.slippagePct,
  );

  if (result.status === -1) {
    throw httpErrors.transactionFailed('Transaction failed on-chain');
  }
  if (result.status === 0) {
    logger.info(`Transaction ${result.signature || 'pending'} is still pending`);
    return result;
  }

  logger.info(
    `LCX Liberty swap executed: ${expectedAmountIn} ${inputToken.symbol} -> ~${expectedAmountOut} ${outputToken.symbol}`,
  );
  quoteCache.delete(quoteId);
  return result;
}

export { executeQuote };
