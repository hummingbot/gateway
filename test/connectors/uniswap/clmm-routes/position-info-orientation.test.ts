import { Token } from '@uniswap/sdk-core';
import { Pool, TickMath } from '@uniswap/v3-sdk';
import { BigNumber } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { getPositionInfo } from '../../../../src/connectors/uniswap/clmm-routes/positionInfo';
import { Uniswap } from '../../../../src/connectors/uniswap/uniswap';
import { positionManagerProvider } from '../../../utils/v3PositionLogs';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/connectors/uniswap/uniswap');
jest.mock('@ethersproject/contracts', () => ({ Contract: jest.fn() }));

// #758: pool-info names a pool's token0 as base and prices it in token1. position-info named
// WETH as base whenever WETH was in the pair, while still giving token1-per-token0 prices, so on
// WBTC/WETH (WBTC is token0) it called WETH the base but priced it in WETH per WBTC. Anything
// valuing the position as base amount x price + quote was off by the square of the price.

const WBTC = new Token(1, '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 8, 'WBTC', 'Wrapped BTC');
const WETH = new Token(1, '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18, 'WETH', 'Wrapped Ether');
// ~35.5 WETH per WBTC: tick for price 35.5 * 10^(18-8)
const TICK_CURRENT = 276000;

const fastify = {
  httpErrors: { badRequest: (m: string) => new Error(m), notFound: (m: string) => new Error(m) },
} as any;

describe('uniswap clmm position-info orientation', () => {
  it('names base, quote, amounts and price the way pool-info does for a pool where WETH is token1', async () => {
    const pool = new Pool(
      WBTC,
      WETH,
      3000,
      TickMath.getSqrtRatioAtTick(TICK_CURRENT).toString(),
      '1000000000000',
      TICK_CURRENT,
    );
    // Fees earned so far come from a simulated collect, not the stale tokensOwed.
    const OWNER = '0xfC17747C89E93E2deeAdA88419e857a907A20313';
    const provider = positionManagerProvider('100', '2000000000000000', OWNER);
    (Ethereum.getInstance as jest.Mock).mockResolvedValue({ provider });
    (Uniswap.getInstance as jest.Mock).mockResolvedValue({
      getToken: jest.fn(async (address: string) => (address === WBTC.address ? WBTC : WETH)),
      getV3Pool: jest.fn(async () => pool),
    });
    const { Contract } = jest.requireMock('@ethersproject/contracts');
    Contract.mockImplementation(() => ({
      positions: async () => ({
        token0: WBTC.address,
        token1: WETH.address,
        fee: 3000,
        tickLower: TICK_CURRENT - 600,
        tickUpper: TICK_CURRENT + 600,
        liquidity: BigNumber.from('1000000000000'),
        tokensOwed0: BigNumber.from(0), // stale: the simulated collect pays 0.000001 WBTC
        tokensOwed1: BigNumber.from(0), // and 0.002 WETH
      }),
    }));

    const info = await getPositionInfo(fastify, 'mainnet', '1407889');

    expect(info.baseTokenAddress).toBe(WBTC.address);
    expect(info.quoteTokenAddress).toBe(WETH.address);
    // WETH per WBTC, the figure pool-info gives this pool
    expect(info.price).toBeCloseTo(Number(pool.token0Price.toSignificant(6)), 3);
    expect(info.lowerPrice).toBeLessThan(info.price);
    expect(info.upperPrice).toBeGreaterThan(info.price);
    expect(info.baseFeeAmount).toBeCloseTo(0.000001, 9);
    expect(info.quoteFeeAmount).toBeCloseTo(0.002, 9);
    // position-info is given no wallet: the owner is looked up, and the collect simulated as them.
    expect(provider.ownerOfRequests.map(String)).toEqual(['1407889']);
    expect(provider.collectRequests).toHaveLength(1);
    expect(provider.collectRequests[0]).toMatchObject({ from: OWNER, recipient: OWNER });
    expect(provider.collectRequests[0].tokenId.toString()).toBe('1407889');
  });
});
