import { Contract } from '@ethersproject/contracts';
import { SqrtPriceMath, TickMath } from '@uniswap/v3-sdk';
import { BigNumber } from 'ethers';
import JSBI from 'jsbi';

import {
  computeV3BinDistribution,
  simulateV3CollectableFees,
  V3SqrtPriceMath,
  V3TickMath,
} from '../../src/connectors/clmm-v3-utils';
import { positionManagerProvider } from '../utils/v3PositionLogs';

const tickMath: V3TickMath = {
  getSqrtRatioAtTick: (tick) => BigInt(TickMath.getSqrtRatioAtTick(tick).toString()),
};
const sqrtPriceMath: V3SqrtPriceMath = {
  getAmount0Delta: (a, b, l, r) =>
    BigInt(
      SqrtPriceMath.getAmount0Delta(
        JSBI.BigInt(a.toString()),
        JSBI.BigInt(b.toString()),
        JSBI.BigInt(l.toString()),
        r,
      ).toString(),
    ),
  getAmount1Delta: (a, b, l, r) =>
    BigInt(
      SqrtPriceMath.getAmount1Delta(
        JSBI.BigInt(a.toString()),
        JSBI.BigInt(b.toString()),
        JSBI.BigInt(l.toString()),
        r,
      ).toString(),
    ),
};

const TICK_SPACING = 10;
const CURRENT_TICK = 0;

/**
 * A pool whose only liquidity change inside the window is at tick 20: everything below it
 * carries the active liquidity, everything at or above it carries half. A profile that
 * misses that tick reads perfectly flat, which is the shape the old error handling
 * produced from failed reads.
 */
const STEP_TICK = 20;
const ACTIVE_L = 1_000_000n;
const DROP = -500_000n;

function makePool(opts: { failTicks?: Set<number>; failTimes?: number } = {}) {
  const failTimes = opts.failTimes ?? Infinity;
  const seen = { ticks: [] as number[], bitmapWords: [] as number[] };
  let failures = 0;

  const contract = {
    tickBitmap: jest.fn(async (word: number) => {
      seen.bitmapWords.push(word);
      let bits = 0n;
      // Only STEP_TICK is initialized.
      const compressed = STEP_TICK / TICK_SPACING;
      if (Math.floor(compressed / 256) === word) bits |= 1n << BigInt(compressed % 256);
      return bits;
    }),
    ticks: jest.fn(async (tick: number) => {
      if (opts.failTicks?.has(tick) && failures < failTimes) {
        failures += 1;
        // What ethers hands back for a rate-limited eth_call: no status, no body.
        throw Object.assign(new Error('missing revert data in call exception'), {
          code: 'CALL_EXCEPTION',
          error: { reason: 'failed response', code: 'SERVER_ERROR' },
        });
      }
      seen.ticks.push(tick);
      return { liquidityNet: tick === STEP_TICK ? DROP.toString() : '0' };
    }),
  };
  return { contract: contract as unknown as Contract, seen, calls: contract };
}

const run = (poolContract: Contract, binCount = 8) =>
  computeV3BinDistribution({
    poolContract,
    tickSpacing: TICK_SPACING,
    currentTick: CURRENT_TICK,
    currentSqrtPriceX96: tickMath.getSqrtRatioAtTick(CURRENT_TICK),
    activeLiquidity: ACTIVE_L,
    decimals0: 18,
    decimals1: 18,
    isBaseToken0: true,
    binCount,
    tickMath,
    sqrtPriceMath,
  });

describe('computeV3BinDistribution', () => {
  it('reads ticks() only where the bitmap reports liquidity', async () => {
    const { contract, seen, calls } = makePool();
    await run(contract, 8);
    // Nine boundaries in the window, one of them initialized.
    expect(seen.ticks).toEqual([STEP_TICK]);
    expect(calls.ticks).toHaveBeenCalledTimes(1);
    expect(calls.tickBitmap).toHaveBeenCalled();
  });

  it('reproduces the liquidity step rather than a flat profile', async () => {
    const { contract } = makePool();
    const bins = await run(contract, 8);
    const below = bins.filter((b) => b.binId < STEP_TICK && b.binId >= CURRENT_TICK);
    const above = bins.filter((b) => b.binId >= STEP_TICK);
    // Above the step the pool holds half the liquidity, so an equal-width bin there holds
    // materially less token0 than one just below it.
    const lastBelow = below[below.length - 1];
    const firstAbove = above[0];
    expect(lastBelow.baseTokenAmount).toBeGreaterThan(0);
    expect(firstAbove.baseTokenAmount).toBeGreaterThan(0);
    expect(firstAbove.baseTokenAmount / lastBelow.baseTokenAmount).toBeLessThan(0.6);
  });

  it('propagates a read failure instead of reporting it as zero liquidity', async () => {
    // The regression: treating this rejection as liquidityNet 0 erases the step and
    // returns a flat, plausible, wrong profile.
    const { contract } = makePool({ failTicks: new Set([STEP_TICK]) });
    await expect(run(contract, 8)).rejects.toThrow('missing revert data in call exception');
  });

  it('retries a transient read failure and still sees the step', async () => {
    const { contract } = makePool({ failTicks: new Set([STEP_TICK]), failTimes: 1 });
    const bins = await run(contract, 8);
    const lastBelow = bins.filter((b) => b.binId < STEP_TICK && b.binId >= CURRENT_TICK).pop()!;
    const firstAbove = bins.find((b) => b.binId >= STEP_TICK)!;
    expect(firstAbove.baseTokenAmount / lastBelow.baseTokenAmount).toBeLessThan(0.6);
  });

  it('returns no bins when none are requested', async () => {
    const { contract, calls } = makePool();
    await expect(run(contract, 0)).resolves.toEqual([]);
    expect(calls.tickBitmap).not.toHaveBeenCalled();
  });
});

// The fees a position has earned are read by simulating `collect` as its owner. The request is
// the whole point: sent from anyone else the position manager reverts, and with zero limits it
// pays nothing, so these pin the envelope and calldata rather than only the decoded return.
describe('simulateV3CollectableFees', () => {
  const POSITION_MANAGER_ADDRESS = '0xC36442b4a4522E871399CD717aBDD847Ab11FE88';
  const OWNER = '0xfC17747C89E93E2deeAdA88419e857a907A20313';
  const TOKEN_ID = '1407889';
  const MAX_UINT128 = BigNumber.from(2).pow(128).sub(1);
  const FEES0 = BigNumber.from('1000000000000000');
  const FEES1 = BigNumber.from('2000000');

  const expectCollectAsOwner = (provider: ReturnType<typeof positionManagerProvider>) => {
    expect(provider.collectRequests).toHaveLength(1);
    const [request] = provider.collectRequests;
    expect(request.to).toBe(POSITION_MANAGER_ADDRESS);
    expect(request.from).toBe(OWNER);
    expect(request.recipient).toBe(OWNER);
    expect(request.tokenId.toString()).toBe(TOKEN_ID);
    expect(request.amount0Max.eq(MAX_UINT128)).toBe(true);
    expect(request.amount1Max.eq(MAX_UINT128)).toBe(true);
  };

  it('simulates the collect as the supplied owner, for everything owed, without looking the owner up', async () => {
    const provider = positionManagerProvider(FEES0, FEES1, OWNER);

    const fees = await simulateV3CollectableFees(provider as any, POSITION_MANAGER_ADDRESS, TOKEN_ID, OWNER);

    expect(fees.fees0.eq(FEES0)).toBe(true);
    expect(fees.fees1.eq(FEES1)).toBe(true);
    expect(provider.ownerOfRequests).toHaveLength(0);
    expect(provider.call).toHaveBeenCalledTimes(1);
    expectCollectAsOwner(provider);
  });

  it('looks the owner up with ownerOf when none is supplied, then simulates the collect as that owner', async () => {
    const provider = positionManagerProvider(FEES0, FEES1, OWNER);

    const fees = await simulateV3CollectableFees(provider as any, POSITION_MANAGER_ADDRESS, TOKEN_ID);

    expect(fees.fees0.eq(FEES0)).toBe(true);
    expect(fees.fees1.eq(FEES1)).toBe(true);
    expect(provider.ownerOfRequests.map(String)).toEqual([TOKEN_ID]);
    expect(provider.call).toHaveBeenNthCalledWith(1, expect.objectContaining({ to: POSITION_MANAGER_ADDRESS }));
    expect(provider.call).toHaveBeenCalledTimes(2);
    expectCollectAsOwner(provider);
  });

  it('surfaces the revert when the supplied owner does not hold the position', async () => {
    const provider = positionManagerProvider(FEES0, FEES1, OWNER);

    await expect(
      simulateV3CollectableFees(
        provider as any,
        POSITION_MANAGER_ADDRESS,
        TOKEN_ID,
        '0x0000000000000000000000000000000000000002',
      ),
    ).rejects.toThrow(/Not approved/);
  });
});
