import { Token } from '@pancakeswap/sdk';
import { FeeAmount, Pool } from '@pancakeswap/v3-sdk';

import {
  PancakeswapV3PoolContract,
  PancakeswapV3TickDataProvider,
} from '../../../src/connectors/pancakeswap/pancakeswap.tick-provider';
import { getPancakeswapV3PoolWithTickProvider } from '../../../src/connectors/pancakeswap/pancakeswap.utils';

// PancakeSwap V3 pools used to be constructed with a fabricated tick provider: every
// tick reported liquidityNet 0 and every bitmap read claimed no initialized tick one
// spacing away. A quote therefore priced the trade as if the active liquidity never
// ended, and the smart router could reject a V3-only pair outright. This provider reads
// the state the pool contract itself reads: the tick bitmap for initialized ticks and
// `ticks(tick)` for their liquidityNet.

const BASE = new Token(56, '0x00000000000000000000000000000000000000b1', 18, 'EWJB');
const QUOTE = new Token(56, '0x00000000000000000000000000000000000000a1', 18, 'USDT');
const SPACING = 10;

const contract = (over: Partial<PancakeswapV3PoolContract> = {}): PancakeswapV3PoolContract => ({
  tickBitmap: jest.fn().mockResolvedValue(0n),
  ticks: jest.fn().mockResolvedValue({ liquidityNet: 0n, liquidityGross: 0n }),
  ...over,
});

describe('PancakeswapV3TickDataProvider', () => {
  it('reads liquidityNet for a tick from the pool contract', async () => {
    const pool = contract({
      ticks: jest
        .fn()
        .mockResolvedValue({ liquidityNet: '-1234567890123456789', liquidityGross: '9999999999999999999' }),
    });
    const provider = new PancakeswapV3TickDataProvider(pool);

    const tick = await provider.getTick(-120);

    expect(pool.ticks).toHaveBeenCalledWith(-120);
    expect(tick.index).toBe(-120);
    expect(tick.liquidityNet).toBe(-1234567890123456789n);
    expect(tick.liquidityGross).toBe(9999999999999999999n);
  });

  it('propagates a failed ticks() read instead of pricing with zero liquidity', async () => {
    const pool = contract({
      ticks: jest.fn().mockRejectedValue(new Error('call revert exception')),
    });

    await expect(new PancakeswapV3TickDataProvider(pool).getTick(120)).rejects.toThrow('call revert exception');
  });

  it('propagates a failed tickBitmap() read', async () => {
    const pool = contract({ tickBitmap: jest.fn().mockRejectedValue(new Error('network down')) });

    await expect(
      new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(120, true, SPACING),
    ).rejects.toThrow('network down');
  });

  it('rejects an out-of-range bitmap word rather than masking it down', async () => {
    const pool = contract({ tickBitmap: jest.fn().mockResolvedValue(-1n) });

    await expect(
      new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(120, true, SPACING),
    ).rejects.toThrow(/out-of-range tickBitmap at word 0/);
  });

  it('rejects a non-positive tick spacing', async () => {
    const provider = new PancakeswapV3TickDataProvider(contract());

    await expect(provider.nextInitializedTickWithinOneWord(120, true, 0)).rejects.toThrow('Invalid tick spacing: 0');
  });

  describe('nextInitializedTickWithinOneWord', () => {
    // Compressed tick 12 (tick 120 / spacing 10) sits in word 0 at bit 12.
    it('finds the greatest initialized compressed tick at or below the current one', async () => {
      // Bits 0 and 10 set; the current compressed tick is 12, so 10 is the answer.
      const pool = contract({ tickBitmap: jest.fn().mockResolvedValue((1n << 0n) | (1n << 10n)) });

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        120,
        true,
        SPACING,
      );

      expect(pool.tickBitmap).toHaveBeenCalledWith(0);
      expect(initialized).toBe(true);
      expect(next).toBe(100);
    });

    it('falls back to the start of the word when nothing is initialized below', async () => {
      const pool = contract({ tickBitmap: jest.fn().mockResolvedValue(1n << 13n) });

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        120,
        true,
        SPACING,
      );

      expect(initialized).toBe(false);
      expect(next).toBe(0);
    });

    it('finds the least initialized compressed tick above the current one', async () => {
      // Bits 13 and 20 set; the walk starts at compressed tick 13 (exclusive of 12).
      const pool = contract({ tickBitmap: jest.fn().mockResolvedValue((1n << 13n) | (1n << 20n)) });

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        120,
        false,
        SPACING,
      );

      expect(initialized).toBe(true);
      expect(next).toBe(130);
    });

    it('falls back to the end of the word when nothing is initialized above', async () => {
      const pool = contract({ tickBitmap: jest.fn().mockResolvedValue(1n << 12n) });

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        120,
        false,
        SPACING,
      );

      expect(initialized).toBe(false);
      // Last compressed tick in word 0 is 255; the walk starts at 13.
      expect(next).toBe(2550);
    });

    it('compresses negative ticks toward negative infinity', async () => {
      // Tick -1 with spacing 10 is compressed tick -1: word -1, bit 255. Reading word 0
      // here would be the classic off-by-a-word bug on the negative side of the pool.
      const pool = contract({ tickBitmap: jest.fn().mockResolvedValue(1n << 200n) });

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        -1,
        true,
        SPACING,
      );

      expect(pool.tickBitmap).toHaveBeenCalledWith(-1);
      expect(initialized).toBe(true);
      // Bit 200 in word -1 is compressed tick -56.
      expect(next).toBe(-560);
    });

    it('walks down to the start of a negative word when nothing is initialized there', async () => {
      const pool = contract({ tickBitmap: jest.fn().mockResolvedValue(0n) });

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        -1,
        true,
        SPACING,
      );

      expect(initialized).toBe(false);
      // Word -1 starts at compressed tick -256.
      expect(next).toBe(-2560);
    });

    it('reads the next word for the upward walk when the current one is exhausted', async () => {
      const pool = contract();

      const [next, initialized] = await new PancakeswapV3TickDataProvider(pool).nextInitializedTickWithinOneWord(
        2550,
        false,
        SPACING,
      );

      expect(pool.tickBitmap).toHaveBeenCalledWith(1);
      expect(initialized).toBe(false);
      expect(next).toBe(5110);
    });
  });
});

describe('getPancakeswapV3PoolWithTickProvider', () => {
  it('refuses to build a pool without a real tick data provider', () => {
    expect(() =>
      getPancakeswapV3PoolWithTickProvider(BASE, QUOTE, FeeAmount.LOW, '1', '1', 0, undefined as any),
    ).toThrow(/requires an on-chain tick data provider/);
  });

  it('builds the pool around the supplied provider', async () => {
    const provider = new PancakeswapV3TickDataProvider(contract());

    const pool = getPancakeswapV3PoolWithTickProvider(
      BASE,
      QUOTE,
      FeeAmount.LOW,
      '79228162514264337593543950336',
      '1000000000000000000',
      0,
      provider,
    );

    expect(pool).toBeInstanceOf(Pool);
    expect(pool.tickDataProvider).toBe(provider);
  });
});
