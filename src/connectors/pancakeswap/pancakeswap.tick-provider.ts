/**
 * Tick data provider for PancakeSwap V3 pools, backed by the pool contract.
 *
 * The CLMM quote path needs initialized-tick data to price a trade that crosses a
 * tick boundary. Every PancakeSwap V3 pool used to be handed a fabricated provider
 * (liquidityNet 0 at every tick, nextInitializedTickWithinOneWord one spacing away),
 * which made a swap price as if the current tick's liquidity extended forever. On a
 * pair with no V2 fallback that also made the smart router reject the pool outright.
 *
 * This reads the same on-chain state the pool contract reads: the tick bitmap says
 * which compressed ticks are initialized, and `ticks(tick)` returns their
 * liquidityNet. Transport failures propagate; a missing read is never turned into a
 * zero, because a plausible flat liquidity curve is worse than a failed quote.
 */

const UINT256_MASK = (1n << 256n) - 1n;
const ZERO = 0n;

/** The two pool-contract reads the V3 tick walk needs. */
export interface PancakeswapV3PoolContract {
  tickBitmap(wordPosition: number): Promise<unknown>;
  ticks(tick: number): Promise<{ liquidityNet: unknown; liquidityGross?: unknown }>;
}

function toUint256(value: unknown, what: string): bigint {
  if (value === undefined || value === null) {
    throw new Error(`PancakeSwap pool returned no ${what}`);
  }
  const parsed = BigInt(String(value));
  if (parsed < ZERO || parsed > UINT256_MASK) {
    throw new Error(`PancakeSwap pool returned out-of-range ${what}: ${String(value)}`);
  }
  return parsed;
}

function toSignedBigInt(value: unknown, what: string): bigint {
  if (value === undefined || value === null) {
    throw new Error(`PancakeSwap pool returned no ${what}`);
  }
  return BigInt(String(value));
}

function mostSignificantBit(value: bigint): number {
  let bit = -1;
  let remaining = value;
  while (remaining > ZERO) {
    remaining >>= 1n;
    bit += 1;
  }
  return bit;
}

function leastSignificantBit(value: bigint): number {
  let bit = 0;
  let remaining = value;
  while ((remaining & 1n) === ZERO) {
    remaining >>= 1n;
    bit += 1;
  }
  return bit;
}

/**
 * Implements @pancakeswap/v3-sdk's TickDataProvider against the pool contract.
 *
 * `nextInitializedTickWithinOneWord` mirrors PancakeV3Pool's
 * TickBitmap.nextInitializedTickWithinOneWord, including negative ticks: compressed
 * ticks round toward negative infinity and each word covers 256 compressed ticks.
 */
export class PancakeswapV3TickDataProvider {
  constructor(private readonly poolContract: PancakeswapV3PoolContract) {}

  async getTick(tick: number): Promise<{ index: number; liquidityNet: bigint; liquidityGross: bigint }> {
    const data = await this.poolContract.ticks(tick);
    return {
      index: tick,
      liquidityNet: toSignedBigInt(data.liquidityNet, `liquidityNet at tick ${tick}`),
      liquidityGross:
        data.liquidityGross === undefined ? ZERO : toUint256(data.liquidityGross, `liquidityGross at tick ${tick}`),
    };
  }

  async nextInitializedTickWithinOneWord(tick: number, lte: boolean, tickSpacing: number): Promise<[number, boolean]> {
    if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) {
      throw new Error(`Invalid tick spacing: ${tickSpacing}`);
    }

    const compressed = Math.floor(tick / tickSpacing);

    if (lte) {
      const wordPos = Math.floor(compressed / 256);
      const bitPos = compressed - wordPos * 256;
      const bitmap = toUint256(await this.poolContract.tickBitmap(wordPos), `tickBitmap at word ${wordPos}`);
      // Bits up to and including bitPos, i.e. compressed ticks <= the current one.
      const masked = bitmap & ((1n << BigInt(bitPos + 1)) - 1n);
      const initialized = masked !== ZERO;
      const next = initialized
        ? (compressed - (bitPos - mostSignificantBit(masked))) * tickSpacing
        : (compressed - bitPos) * tickSpacing;
      return [next, initialized];
    }

    const compressedNext = compressed + 1;
    const wordPos = Math.floor(compressedNext / 256);
    const bitPos = compressedNext - wordPos * 256;
    const bitmap = toUint256(await this.poolContract.tickBitmap(wordPos), `tickBitmap at word ${wordPos}`);
    // Bits from bitPos upward, i.e. compressed ticks >= the next one in this direction.
    const masked = bitmap & (UINT256_MASK ^ ((1n << BigInt(bitPos)) - 1n));
    const initialized = masked !== ZERO;
    const next = initialized
      ? (compressed + 1 + (leastSignificantBit(masked) - bitPos)) * tickSpacing
      : (compressed + 1 + (255 - bitPos)) * tickSpacing;
    return [next, initialized];
  }
}
