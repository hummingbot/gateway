import { Contract } from '@ethersproject/contracts';
import { BigNumber, BigNumberish, providers, utils } from 'ethers';

import type { EvmCall } from '../chains/ethereum/ethereum';
import { BinLiquidity } from '../schemas/clmm-schema';

/**
 * Per-bin liquidity distribution around the current tick for a Uniswap-V3-style
 * pool. Shared by the Uniswap and PancakeSwap connectors — PancakeSwap V3 is a
 * Uniswap V3 fork with identical tick semantics, so the walk is the same; each
 * connector passes its own SDK's math implementations rather than depending on
 * the other's.
 *
 * V3 has no equivalent of Orca's "fetch all positions for pool" RPC — positions
 * are NFTs on the position manager. Instead we walk the pool's per-tick
 * liquidity profile directly:
 *
 *   1. Read `liquidityNet` at every bin boundary in the window via parallel
 *      `pool.ticks(tick)` reads (one eth_call each, fired with Promise.all).
 *      Ticks that have never been initialized return zeros — that's harmless.
 *   2. Start with the pool's active L = pool.liquidity() in the bin that
 *      contains the current tick. Propagate L outward by adding/subtracting
 *      `liquidityNet` at each boundary crossed (per the V3 spec).
 *   3. For each bin, convert L → (amount0, amount1) via
 *      getAmount{0,1}Delta(sqrtA, sqrtB, L, false), splitting at the pool's
 *      current sqrtPriceX96 when the bin straddles the active tick.
 *   4. Map to base/quote using `isBaseToken0`, scale by decimals.
 *
 * Output shape mirrors Meteora's `pool-info.bins[]`.
 */

// Structural types for the V3 SDK math, in native bigint. The SDKs disagree on
// their numeric type — @uniswap/v3-sdk is JSBI-based, @pancakeswap/v3-sdk uses
// native bigint — so each connector adapts its own SDK to this interface rather
// than one connector importing the other's math.
export interface V3TickMath {
  getSqrtRatioAtTick(tick: number): bigint;
}

export interface V3SqrtPriceMath {
  getAmount0Delta(sqrtRatioAX96: bigint, sqrtRatioBX96: bigint, liquidity: bigint, roundUp: boolean): bigint;
  getAmount1Delta(sqrtRatioAX96: bigint, sqrtRatioBX96: bigint, liquidity: bigint, roundUp: boolean): bigint;
}

/** Initialized-tick reads per round trip, to stay clear of node rate limits. */
const TICK_READ_BATCH = 25;
const TICK_READ_RETRIES = 4;

/**
 * Read a batch of ticks, retrying transport failures.
 *
 * These are idempotent reads of a public mapping, so a retry is safe. Nothing is
 * substituted for a read that never succeeds: after the last attempt the error
 * propagates, because a missing liquidityNet quietly treated as zero is exactly what
 * produced a confidently wrong liquidity profile before.
 */
async function readTicksWithRetry(poolContract: Contract, ticks: number[]): Promise<{ liquidityNet: BigNumberish }[]> {
  let delayMs = 250;
  for (let attempt = 0; ; attempt++) {
    try {
      return await Promise.all(ticks.map((tick) => poolContract.ticks(tick)));
    } catch (error) {
      if (attempt >= TICK_READ_RETRIES) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs *= 2;
    }
  }
}

export async function computeV3BinDistribution(args: {
  poolContract: Contract;
  tickSpacing: number;
  currentTick: number;
  currentSqrtPriceX96: bigint;
  activeLiquidity: bigint;
  decimals0: number;
  decimals1: number;
  isBaseToken0: boolean;
  binCount: number;
  tickMath: V3TickMath;
  sqrtPriceMath: V3SqrtPriceMath;
}): Promise<BinLiquidity[]> {
  const {
    poolContract,
    tickSpacing,
    currentTick,
    currentSqrtPriceX96,
    activeLiquidity,
    decimals0,
    decimals1,
    isBaseToken0,
    binCount,
    tickMath,
    sqrtPriceMath,
  } = args;
  if (binCount <= 0) return [];

  const halfBins = Math.floor(binCount / 2);
  const snapped = Math.floor(currentTick / tickSpacing) * tickSpacing;
  const firstBinStart = snapped - halfBins * tickSpacing;
  const boundaries: number[] = [];
  for (let i = 0; i <= binCount; i++) {
    boundaries.push(firstBinStart + i * tickSpacing);
  }

  // liquidityNet at each boundary, asking the tick bitmap which boundaries have one.
  //
  // The bitmap reports which boundaries are initialized, one bit per tickSpacing, so the
  // window costs a couple of word reads plus one call per tick that actually carries
  // liquidity. A boundary the bitmap reports as uninitialized has liquidityNet zero by
  // definition, so not reading it loses nothing.
  //
  // How much this saves depends entirely on the pool, and on the busiest pools it saves
  // nothing. Measured over a 401-bin window on mainnet: WETH/USDC 0.3% had 400 of 402
  // boundaries initialized (0% fewer calls), WETH/USDC 0.05% 396 of 402 (1%), WBTC/WETH
  // 0.3% 311 of 402 (22%), USDC/USDT 0.01% 100 of 402 (75%). So this is a real win on
  // sparse pools and a no-op on dense ones — it is not what keeps a wide binCount under a
  // node's rate limit. That is the batching and backoff below, and on a limit as tight as
  // a public endpoint's a large binCount can still legitimately fail with a 429.
  //
  // This previously read all of them at once and caught each rejection as
  // `liquidityNet: 0`. Both getters cannot revert for in-range inputs, so every rejection
  // it caught was a transport failure, and recording one as "no liquidity change here"
  // silently flattens the profile into a plausible wrong answer rather than an error.
  // Measured against a node rate-limiting the 401 concurrent calls, a pool whose liquidity
  // truly falls to 7% of its value at spot by +10% reported 94% — a flat curve where the
  // real one drops twelvefold, with nothing in the response to indicate it. Rejections now
  // propagate instead, so a rate-limited read fails loudly rather than flattening the curve.
  const wordOf = (tick: number) => Math.floor(Math.floor(tick / tickSpacing) / 256);
  const words: number[] = [];
  for (let word = wordOf(boundaries[0]); word <= wordOf(boundaries[boundaries.length - 1]); word++) {
    words.push(word);
  }
  const bitmaps = await Promise.all(words.map((word) => poolContract.tickBitmap(word)));
  const initialized = new Set<number>();
  bitmaps.forEach((bitmap, index) => {
    const bits = BigInt(bitmap.toString());
    for (let bit = 0; bit < 256; bit++) {
      if ((bits >> BigInt(bit)) & 1n) {
        initialized.add((words[index] * 256 + bit) * tickSpacing);
      }
    }
  });

  const live = boundaries.filter((tick) => initialized.has(tick));
  const liquidityNets = new Map<number, BigNumberish>();
  for (let i = 0; i < live.length; i += TICK_READ_BATCH) {
    const batch = live.slice(i, i + TICK_READ_BATCH);
    const read = await readTicksWithRetry(poolContract, batch);
    batch.forEach((tick, j) => liquidityNets.set(tick, read[j].liquidityNet));
  }
  const tickData = boundaries.map((tick) => ({ liquidityNet: liquidityNets.get(tick) ?? 0 }));

  const curIdx = Math.floor((currentTick - firstBinStart) / tickSpacing);

  // Propagate L outward from the current bin (V3 spec: crossing a tick going
  // UP adds liquidityNet, going DOWN subtracts it).
  const binLs: bigint[] = new Array(binCount);
  binLs[curIdx] = activeLiquidity;
  for (let i = curIdx + 1; i < binCount; i++) {
    const net = BigInt(tickData[i].liquidityNet.toString());
    binLs[i] = binLs[i - 1] + net;
  }
  for (let i = curIdx - 1; i >= 0; i--) {
    const net = BigInt(tickData[i + 1].liquidityNet.toString());
    binLs[i] = binLs[i + 1] - net;
  }

  const scale0 = Math.pow(10, decimals0);
  const scale1 = Math.pow(10, decimals1);
  const zero = 0n;
  const bins: BinLiquidity[] = [];
  for (let i = 0; i < binCount; i++) {
    const tickStart = boundaries[i];
    const tickEnd = boundaries[i + 1];
    const L = binLs[i];
    let amount0: bigint = zero;
    let amount1: bigint = zero;
    if (L > zero) {
      const sqrtA = tickMath.getSqrtRatioAtTick(tickStart);
      const sqrtB = tickMath.getSqrtRatioAtTick(tickEnd);
      if (currentTick >= tickEnd) {
        amount1 = sqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, L, false);
      } else if (currentTick < tickStart) {
        amount0 = sqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, L, false);
      } else {
        amount0 = sqrtPriceMath.getAmount0Delta(currentSqrtPriceX96, sqrtB, L, false);
        amount1 = sqrtPriceMath.getAmount1Delta(sqrtA, currentSqrtPriceX96, L, false);
      }
    }
    const amt0 = parseFloat(amount0.toString()) / scale0;
    const amt1 = parseFloat(amount1.toString()) / scale1;
    const baseTokenAmount = isBaseToken0 ? amt0 : amt1;
    const quoteTokenAmount = isBaseToken0 ? amt1 : amt0;

    // Price at tickStart in human units (quote/base regardless of token order).
    const rawT1PerT0 = Math.pow(1.0001, tickStart) * Math.pow(10, decimals0 - decimals1);
    const price = isBaseToken0 ? rawT1PerT0 : 1 / rawT1PerT0;
    bins.push({
      binId: tickStart,
      price,
      baseTokenAmount,
      quoteTokenAmount,
    });
  }
  return bins;
}

/**
 * Read what a V3 single-pool swap actually moved, from the pool's `Swap` event in the receipt.
 *
 * The quote is an estimate taken before the transaction lands, and the fill can differ from
 * it: the pool moves under the trade, or the trade is sandwiched. Those are exactly the cases
 * a caller needs to see. Uniswap and PancakeSwap V3 pools both open the event's data with the
 * signed `amount0` and `amount1` (positive is what the pool took in, negative what it paid
 * out); PancakeSwap appends two protocol-fee fields and so has its own topic. Returns null if
 * the event is absent.
 */
export function readV3SwapAmounts(
  receipt: providers.TransactionReceipt,
  poolAddress: string,
  swapEventTopic: string,
  inputDecimals: number,
  outputDecimals: number,
): { amountIn: number; amountOut: number } | null {
  const swapLog = receipt.logs.find(
    (log) => log.address.toLowerCase() === poolAddress.toLowerCase() && log.topics[0] === swapEventTopic,
  );
  if (!swapLog) {
    return null;
  }

  const [amount0, amount1] = utils.defaultAbiCoder.decode(['int256', 'int256'], swapLog.data) as BigNumber[];
  const rawIn = amount0.isNegative() ? amount1 : amount0;
  const rawOut = amount0.isNegative() ? amount0 : amount1;

  return {
    amountIn: Number(utils.formatUnits(rawIn, inputDecimals)),
    amountOut: Number(utils.formatUnits(rawOut.mul(-1), outputDecimals)),
  };
}

const POSITION_MANAGER_MULTICALL = new utils.Interface([
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

/**
 * The position-manager call for SDK-built calldata (`NonfungiblePositionManager.*CallParameters`),
 * wrapped in `multicall` as the Uniswap and PancakeSwap V3 position managers take it.
 */
export const positionManagerCall = (
  positionManagerAddress: string,
  calldata: string,
  value: string | number | { toString(): string },
  gasLimit: number,
  description: string,
): EvmCall => ({
  to: positionManagerAddress,
  data: POSITION_MANAGER_MULTICALL.encodeFunctionData('multicall', [[calldata]]),
  value: value.toString(),
  gasLimit,
  description,
});

const POSITION_MANAGER_EVENTS = new utils.Interface([
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
  'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);

const MAX_UINT128 = BigNumber.from(2).pow(128).sub(1);

/** What a close, remove or collect moved for one position, in raw token units. */
export interface V3PositionSettlement {
  /** Principal taken out of the position's liquidity (zero for a fee-only collect). */
  removed0: BigNumber;
  removed1: BigNumber;
  /** Fees paid out: everything collected beyond the principal. */
  fees0: BigNumber;
  fees1: BigNumber;
}

/**
 * Read what a confirmed position-manager transaction actually moved for `tokenId`.
 *
 * `positions(tokenId).tokensOwed0/1` cannot answer this: a V3 position's fees are only written
 * into `tokensOwed` when the position is touched, so an untouched position reads zero fees no
 * matter how much it earned. The receipt is exact. `DecreaseLiquidity` carries the principal
 * the position gave up, `Collect` everything paid out to the recipient, and the fees are the
 * difference. Uniswap and PancakeSwap V3 position managers emit the same two events.
 *
 * Throws when the receipt has no `Collect` for the position: every close, remove and collect
 * built here ends in one, so its absence means the amounts cannot be known, and reporting zero
 * would read as a measured zero.
 */
export function readV3PositionSettlement(
  receipt: providers.TransactionReceipt,
  positionManagerAddress: string,
  tokenId: BigNumberish,
): V3PositionSettlement {
  const tokenTopic = utils.hexZeroPad(BigNumber.from(tokenId).toHexString(), 32);
  const logs = receipt.logs.filter(
    (log) => log.address.toLowerCase() === positionManagerAddress.toLowerCase() && log.topics[1] === tokenTopic,
  );
  const decreaseTopic = POSITION_MANAGER_EVENTS.getEventTopic('DecreaseLiquidity');
  const collectTopic = POSITION_MANAGER_EVENTS.getEventTopic('Collect');

  const collectLog = logs.find((log) => log.topics[0] === collectTopic);
  if (!collectLog) {
    throw new Error(
      `Transaction ${receipt.transactionHash} has no Collect event for position ${tokenId}: ` +
        'the amounts it moved cannot be read',
    );
  }
  const collected = POSITION_MANAGER_EVENTS.parseLog(collectLog).args;

  let removed0 = BigNumber.from(0);
  let removed1 = BigNumber.from(0);
  for (const log of logs.filter((l) => l.topics[0] === decreaseTopic)) {
    const decreased = POSITION_MANAGER_EVENTS.parseLog(log).args;
    removed0 = removed0.add(decreased.amount0);
    removed1 = removed1.add(decreased.amount1);
  }

  return {
    removed0,
    removed1,
    fees0: BigNumber.from(collected.amount0).sub(removed0),
    fees1: BigNumber.from(collected.amount1).sub(removed1),
  };
}

/**
 * The fees a position could collect right now, by simulating `collect` as its owner.
 *
 * The position manager's `collect` first pokes the pool (a zero-liquidity burn), which writes
 * the fees earned since the position was last touched into `tokensOwed`, so the simulation
 * returns what a collect would really pay — unlike reading `tokensOwed`, which is stale.
 * `owner` defaults to the position's current owner, which a collect must be sent from.
 */
export async function simulateV3CollectableFees(
  provider: providers.Provider,
  positionManagerAddress: string,
  tokenId: BigNumberish,
  owner?: string,
): Promise<{ fees0: BigNumber; fees1: BigNumber }> {
  if (!owner) {
    const ownerResult = await provider.call({
      to: positionManagerAddress,
      data: POSITION_MANAGER_EVENTS.encodeFunctionData('ownerOf', [tokenId]),
    });
    [owner] = POSITION_MANAGER_EVENTS.decodeFunctionResult('ownerOf', ownerResult) as unknown as string[];
  }
  const data = POSITION_MANAGER_EVENTS.encodeFunctionData('collect', [
    { tokenId, recipient: owner, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 },
  ]);
  const result = await provider.call({ to: positionManagerAddress, from: owner, data });
  const [fees0, fees1] = POSITION_MANAGER_EVENTS.decodeFunctionResult('collect', result) as unknown as BigNumber[];
  return { fees0, fees1 };
}
