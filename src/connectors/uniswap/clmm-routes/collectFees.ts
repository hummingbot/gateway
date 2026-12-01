import { Contract } from '@ethersproject/contracts';
import { CurrencyAmount } from '@uniswap/sdk-core';
import { NonfungiblePositionManager, computePoolAddress } from '@uniswap/v3-sdk';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { TransactionStatus } from '../../../schemas/chain-schema';
import { CollectFeesResponseType } from '../../../schemas/clmm-schema';
import { httpErrors } from '../../../services/error-handler';
import { positionManagerCall, readV3PositionSettlement, simulateV3CollectableFees } from '../../clmm-v3-utils';
import { Uniswap } from '../uniswap';
import { POSITION_MANAGER_ABI, getUniswapV3NftManagerAddress, getUniswapV3FactoryAddress } from '../uniswap.contracts';
import { formatTokenAmount } from '../uniswap.utils';

// Default gas limit for CLMM collect fees operations
const CLMM_COLLECT_FEES_GAS_LIMIT = 200000;

export async function collectFees(
  network: string,
  walletAddress: string,
  positionAddress: string,
): Promise<CollectFeesResponseType> {
  // Validate essential parameters
  if (!positionAddress) {
    throw httpErrors.badRequest('Missing required parameters');
  }

  // Get Uniswap and Ethereum instances
  const uniswap = await Uniswap.getInstance(network);
  const ethereum = await Ethereum.getInstance(network);

  // Get position manager address
  const positionManagerAddress = getUniswapV3NftManagerAddress(network);

  // Check NFT ownership
  try {
    await uniswap.checkNFTOwnership(positionAddress, walletAddress);
  } catch (error: any) {
    if (error.message.includes('is not owned by')) {
      throw httpErrors.forbidden(error.message);
    }
    throw httpErrors.badRequest(error.message);
  }

  // Create position manager contract for reading position data
  const positionManager = new Contract(positionManagerAddress, POSITION_MANAGER_ABI, ethereum.provider);

  // Get position details
  const position = await positionManager.positions(positionAddress);

  // Get tokens by address
  const token0 = await uniswap.getToken(position.token0);
  const token1 = await uniswap.getToken(position.token1);

  // The pool this position belongs to, derived from the same inputs position-info
  // uses. The unified route is position-addressed and never receives a pool, so
  // deriving it here is what lets the response name the venue it acted on.
  const poolAddress = computePoolAddress({
    factoryAddress: getUniswapV3FactoryAddress(network),
    tokenA: token0,
    tokenB: token1,
    fee: position.fee,
  });

  // What a collect would pay now. tokensOwed is stale until the position is touched, so an
  // untouched position read as having nothing to collect however much it had earned.
  const { fees0: feeAmount0, fees1: feeAmount1 } = await simulateV3CollectableFees(
    ethereum.provider,
    positionManagerAddress,
    positionAddress,
    walletAddress,
  );

  // If no fees to collect, throw an error
  if (feeAmount0.eq(0) && feeAmount1.eq(0)) {
    throw httpErrors.badRequest('No fees to collect');
  }

  // Create CurrencyAmount objects for fees
  const expectedCurrencyOwed0 = CurrencyAmount.fromRawAmount(token0, feeAmount0.toString());
  const expectedCurrencyOwed1 = CurrencyAmount.fromRawAmount(token1, feeAmount1.toString());

  // Create parameters for collecting fees
  const collectParams = {
    tokenId: positionAddress,
    expectedCurrencyOwed0,
    expectedCurrencyOwed1,
    recipient: walletAddress,
  };

  // Get calldata for collecting fees
  const { calldata, value } = NonfungiblePositionManager.collectCallParameters(collectParams);

  // Execute the transaction to collect fees
  const tx = await ethereum.sendTransactionForWallet(
    walletAddress,
    positionManagerCall(
      positionManagerAddress,
      calldata,
      value,
      CLMM_COLLECT_FEES_GAS_LIMIT,
      `collect fees of position ${positionAddress}`,
    ),
  );

  // Wait for transaction confirmation
  const outcome = await ethereum.handleTransactionConfirmation(tx);
  if (!outcome.confirmed) {
    // Still pending — nothing has been paid yet.
    return { signature: outcome.signature, status: TransactionStatus.PENDING };
  }

  // What the collect paid, read from its receipt.
  const settlement = readV3PositionSettlement(outcome.receipt, positionManagerAddress, positionAddress);
  const token0FeeAmount = formatTokenAmount(settlement.fees0.toString(), token0.decimals);
  const token1FeeAmount = formatTokenAmount(settlement.fees1.toString(), token1.decimals);

  // token0 is base and token1 quote, as pool-info and position-info name them for this pool.
  const baseFeeAmountCollected = token0FeeAmount;
  const quoteFeeAmountCollected = token1FeeAmount;

  return {
    signature: outcome.signature,
    status: TransactionStatus.CONFIRMED,
    data: {
      poolAddress,
      fee: outcome.fee,
      baseFeeAmountCollected,
      quoteFeeAmountCollected,
    },
  };
}
