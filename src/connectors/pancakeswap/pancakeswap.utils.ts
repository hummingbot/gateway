import { Contract } from '@ethersproject/contracts';
import { Token } from '@pancakeswap/sdk';
import { FeeAmount, Pool as V3Pool, Position } from '@pancakeswap/v3-sdk';
import { FastifyInstance } from 'fastify';

import { Ethereum } from '../../chains/ethereum/ethereum';
import { httpErrors } from '../../services/error-handler';
import { logger } from '../../services/logger';

import { Pancakeswap } from './pancakeswap';
import { IPancakeswapV2PairABI } from './pancakeswap.contracts';

/**
 * Check if a string is a valid fraction (in the form of 'a/b')
 * @param value The string to check
 * @returns True if the string is a valid fraction, false otherwise
 */
export function isFractionString(value: string): boolean {
  return value.includes('/') && value.split('/').length === 2;
}

/**
 * Determine if a pool address is a valid Pancakeswap V2 pool
 * @param poolAddress The pool address to check
 * @returns True if the address is a valid Pancakeswap V2 pool, false otherwise
 */
export const isValidV2Pool = async (poolAddress: string): Promise<boolean> => {
  try {
    // This would typically check if the contract at poolAddress conforms to the V2 Pair interface
    // For now, we'll just check if it's a valid address
    return poolAddress && poolAddress.length === 42 && poolAddress.startsWith('0x');
  } catch (error) {
    logger.error(`Error validating V2 pool: ${error}`);
    return false;
  }
};

/**
 * Determine if a pool address is a valid Pancakeswap V3 pool
 * @param poolAddress The pool address to check
 * @returns True if the address is a valid Pancakeswap V3 pool, false otherwise
 */
export const isValidV3Pool = async (poolAddress: string): Promise<boolean> => {
  try {
    // This would typically check if the contract at poolAddress conforms to the V3 Pool interface
    // For now, we'll just check if it's a valid address
    return poolAddress && poolAddress.length === 42 && poolAddress.startsWith('0x');
  } catch (error) {
    logger.error(`Error validating V3 pool: ${error}`);
    return false;
  }
};

/**
 * Parse a fee tier string to a FeeAmount enum value
 * @param feeTier The fee tier string ('LOWEST', 'LOW', 'MEDIUM', 'HIGH')
 * @returns The corresponding FeeAmount enum value
 */
export const parseFeeTier = (feeTier: string): FeeAmount => {
  switch (feeTier.toUpperCase()) {
    case 'LOWEST':
      return FeeAmount.LOWEST;
    case 'LOW':
      return FeeAmount.LOW;
    case 'MEDIUM':
      return FeeAmount.MEDIUM;
    case 'HIGH':
      return FeeAmount.HIGH;
    default:
      return FeeAmount.MEDIUM;
  }
};

/**
 * Find the pool address for a token pair in either Pancakeswap V2 or V3
 * @param baseToken The base token symbol or address
 * @param quoteToken The quote token symbol or address
 * @param poolType 'amm' for Pancakeswap V2 or 'clmm' for Pancakeswap V3
 * @param network Network name (e.g., 'base', 'mainnet') - now required for pool lookup
 * @returns The pool address if found, otherwise null
 */
export const findPoolAddress = (
  _baseToken: string,
  _quoteToken: string,
  _poolType: 'amm' | 'clmm',
  _network: string,
): string | null => {
  // Pools are now managed separately, return null for dynamic pool discovery
  return null;
};

/**
 * Format token amounts for display
 * @param amount The raw amount as a string or number
 * @param decimals The token decimals
 * @returns The formatted token amount
 */
export const formatTokenAmount = (amount: string | number, decimals: number): number => {
  try {
    if (typeof amount === 'string') {
      return parseFloat(amount) / Math.pow(10, decimals);
    }
    return amount / Math.pow(10, decimals);
  } catch (error) {
    logger.error(`Error formatting token amount: ${error}`);
    return 0;
  }
};

/**
 * Gets a Pancakeswap Token from a token symbol
 * This helper function is used by the AMM and CLMM routes
 * @param fastify Fastify instance for error handling
 * @param ethereum Ethereum instance to look up tokens
 * @param tokenSymbol The token symbol to look up
 * @returns A Pancakeswap SDK Token object
 */
export async function getFullTokenFromSymbol(
  fastify: FastifyInstance,
  ethereum: Ethereum,
  pancakeswap: Pancakeswap,
  tokenSymbol: string,
): Promise<Token> {
  if (!ethereum.ready()) {
    await ethereum.init();
  }

  // Get token from local token list
  const tokenInfo = await ethereum.getToken(tokenSymbol);

  if (!tokenInfo) {
    throw fastify.httpErrors.badRequest(`Token ${tokenSymbol} is not supported`);
  }

  // Convert to Pancakeswap SDK Token
  return pancakeswap.getPancakeswapToken(tokenInfo);
}

/**
 * Creates a Pancakeswap V3 Pool instance around a caller-supplied tick data provider.
 *
 * The provider is required: this helper used to install a fabricated one that reported
 * zero net liquidity at every tick, which silently priced swaps as if the pool's active
 * liquidity never ended. Callers must pass a real provider, for example
 * PancakeswapV3TickDataProvider from ./pancakeswap.tick-provider.
 *
 * @param tokenA The first token in the pair
 * @param tokenB The second token in the pair
 * @param fee The fee for the pool
 * @param sqrtPriceX96 The square root price as a Q64.96
 * @param liquidity The liquidity of the pool
 * @param tick The current tick of the pool
 * @param tickDataProvider On-chain tick data for the pool
 * @returns A V3Pool instance with the supplied tick data provider
 */
export function getPancakeswapV3PoolWithTickProvider(
  tokenA: Token,
  tokenB: Token,
  fee: FeeAmount,
  sqrtPriceX96: string,
  liquidity: string,
  tick: number,
  tickDataProvider: PancakeswapV3TickProvider,
): V3Pool {
  if (!tickDataProvider) {
    throw new Error('getPancakeswapV3PoolWithTickProvider requires an on-chain tick data provider');
  }
  return new V3Pool(tokenA, tokenB, fee, sqrtPriceX96, liquidity, tick, tickDataProvider);
}

/** The tick reads @pancakeswap/v3-sdk's Pool performs while pricing a trade. */
export interface PancakeswapV3TickProvider {
  getTick(tick: number): Promise<{ index: number; liquidityNet: bigint; liquidityGross?: bigint }>;
  nextInitializedTickWithinOneWord(tick: number, lte: boolean, tickSpacing: number): Promise<[number, boolean]>;
}

/**
 * Pool info interface for Pancakeswap pools
 */
export interface PancakeswapPoolInfo {
  baseTokenAddress: string;
  quoteTokenAddress: string;
  poolType: 'amm' | 'clmm';
}

/**
 * Get pool information for a Pancakeswap V2 (AMM) pool
 * @param poolAddress The pool address
 * @param network The network name
 * @returns Pool information with base and quote token addresses
 */
export async function getV2PoolInfo(poolAddress: string, network: string): Promise<PancakeswapPoolInfo | null> {
  try {
    const ethereum = await Ethereum.getInstance(network);

    // Create pair contract
    const pairContract = new Contract(poolAddress, IPancakeswapV2PairABI.abi, ethereum.provider);

    // Get token addresses
    const [token0Address, token1Address] = await Promise.all([pairContract.token0(), pairContract.token1()]);

    // By convention, use token0 as base and token1 as quote
    return {
      baseTokenAddress: token0Address,
      quoteTokenAddress: token1Address,
      poolType: 'amm',
    };
  } catch (error) {
    logger.error(`Error getting V2 pool info: ${error.message}`);
    return null;
  }
}

/**
 * Get pool information for a Pancakeswap V3 (CLMM) pool
 * @param poolAddress The pool address
 * @param network The network name
 * @returns Pool information with base and quote token addresses
 */
export async function getV3PoolInfo(poolAddress: string, network: string): Promise<PancakeswapPoolInfo | null> {
  try {
    const ethereum = await Ethereum.getInstance(network);

    // V3 Pool contract ABI (minimal - just what we need)
    const v3PoolABI = [
      {
        inputs: [],
        name: 'token0',
        outputs: [{ internalType: 'address', name: '', type: 'address' }],
        stateMutability: 'view',
        type: 'function',
      },
      {
        inputs: [],
        name: 'token1',
        outputs: [{ internalType: 'address', name: '', type: 'address' }],
        stateMutability: 'view',
        type: 'function',
      },
      {
        inputs: [],
        name: 'fee',
        outputs: [{ internalType: 'uint24', name: '', type: 'uint24' }],
        stateMutability: 'view',
        type: 'function',
      },
    ];

    // Create pool contract
    const poolContract = new Contract(poolAddress, v3PoolABI, ethereum.provider);

    // Get token addresses
    const [token0Address, token1Address] = await Promise.all([poolContract.token0(), poolContract.token1()]);

    // By convention, use token0 as base and token1 as quote
    return {
      baseTokenAddress: token0Address,
      quoteTokenAddress: token1Address,
      poolType: 'clmm',
    };
  } catch (error) {
    logger.error(`Error getting V3 pool info: ${error.message}`);
    return null;
  }
}

/**
 * Get pool information for any Pancakeswap pool (V2 or V3)
 * @param poolAddress The pool address
 * @param network The network name
 * @param poolType Optional pool type hint
 * @returns Pool information with base and quote token addresses
 */
export async function getPancakeswapPoolInfo(
  poolAddress: string,
  network: string,
  poolType?: 'amm' | 'clmm',
): Promise<PancakeswapPoolInfo | null> {
  // If pool type is specified, use the appropriate method
  if (poolType === 'amm') {
    return getV2PoolInfo(poolAddress, network);
  } else if (poolType === 'clmm') {
    return getV3PoolInfo(poolAddress, network);
  }

  // Otherwise, try V2 first, then V3
  const v2Info = await getV2PoolInfo(poolAddress, network);
  if (v2Info) {
    return v2Info;
  }

  return getV3PoolInfo(poolAddress, network);
}

/**
 * The V3 position that the given raw token amounts fund, at the pool's current price.
 *
 * With one amount given, the other side is whatever that amount needs, the way quote-liquidity
 * works it out. `Position.fromAmounts` with a zero on one side gives an in-range position zero
 * liquidity, which the position manager refuses (ZERO_LIQUIDITY) (#757).
 */
export function v3PositionFromAmounts(
  pool: V3Pool,
  tickLower: number,
  tickUpper: number,
  amount0: bigint,
  amount1: bigint,
): Position {
  const has0 = amount0 > 0n;
  const has1 = amount1 > 0n;
  if (!has0 && !has1) {
    throw httpErrors.badRequest('Either base or quote token amount must be provided');
  }
  // A range above the current price takes only token0 and one below it only token1. Given only
  // the other token, the SDK sizes the position as if the missing side were unlimited.
  const noLiquidity = httpErrors.badRequest(
    `The amounts given add no liquidity in this range: a range above the current price takes only ` +
      `${pool.token0.symbol}, a range below it takes only ${pool.token1.symbol}.`,
  );
  if (!has0 && pool.tickCurrent < tickLower) throw noLiquidity;
  if (!has1 && pool.tickCurrent >= tickUpper) throw noLiquidity;

  const position =
    has0 && has1
      ? Position.fromAmounts({ pool, tickLower, tickUpper, amount0, amount1, useFullPrecision: true })
      : has0
        ? Position.fromAmount0({ pool, tickLower, tickUpper, amount0, useFullPrecision: true })
        : Position.fromAmount1({ pool, tickLower, tickUpper, amount1 });
  if (position.liquidity === 0n) throw noLiquidity;
  return position;
}
