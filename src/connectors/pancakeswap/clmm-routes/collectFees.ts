import { Contract } from '@ethersproject/contracts';
import { CurrencyAmount } from '@pancakeswap/sdk';
import { NonfungiblePositionManager, computePoolAddress } from '@pancakeswap/v3-sdk';
import { Address } from 'viem';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { TransactionStatus } from '../../../schemas/chain-schema';
import { CollectFeesResponseType } from '../../../schemas/clmm-schema';
import { httpErrors } from '../../../services/error-handler';
import { positionManagerCall, readV3PositionSettlement, simulateV3CollectableFees } from '../../clmm-v3-utils';
import { Pancakeswap } from '../pancakeswap';
import {
  POSITION_MANAGER_ABI,
  getPancakeswapV3NftManagerAddress,
  getPancakeswapV3PoolDeployerAddress,
} from '../pancakeswap.contracts';
import { formatTokenAmount } from '../pancakeswap.utils';

// Default gas limit for CLMM collect fees operations
const CLMM_COLLECT_FEES_GAS_LIMIT = 200000;

export async function collectFees(
  network: string,
  walletAddress: string,
  positionAddress: string,
): Promise<CollectFeesResponseType> {
  if (!positionAddress) {
    throw httpErrors.badRequest('Missing required parameters');
  }

  const pancakeswap = await Pancakeswap.getInstance(network);
  const ethereum = await Ethereum.getInstance(network);

  const positionManagerAddress = getPancakeswapV3NftManagerAddress(network);

  try {
    await pancakeswap.checkNFTOwnership(positionAddress, walletAddress);
  } catch (error: any) {
    if (error.message.includes('is not owned by')) {
      throw httpErrors.forbidden(error.message);
    }
    throw httpErrors.badRequest(error.message);
  }

  const positionManager = new Contract(positionManagerAddress, POSITION_MANAGER_ABI, ethereum.provider);
  const position = await positionManager.positions(positionAddress);

  const token0 = await pancakeswap.getToken(position.token0);
  const token1 = await pancakeswap.getToken(position.token1);

  // The pool this position belongs to, derived from the same inputs position-info
  // uses. The unified route is position-addressed and never receives a pool, so
  // deriving it here is what lets the response name the venue it acted on.
  const poolAddress = computePoolAddress({
    deployerAddress: getPancakeswapV3PoolDeployerAddress(network),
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

  if (feeAmount0.eq(0) && feeAmount1.eq(0)) {
    throw httpErrors.badRequest('No fees to collect');
  }

  const expectedCurrencyOwed0 = CurrencyAmount.fromRawAmount(token0, feeAmount0.toString());
  const expectedCurrencyOwed1 = CurrencyAmount.fromRawAmount(token1, feeAmount1.toString());

  const collectParams = {
    tokenId: positionAddress,
    expectedCurrencyOwed0,
    expectedCurrencyOwed1,
    recipient: walletAddress as Address,
  };

  const { calldata, value } = NonfungiblePositionManager.collectCallParameters(collectParams);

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
