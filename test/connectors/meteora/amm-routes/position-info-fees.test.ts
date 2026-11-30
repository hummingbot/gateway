import { Keypair } from '@solana/web3.js';
import BN from 'bn.js';

import { MeteoraDamm } from '../../../../src/connectors/meteora/meteora-damm';
import { fastifyWithTypeProvider } from '../../../utils/testUtils';
import { parseWire } from '../../../utils/wire';

jest.mock('../../../../src/connectors/meteora/meteora-damm');

// #767: a DAMM v2 position keeps its trading fees apart from its liquidity, so the withdraw
// quote behind baseTokenAmount/quoteTokenAmount leaves them out, and position-info carried no
// fee figure at all: a position that had earned 0.163 SOL and 14 USDC read as earning nothing.
// The fee math is the real SDK's (getUnClaimLpFee); only the chain reads are stubbed.

const POOL = 'FH6mP2MUobhDnLERp9z5yv5t2zMUA9WDNXPixpbvYKMv';
const WALLET = Keypair.generate().publicKey.toBase58();
const SOL = Keypair.generate().publicKey;
const USDC = Keypair.generate().publicKey;
const POSITION = Keypair.generate().publicKey;
const zero32 = () => Array(32).fill(0);

const buildApp = async () => {
  const server = fastifyWithTypeProvider();
  await server.register(require('@fastify/sensible'));
  const { positionInfoRoute } = await import('../../../../src/trading/trading-amm-routes/position-info');
  await server.register(positionInfoRoute);
  return server;
};

describe('GET /position-info (Meteora DAMM v2) unclaimed fees', () => {
  it('reports the position unclaimed fees, per position and in total', async () => {
    (MeteoraDamm.getInstance as jest.Mock).mockResolvedValue({
      getPoolState: jest.fn().mockResolvedValue({
        tokenAMint: SOL,
        tokenBMint: USDC,
        feeAPerLiquidity: zero32(),
        feeBPerLiquidity: zero32(),
      }),
      getTokenDecimals: jest.fn().mockResolvedValue({ tokenADecimal: 9, tokenBDecimal: 6 }),
      getPrice: jest.fn().mockReturnValue(70.8),
      getUserPositions: jest.fn().mockResolvedValue([
        {
          position: POSITION,
          positionState: {
            unlockedLiquidity: new BN(1).shln(64),
            vestedLiquidity: new BN(0),
            permanentLockedLiquidity: new BN(0),
            feeAPerTokenCheckpoint: zero32(),
            feeBPerTokenCheckpoint: zero32(),
            feeAPending: new BN(163395681), // 0.163395681 SOL
            feeBPending: new BN(13997700), // 13.9977 USDC
            rewardInfos: [],
          },
        },
      ]),
      cpAmm: {
        getWithdrawQuote: jest.fn().mockReturnValue({ outAmountA: new BN(5946269420), outAmountB: new BN(421207953) }),
      },
    });
    const server = await buildApp();

    const response = await server.inject({
      method: 'GET',
      url: '/position-info',
      query: { chainNetwork: 'solana-mainnet-beta', connector: 'meteora', poolAddress: POOL, walletAddress: WALLET },
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    const body = parseWire(response.body);
    expect(Number(body.baseFeeAmount)).toBe(0.163395681);
    expect(Number(body.quoteFeeAmount)).toBe(13.9977);
    expect(Number(body.positions[0].baseFeeAmount)).toBe(0.163395681);
    expect(Number(body.positions[0].quoteFeeAmount)).toBe(13.9977);
    // the fees are on top of, not inside, what the liquidity would withdraw
    expect(Number(body.baseTokenAmount)).toBe(5.94626942);
  });
});
