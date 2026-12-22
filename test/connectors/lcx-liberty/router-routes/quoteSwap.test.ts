import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { LcxLiberty } from '../../../../src/connectors/lcx-liberty/lcx-liberty';
import { quoteCache } from '../../../../src/services/quote-cache';
import { fastifyWithTypeProvider } from '../../../utils/testUtils';
import { parseWire } from '../../../utils/wire';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/connectors/lcx-liberty/lcx-liberty');

const RealLcxLiberty = jest.requireActual('../../../../src/connectors/lcx-liberty/lcx-liberty').LcxLiberty;

const buildApp = async () => {
  const server = fastifyWithTypeProvider();
  await server.register(require('@fastify/sensible'));
  const { quoteSwapRoute } = await import('../../../../src/trading/trading-router-routes/quoteSwap');
  await server.register(quoteSwapRoute);
  return server;
};

const ROUTER = '0x0000000000b1ae06c96aB73FF4360d7AeAaB56F0';
const mockWETH = { symbol: 'WETH', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 };
const mockUSDC = { symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 };

const libertyQuote = (tokenIn: string, amountIn: string, tokenOut: string, amountOut: string, minOut: string) => ({
  quoteId: `q_${tokenIn.slice(2, 6)}_${amountIn}`,
  chainId: 1,
  input: { token: tokenIn, amount: amountIn },
  output: { token: tokenOut, amount: amountOut, minimumAmount: minOut },
  priceImpactPct: 0.12,
  gasEstimateWei: '1500000000000000',
  expiresAt: Math.floor(Date.now() / 1000) + 120,
  slippageBps: 50,
  venues: ['uniswap-v3'],
  spender: ROUTER,
  stale: false,
  nativeIn: false,
  nativeOut: false,
});

// Only Liberty's HTTP calls are faked; slippage conversion runs for real.
const mockLiberty = (getQuote: jest.Mock) => {
  (LcxLiberty.getInstance as jest.Mock).mockResolvedValue({ router: ROUTER, getQuote });
  (LcxLiberty.slippageBps as jest.Mock).mockImplementation(RealLcxLiberty.slippageBps);
};

const quote = (server: any, query: Record<string, string>) =>
  server.inject({
    method: 'GET',
    url: '/quote-swap',
    query: {
      chainNetwork: 'ethereum-mainnet',
      connector: 'lcx-liberty',
      baseToken: 'WETH',
      quoteToken: 'USDC',
      amount: '1',
      slippagePct: '0.5',
      ...query,
    },
  });

describe('GET /quote-swap (lcx-liberty)', () => {
  let server: any;

  beforeAll(async () => {
    server = await buildApp();
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    const tokens: Record<string, any> = { WETH: mockWETH, USDC: mockUSDC };
    (Ethereum.getInstance as jest.Mock).mockResolvedValue({ getToken: jest.fn(async (s: string) => tokens[s]) });
  });

  it('SELL quotes the base amount as exact input in base units, with slippage in bps', async () => {
    const getQuote = jest
      .fn()
      .mockResolvedValue(
        libertyQuote(mockWETH.address, '1000000000000000000', mockUSDC.address, '3000000000', '2985000000'),
      );
    mockLiberty(getQuote);

    const response = await quote(server, { side: 'SELL' });

    expect(response.statusCode).toBe(200);
    expect(getQuote).toHaveBeenCalledWith({
      tokenIn: mockWETH.address,
      tokenOut: mockUSDC.address,
      amountIn: '1000000000000000000',
      slippageBps: 50,
    });
    const body = parseWire(response.body);
    expect(body).toMatchObject({
      tokenIn: mockWETH.address,
      tokenOut: mockUSDC.address,
      amountIn: 1,
      amountOut: 3000,
      price: 3000,
      priceImpactPct: 0.12,
      minAmountOut: 2985,
      maxAmountIn: 1,
      // The shared router response must carry these, or the approval flow has no address.
      allowanceTarget: ROUTER,
      expirationTime: expect.any(Number),
    });
    expect(body).not.toHaveProperty('approximation');

    const cached = quoteCache.get(body.quoteId, 'lcx-liberty');
    expect(cached.libertyQuote.quoteId).toBe('q_c02a_1000000000000000000');
    expect(cached.side).toBe('SELL');
  });

  it('BUY is approximated: sells the base amount to price it, then quotes that quote amount forward', async () => {
    const getQuote = jest
      .fn()
      // sell leg: 1 WETH -> 3000 USDC
      .mockResolvedValueOnce(
        libertyQuote(mockWETH.address, '1000000000000000000', mockUSDC.address, '3000000000', '2985000000'),
      )
      // forward leg: 3000 USDC -> 0.998 WETH
      .mockResolvedValueOnce(
        libertyQuote(mockUSDC.address, '3000000000', mockWETH.address, '998000000000000000', '993010000000000000'),
      );
    mockLiberty(getQuote);

    const response = await quote(server, { side: 'BUY' });

    expect(response.statusCode).toBe(200);
    expect(getQuote).toHaveBeenNthCalledWith(2, {
      tokenIn: mockUSDC.address,
      tokenOut: mockWETH.address,
      amountIn: '3000000000',
      slippageBps: 50,
    });
    const body = parseWire(response.body);
    expect(body).toMatchObject({
      tokenIn: mockUSDC.address,
      tokenOut: mockWETH.address,
      amountIn: 3000,
      amountOut: 0.998,
      maxAmountIn: 3000,
      minAmountOut: 0.99301,
      approximation: true,
    });
    expect(body.price).toBeCloseTo(3000 / 0.998, 8);
    expect(quoteCache.get(body.quoteId, 'lcx-liberty').libertyQuote.input.token).toBe(mockUSDC.address);
  });

  it('evicts an unexecuted quote from the cache once it expires', async () => {
    const getQuote = jest
      .fn()
      .mockResolvedValue(
        libertyQuote(mockWETH.address, '1000000000000000000', mockUSDC.address, '3000000000', '2985000000'),
      );
    mockLiberty(getQuote);
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const realSetTimeout = global.setTimeout;
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => {
      const handle = realSetTimeout(() => undefined, 0);
      timers.push({ fn, ms });
      return handle;
    }) as any);

    let quoteId: string;
    try {
      const response = await quote(server, { side: 'SELL' });
      quoteId = parseWire(response.body).quoteId;
    } finally {
      spy.mockRestore();
    }

    const eviction = timers.find((t) => t.ms > 100_000 && t.ms <= 125_000 + 1000);
    expect(eviction).toBeDefined();
    expect(quoteCache.get(quoteId, 'lcx-liberty')).not.toBeNull();
    eviction!.fn();
    expect(quoteCache.get(quoteId, 'lcx-liberty')).toBeNull();
  });

  it('BUY fails with NO_ROUTE_FOUND when approximation is declined', async () => {
    const getQuote = jest.fn();
    mockLiberty(getQuote);

    const response = await quote(server, { side: 'BUY', approximateIfNoExactOut: 'false' });

    expect(response.statusCode).toBe(400);
    expect(parseWire(response.body).message).toContain('exact input only');
    expect(getQuote).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown token', async () => {
    mockLiberty(jest.fn());

    const response = await quote(server, { baseToken: 'INVALID' });

    expect(response.statusCode).toBe(400);
    expect(parseWire(response.body).message).toContain('Token not found');
  });

  it('refuses slippage over Liberty’s 20% cap before calling the API', async () => {
    const getQuote = jest.fn();
    mockLiberty(getQuote);

    const response = await quote(server, { slippagePct: '25' });

    expect(response.statusCode).toBe(400);
    expect(getQuote).not.toHaveBeenCalled();
  });
});
