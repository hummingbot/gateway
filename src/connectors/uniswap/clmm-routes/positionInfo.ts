import { Contract } from '@ethersproject/contracts';
import { Position, tickToPrice, computePoolAddress } from '@uniswap/v3-sdk';
import { FastifyInstance } from 'fastify';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { PositionInfo } from '../../../schemas/clmm-schema';
import { simulateV3CollectableFees } from '../../clmm-v3-utils';
import { Uniswap } from '../uniswap';
import { POSITION_MANAGER_ABI, getUniswapV3NftManagerAddress, getUniswapV3FactoryAddress } from '../uniswap.contracts';
import { formatTokenAmount } from '../uniswap.utils';

export async function getPositionInfo(
  fastify: FastifyInstance,
  network: string,
  positionAddress: string,
): Promise<PositionInfo> {
  const uniswap = await Uniswap.getInstance(network);
  const ethereum = await Ethereum.getInstance(network);

  if (!positionAddress) {
    throw fastify.httpErrors.badRequest('Position token ID is required');
  }

  // Get the position manager contract address
  const positionManagerAddress = getUniswapV3NftManagerAddress(network);

  // Create the position manager contract instance
  const positionManager = new Contract(positionManagerAddress, POSITION_MANAGER_ABI, ethereum.provider);

  // Get position details by token ID
  const positionDetails = await positionManager.positions(positionAddress);

  // Get the token addresses from the position
  const token0Address = positionDetails.token0;
  const token1Address = positionDetails.token1;

  // Get the tokens from addresses
  const token0 = await uniswap.getToken(token0Address);
  const token1 = await uniswap.getToken(token1Address);

  // Get position ticks
  const tickLower = positionDetails.tickLower;
  const tickUpper = positionDetails.tickUpper;
  const liquidity = positionDetails.liquidity;
  const fee = positionDetails.fee;

  // Fees earned so far. tokensOwed only catches up when the position is touched, so it read
  // zero for an untouched position; a simulated collect returns what is really owed.
  const owed = await simulateV3CollectableFees(ethereum.provider, positionManagerAddress, positionAddress);
  const feeAmount0 = formatTokenAmount(owed.fees0.toString(), token0.decimals);
  const feeAmount1 = formatTokenAmount(owed.fees1.toString(), token1.decimals);

  // Get the pool associated with the position
  const pool = await uniswap.getV3Pool(token0, token1, fee);
  if (!pool) {
    throw fastify.httpErrors.notFound('Pool not found for position');
  }

  // Calculate price range
  const lowerPrice = tickToPrice(token0, token1, tickLower).toSignificant(6);
  const upperPrice = tickToPrice(token0, token1, tickUpper).toSignificant(6);

  // Calculate current price
  const price = pool.token0Price.toSignificant(6);

  // Create a Position instance to calculate token amounts
  const position = new Position({
    pool,
    tickLower,
    tickUpper,
    liquidity: liquidity.toString(),
  });

  // Get token amounts in the position
  const token0Amount = formatTokenAmount(position.amount0.quotient.toString(), token0.decimals);
  const token1Amount = formatTokenAmount(position.amount1.quotient.toString(), token1.decimals);

  // token0 is base and token1 quote, the orientation pool-info gives the same pool, so the
  // price and range above (token1 per token0) are quote per base and agree with pool-info.
  const [baseTokenAddress, quoteTokenAddress] = [token0.address, token1.address];
  const [baseTokenAmount, quoteTokenAmount] = [token0Amount, token1Amount];
  const [baseFeeAmount, quoteFeeAmount] = [feeAmount0, feeAmount1];

  // Get the actual pool address using computePoolAddress
  const poolAddress = computePoolAddress({
    factoryAddress: getUniswapV3FactoryAddress(network),
    tokenA: token0,
    tokenB: token1,
    fee,
  });

  return {
    address: positionAddress,
    poolAddress,
    baseTokenAddress,
    quoteTokenAddress,
    baseTokenAmount,
    quoteTokenAmount,
    baseFeeAmount,
    quoteFeeAmount,
    lowerBinId: tickLower,
    upperBinId: tickUpper,
    lowerPrice: parseFloat(lowerPrice),
    upperPrice: parseFloat(upperPrice),
    price: parseFloat(price),
  };
}
