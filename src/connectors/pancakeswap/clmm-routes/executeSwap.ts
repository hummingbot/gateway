import { BigNumber, utils } from 'ethers';

import { Ethereum, EthereumTransactionOutcome } from '../../../chains/ethereum/ethereum';
import { TransactionStatus } from '../../../schemas/chain-schema';
import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { logger } from '../../../services/logger';
import { readV3SwapAmounts } from '../../clmm-v3-utils';
import { Pancakeswap } from '../pancakeswap';
import { PancakeswapConfig } from '../pancakeswap.config';
import { getPancakeswapV3SwapRouter02Address, ISwapRouter02ABI } from '../pancakeswap.contracts';
import { formatTokenAmount } from '../pancakeswap.utils';

import { getPancakeswapClmmQuote, resolveCounterToken } from './quoteSwap';

// Default gas limit for CLMM swap operations
const CLMM_SWAP_GAS_LIMIT = 350000;

// PancakeSwap V3 pool `Swap`: Uniswap V3's event plus protocolFeesToken0/1, so a different topic
const SWAP_EVENT_TOPIC = utils.id('Swap(address,address,int256,int256,uint160,uint128,int24,uint128,uint128)');

export async function executeClmmSwap(
  network: string,
  walletAddress: string,
  poolAddress: string,
  baseToken: string,
  side: 'BUY' | 'SELL',
  amount: number,
  slippagePct: number = PancakeswapConfig.config.slippagePct,
): Promise<SwapExecuteResponseType> {
  const ethereum = await Ethereum.getInstance(network);
  await ethereum.init();

  await Pancakeswap.getInstance(network);

  // Standardized: quote token is derived from the pool given poolAddress + baseToken.
  const quoteToken = await resolveCounterToken(network, poolAddress, baseToken);

  // Get quote using the shared quote function
  const { quote } = await getPancakeswapClmmQuote(
    network,
    poolAddress,
    baseToken,
    quoteToken,
    amount,
    side,
    slippagePct,
  );

  // Check if this is a hardware wallet

  // Get SwapRouter02 contract address
  const routerAddress = getPancakeswapV3SwapRouter02Address(network);

  logger.info(`Executing swap using SwapRouter02:`);
  logger.info(`Router address: ${routerAddress}`);
  logger.info(`Pool address: ${poolAddress}`);
  logger.info(`Input token: ${quote.inputToken.address}`);
  logger.info(`Output token: ${quote.outputToken.address}`);
  logger.info(`Side: ${side}`);
  logger.info(`Fee tier: ${quote.feeTier}`);

  // Check allowance for input token
  const amountNeeded = side === 'SELL' ? quote.rawAmountIn : quote.rawMaxAmountIn;

  // Use provider for both hardware and regular wallets to check allowance
  const tokenContract = ethereum.getContract(quote.inputToken.address, ethereum.provider);
  const allowance = await tokenContract.allowance(walletAddress, routerAddress);
  const currentAllowance = BigNumber.from(allowance);

  logger.info(
    `Current allowance: ${formatTokenAmount(currentAllowance.toString(), quote.inputToken.decimals)} ${quote.inputToken.symbol}`,
  );
  logger.info(
    `Amount needed: ${formatTokenAmount(amountNeeded, quote.inputToken.decimals)} ${quote.inputToken.symbol}`,
  );

  // Check if allowance is sufficient
  if (currentAllowance.lt(amountNeeded)) {
    logger.error(`Insufficient allowance for ${quote.inputToken.symbol}`);
    const requiredFormatted = formatTokenAmount(amountNeeded, quote.inputToken.decimals);
    const currentFormatted = formatTokenAmount(currentAllowance.toString(), quote.inputToken.decimals);
    throw httpErrors.badRequest(
      `Insufficient allowance for ${quote.inputToken.symbol}. ` +
        `Current: ${currentFormatted} ${quote.inputToken.symbol}, Required: ${requiredFormatted} ${quote.inputToken.symbol}. ` +
        `To swap with PancakeSwap CLMM, you need to approve the spender "pancakeswap/clmm/swap" instead of "pancakeswap/clmm". ` +
        `This will approve the SwapRouter02 address (${routerAddress}), which is used for routing swaps to CLMM pools. ` +
        `The "pancakeswap/clmm" spender is only for adding liquidity to pools.`,
    );
  }

  logger.info(
    `Sufficient allowance exists: ${formatTokenAmount(currentAllowance.toString(), quote.inputToken.decimals)} ${quote.inputToken.symbol}`,
  );

  // Build swap parameters
  const swapParams = {
    tokenIn: quote.inputToken.address,
    tokenOut: quote.outputToken.address,
    fee: quote.feeTier,
    recipient: walletAddress,
    amountIn: 0,
    amountOut: 0,
    amountInMaximum: 0,
    amountOutMinimum: 0,
    // No price limit: slippage protection comes from amountOutMinimum / amountInMaximum
    // (set from the quote below), as in the Uniswap CLMM route. The trade's average
    // execution price is not a valid limit: the pool's price crosses it partway through
    // the swap. It also cannot be encoded here: PancakeSwap prices hold native bigints,
    // which the Uniswap SDK's JSBI encoder rejects ("Cannot convert ... to a BigInt").
    sqrtPriceLimitX96: '0',
  };

  let outcome: EthereumTransactionOutcome;

  try {
    // Build the swap transaction data
    const iface = new utils.Interface(ISwapRouter02ABI);
    // PancakeSwap's V3 SwapRouter takes a deadline in the swap struct (Uniswap's SwapRouter02
    // does not); without it the call cannot be encoded.
    const deadline = Math.floor(Date.now() / 1000) + 300;
    let data;

    if (side === 'SELL') {
      // exactInputSingle - we know the exact input amount
      swapParams.amountIn = quote.rawAmountIn;
      swapParams.amountOutMinimum = quote.rawMinAmountOut;

      logger.info(`ExactInputSingle params:`);
      logger.info(`  amountIn: ${swapParams.amountIn}`);
      logger.info(`  amountOutMinimum: ${swapParams.amountOutMinimum}`);

      const exactInputParams = {
        tokenIn: swapParams.tokenIn,
        tokenOut: swapParams.tokenOut,
        fee: swapParams.fee,
        recipient: swapParams.recipient,
        deadline,
        amountIn: swapParams.amountIn,
        amountOutMinimum: swapParams.amountOutMinimum,
        sqrtPriceLimitX96: swapParams.sqrtPriceLimitX96,
      };

      data = iface.encodeFunctionData('exactInputSingle', [exactInputParams]);
    } else {
      // exactOutputSingle - we know the exact output amount
      swapParams.amountOut = quote.rawAmountOut;
      swapParams.amountInMaximum = quote.rawMaxAmountIn;

      logger.info(`ExactOutputSingle params:`);
      logger.info(`  amountOut: ${swapParams.amountOut}`);
      logger.info(`  amountInMaximum: ${swapParams.amountInMaximum}`);

      const exactOutputParams = {
        tokenIn: swapParams.tokenIn,
        tokenOut: swapParams.tokenOut,
        fee: swapParams.fee,
        recipient: swapParams.recipient,
        deadline,
        amountOut: swapParams.amountOut,
        amountInMaximum: swapParams.amountInMaximum,
        sqrtPriceLimitX96: swapParams.sqrtPriceLimitX96,
      };

      data = iface.encodeFunctionData('exactOutputSingle', [exactOutputParams]);
    }

    const txResponse = await ethereum.sendTransactionForWallet(walletAddress, {
      to: routerAddress,
      data,
      gasLimit: CLMM_SWAP_GAS_LIMIT,
      description: `swap ${side} on ${routerAddress}`,
    });
    outcome = await ethereum.handleTransactionConfirmation(txResponse);

    // A revert threw out of the confirmation helper as a 400 TRANSACTION_FAILED. What is left
    // is a transaction that is still pending after the extended poll: report it as PENDING
    // with its hash rather than dereferencing a null receipt and losing the hash to a 500.
    if (!outcome.confirmed) {
      return { signature: outcome.signature, status: TransactionStatus.PENDING };
    }

    logger.info(`Transaction hash: ${outcome.signature}`);
    logger.info(`Gas used: ${outcome.receipt.gasUsed.toString()}`);

    // Report what the swap moved, not what the quote predicted (#755). A settled swap must still
    // return its hash, so an undecodable receipt is logged loudly instead of thrown.
    const executed = readV3SwapAmounts(
      outcome.receipt,
      poolAddress,
      SWAP_EVENT_TOPIC,
      quote.inputToken.decimals,
      quote.outputToken.decimals,
    );
    if (!executed) {
      logger.warn(
        `No Swap event for pool ${poolAddress} in ${outcome.signature}: reporting quoted ` +
          'amounts, which may not match the fill.',
      );
    }
    const amountIn = executed ? executed.amountIn : quote.estimatedAmountIn;
    const amountOut = executed ? executed.amountOut : quote.estimatedAmountOut;

    // Calculate balance changes as numbers
    const baseTokenBalanceChange = side === 'BUY' ? amountOut : -amountIn;
    const quoteTokenBalanceChange = side === 'BUY' ? -amountIn : amountOut;

    // Determine token addresses for computed fields
    const tokenIn = quote.inputToken.address;
    const tokenOut = quote.outputToken.address;

    return {
      signature: outcome.signature,
      status: TransactionStatus.CONFIRMED,
      data: {
        tokenIn,
        tokenOut,
        amountIn,
        amountOut,
        fee: outcome.fee,
        baseTokenBalanceChange,
        quoteTokenBalanceChange,
        slippagePct,
      },
    };
  } catch (error) {
    logger.error(`Swap execution error: ${error.message}`);
    if (error.transaction) {
      logger.debug(`Transaction details: ${JSON.stringify(error.transaction)}`);
    }
    if (error.receipt) {
      logger.debug(`Transaction receipt: ${JSON.stringify(error.receipt)}`);
    }

    // Handle specific error cases
    if (error.message && error.message.includes('insufficient funds')) {
      throw httpErrors.badRequest(
        'Insufficient funds for transaction. Please ensure you have enough ETH to cover gas costs.',
      );
    } else if (error.message.includes('rejected on Ledger')) {
      throw httpErrors.badRequest('Transaction rejected on Ledger device');
    } else if (error.message.includes('Ledger device is locked')) {
      throw httpErrors.badRequest(error.message);
    } else if (error.message.includes('Wrong app is open')) {
      throw httpErrors.badRequest(error.message);
    }

    // Re-throw if already a fastify error
    if (error.statusCode) {
      throw error;
    }

    throw httpErrors.internalServerError(`Failed to execute swap: ${error.message}`);
  }
}

// Export executeSwap alias for uniform chain route imports
export { executeClmmSwap as executeSwap };
