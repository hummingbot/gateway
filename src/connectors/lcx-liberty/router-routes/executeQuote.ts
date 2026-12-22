import { BigNumber } from 'ethers';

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

  // Every input Gateway quotes is an ERC-20 from its token list, so it must be approved to
  // the router. That is the router pinned for this network, never an address from the API.
  const router = liberty.router;
  const tokenContract = ethereum.getContract(inputToken.address, ethereum.provider);
  const allowance = await ethereum.getERC20AllowanceByAddress(
    tokenContract,
    walletAddress,
    router,
    inputToken.decimals,
  );
  const required = BigNumber.from(libertyQuote.input.amount);
  if (BigNumber.from(allowance.value).lt(required)) {
    throw httpErrors.badRequest(
      `Insufficient allowance for ${inputToken.symbol}. Required: ${toHuman(libertyQuote.input.amount, inputToken.decimals)}, ` +
        `Current: ${toHuman(allowance.value.toString(), inputToken.decimals)}. ` +
        `Approve ${router} with /chains/ethereum/approve.`,
    );
  }

  // Calldata for the quote the caller was shown, paying the output to the executing wallet.
  // buildSwap refuses any transaction not addressed to the pinned router or carrying native value.
  const build = await liberty.buildSwap(libertyQuote.quoteId, walletAddress, LcxLibertyConfig.config.deadlineSecs);

  // Liberty's gas estimate (or a conservative default) is the floor under the node's own.
  const builtGas = Number(build.swap.gas);
  const gasLimit = Number.isFinite(builtGas) && builtGas > 0 ? builtGas : DEFAULT_GAS_LIMIT;
  const txResponse = await ethereum.sendTransactionForWallet(walletAddress, {
    to: router,
    data: build.swap.data,
    value: 0,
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
