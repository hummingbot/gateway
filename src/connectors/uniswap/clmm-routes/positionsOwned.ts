import { Contract } from '@ethersproject/contracts';
import { Position, tickToPrice, computePoolAddress } from '@uniswap/v3-sdk';
import { FastifyInstance } from 'fastify';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { PositionInfo } from '../../../schemas/clmm-schema';
import { logger } from '../../../services/logger';
import { simulateV3CollectableFees } from '../../clmm-v3-utils';
import { Uniswap } from '../uniswap';
import { POSITION_MANAGER_ABI, getUniswapV3NftManagerAddress, getUniswapV3FactoryAddress } from '../uniswap.contracts';
import { formatTokenAmount } from '../uniswap.utils';

// Additional ABI methods needed for enumerating positions
const ENUMERABLE_ABI = [
  {
    inputs: [{ internalType: 'address', name: 'owner', type: 'address' }],
    name: 'balanceOf',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      { internalType: 'address', name: 'owner', type: 'address' },
      { internalType: 'uint256', name: 'index', type: 'uint256' },
    ],
    name: 'tokenOfOwnerByIndex',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
];

export async function getPositionsOwned(
  fastify: FastifyInstance,
  network: string,
  walletAddress?: string,
): Promise<PositionInfo[]> {
  const uniswap = await Uniswap.getInstance(network);
  const ethereum = await Ethereum.getInstance(network);

  // Get wallet address if not provided
  if (!walletAddress) {
    walletAddress = await uniswap.getFirstWalletAddress();
    if (!walletAddress) {
      throw fastify.httpErrors.badRequest('No wallet address provided and no default wallet found');
    }
    logger.info(`Using first available wallet address: ${walletAddress}`);
  }

  // Get position manager address
  const positionManagerAddress = getUniswapV3NftManagerAddress(network);

  // Create position manager contract with both enumerable and position ABIs
  const positionManager = new Contract(
    positionManagerAddress,
    [...ENUMERABLE_ABI, ...POSITION_MANAGER_ABI],
    ethereum.provider,
  );

  // Get number of positions owned by the wallet
  const balanceOf = await positionManager.balanceOf(walletAddress);
  const numPositions = balanceOf.toNumber();

  if (numPositions === 0) {
    return [];
  }

  // Get all position token IDs and convert to PositionInfo format
  const positions = [];
  for (let i = 0; i < numPositions; i++) {
    try {
      const tokenId = await positionManager.tokenOfOwnerByIndex(walletAddress, i);

      // Get position details
      const positionDetails = await positionManager.positions(tokenId);

      // Zero-liquidity positions are reported, not skipped. The NFT is still
      // owned and still counted by balanceOf, it can hold uncollected
      // tokensOwed after a decrease, and it can be increased again or burned.
      // Callers that want only active liquidity filter on it themselves.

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

      // Fees earned so far — tokensOwed is stale until the position is touched; see position-info.
      const owed = await simulateV3CollectableFees(ethereum.provider, positionManagerAddress, tokenId, walletAddress);
      const feeAmount0 = formatTokenAmount(owed.fees0.toString(), token0.decimals);
      const feeAmount1 = formatTokenAmount(owed.fees1.toString(), token1.decimals);

      // Get the pool associated with the position
      const pool = await uniswap.getV3Pool(token0, token1, fee);
      if (!pool) {
        throw new Error(`pool not found for ${token0.symbol}-${token1.symbol} at fee tier ${fee}`);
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

      positions.push({
        address: tokenId.toString(),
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
      });
    } catch (err) {
      // A wallet that loses a position mid-scan renumbers underneath this loop: the
      // enumerable bookkeeping swap-and-pops on removal, so an index that was inside the
      // set when balanceOf was read can fall off the end, and a tokenId read a moment ago
      // can stop existing before positions() is asked about it. Verified against the
      // mainnet position manager: the first reverts with "EnumerableSet: index out of
      // bounds", the second with "Invalid token ID".
      //
      // That is the caller's own concurrent close, not a Gateway fault. Reporting the raw
      // revert as a 500 reads like a bug in here and tells them nothing; a conflict says
      // what happened and that the request is worth repeating.
      const revert = err.message ?? '';
      if (revert.includes('index out of bounds') || revert.includes('Invalid token ID')) {
        throw fastify.httpErrors.conflict(
          `Wallet ${walletAddress} lost a position while its ${numPositions} positions were being listed. Retry.`,
        );
      }

      // Do not swallow anything else. A failure here is indistinguishable from the
      // position not existing, so returning the rest would hand the caller a
      // silently short list — and callers size new exposure against it.
      throw fastify.httpErrors.internalServerError(
        `Failed to read position ${i + 1} of ${numPositions} for wallet ${walletAddress}: ${err.message}`,
      );
    }
  }

  // No final balanceOf comparison. A count check cannot say what it appears to say, and
  // the version that was here rejected correct answers to do it.
  //
  // Enumeration is EnumerableSet-backed, which appends on add and swap-and-pops on remove.
  // So a position ADDED mid-scan cannot disturb indices 0..N-1 — the loop reads exactly the
  // set that existed when the request arrived, and the list it returns is a correct
  // snapshot. A count check sees N+1 against N and throws that correct snapshot away, which
  // for a wallet that opens positions while polling this route is the common case, not the
  // edge. A position REMOVED mid-scan is caught by the loop itself, above: the index walks
  // off the end, or the tokenId stops existing, and either way the pass throws.
  //
  // What neither catches is a change that lands after the loop's last read. That window is
  // narrow and closing it needs atomicity, not arithmetic — pinning every read to one
  // blockTag, at which point nothing here has to be inferred. Deliberately not done: a
  // pinned read against the load-balanced public RPCs Gateway defaults to can land on a
  // node that has not yet seen that block, trading a rare stale list for a routine failed
  // request. Known and accepted.

  return positions;
}
