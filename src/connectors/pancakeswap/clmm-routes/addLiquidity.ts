import { Contract } from '@ethersproject/contracts';
import { CurrencyAmount, Percent } from '@pancakeswap/sdk';
import { NonfungiblePositionManager, computePoolAddress } from '@pancakeswap/v3-sdk';
import { BigNumber, utils } from 'ethers';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { TransactionStatus } from '../../../schemas/chain-schema';
import { AddLiquidityResponseType } from '../../../schemas/clmm-schema';
import { httpErrors } from '../../../services/error-handler';
import { Pancakeswap } from '../pancakeswap';
import { PancakeswapConfig } from '../pancakeswap.config';
import {
  getPancakeswapV3NftManagerAddress,
  POSITION_MANAGER_ABI,
  getPancakeswapV3PoolDeployerAddress,
} from '../pancakeswap.contracts';
import { formatTokenAmount, v3PositionFromAmounts } from '../pancakeswap.utils';

// Default gas limit for CLMM add liquidity operations
const CLMM_ADD_LIQUIDITY_GAS_LIMIT = 600000;

export async function addLiquidity(
  network: string,
  walletAddress: string,
  positionAddress: string,
  baseTokenAmount: number,
  quoteTokenAmount: number,
  slippagePct: number = PancakeswapConfig.config.slippagePct,
): Promise<AddLiquidityResponseType> {
  if (!positionAddress || (baseTokenAmount === undefined && quoteTokenAmount === undefined)) {
    throw httpErrors.badRequest('Missing required parameters');
  }

  const pancakeswap = await Pancakeswap.getInstance(network);
  const ethereum = await Ethereum.getInstance(network);
  const wallet = await ethereum.getWallet(walletAddress);
  if (!wallet) {
    throw httpErrors.badRequest('Wallet not found');
  }

  const positionManagerAddress = getPancakeswapV3NftManagerAddress(network);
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
  const fee = position.fee;
  const tickLower = position.tickLower;
  const tickUpper = position.tickUpper;

  const pool = await pancakeswap.getV3Pool(token0, token1, fee);
  if (!pool) {
    throw httpErrors.notFound('Pool not found for position');
  }

  const slippageTolerance = new Percent(Math.floor(slippagePct * 100), 10000);

  // token0 is base and token1 quote, as pool-info and position-info name them for this pool
  let token0Amount = CurrencyAmount.fromRawAmount(
    token0,
    baseTokenAmount !== undefined ? utils.parseUnits(baseTokenAmount.toString(), token0.decimals).toString() : 0,
  );
  let token1Amount = CurrencyAmount.fromRawAmount(
    token1,
    quoteTokenAmount !== undefined ? utils.parseUnits(quoteTokenAmount.toString(), token1.decimals).toString() : 0,
  );

  // One amount given: the position takes the other side from it, as quote-liquidity does (#757)
  const newPosition = v3PositionFromAmounts(pool, tickLower, tickUpper, token0Amount.quotient, token1Amount.quotient);
  // the allowance has to cover what the position manager is told to pull, not what was given
  token0Amount = CurrencyAmount.fromRawAmount(token0, newPosition.mintAmounts.amount0);
  token1Amount = CurrencyAmount.fromRawAmount(token1, newPosition.mintAmounts.amount1);

  const increaseLiquidityOptions = {
    tokenId: positionAddress,
    slippageTolerance,
    deadline: Math.floor(Date.now() / 1000) + 60 * 20,
  };

  const { calldata, value } = NonfungiblePositionManager.addCallParameters(newPosition, increaseLiquidityOptions);

  // Check allowances
  if (!token0Amount.equalTo(0) && token0.symbol !== 'WETH') {
    const token0Contract = ethereum.getContract(token0.address, wallet);
    const allowance0 = await ethereum.getERC20Allowance(
      token0Contract,
      wallet,
      positionManagerAddress,
      token0.decimals,
    );
    const currentAllowance0 = BigNumber.from(allowance0.value);
    const requiredAmount0 = BigNumber.from(token0Amount.quotient.toString());

    if (currentAllowance0.lt(requiredAmount0)) {
      throw httpErrors.badRequest(
        `Insufficient ${token0.symbol} allowance. Please approve at least ${formatTokenAmount(requiredAmount0.toString(), token0.decimals)} ${token0.symbol} for the Position Manager (${positionManagerAddress})`,
      );
    }
  }

  if (!token1Amount.equalTo(0) && token1.symbol !== 'WETH') {
    const token1Contract = ethereum.getContract(token1.address, wallet);
    const allowance1 = await ethereum.getERC20Allowance(
      token1Contract,
      wallet,
      positionManagerAddress,
      token1.decimals,
    );
    const currentAllowance1 = BigNumber.from(allowance1.value);
    const requiredAmount1 = BigNumber.from(token1Amount.quotient.toString());

    if (currentAllowance1.lt(requiredAmount1)) {
      throw httpErrors.badRequest(
        `Insufficient ${token1.symbol} allowance. Please approve at least ${formatTokenAmount(requiredAmount1.toString(), token1.decimals)} ${token1.symbol} for the Position Manager (${positionManagerAddress})`,
      );
    }
  }

  const positionManagerWithSigner = new Contract(
    positionManagerAddress,
    [
      {
        inputs: [{ internalType: 'bytes[]', name: 'data', type: 'bytes[]' }],
        name: 'multicall',
        outputs: [{ internalType: 'bytes[]', name: 'results', type: 'bytes[]' }],
        stateMutability: 'payable',
        type: 'function',
      },
    ],
    wallet,
  );

  const txValue = BigNumber.from(value.toString());
  const gasLimit = await ethereum.gasLimitWithMargin(
    positionManagerWithSigner,
    'multicall',
    [[calldata]],
    { value: txValue },
    CLMM_ADD_LIQUIDITY_GAS_LIMIT,
  );
  const txParams = await ethereum.prepareGasOptions(undefined, gasLimit);
  txParams.value = txValue;
  const tx = await positionManagerWithSigner.multicall([calldata], txParams);
  const outcome = await ethereum.handleTransactionConfirmation(tx);
  if (!outcome.confirmed) {
    // Still pending — the mint amounts below were computed before sending and have not moved.
    return { signature: outcome.signature, status: TransactionStatus.PENDING };
  }

  const actualToken0Amount = formatTokenAmount(newPosition.mintAmounts.amount0.toString(), token0.decimals);
  const actualToken1Amount = formatTokenAmount(newPosition.mintAmounts.amount1.toString(), token1.decimals);

  return {
    signature: outcome.signature,
    status: TransactionStatus.CONFIRMED,
    data: {
      poolAddress,
      fee: outcome.fee,
      baseTokenAmountAdded: actualToken0Amount,
      quoteTokenAmountAdded: actualToken1Amount,
    },
  };
}
