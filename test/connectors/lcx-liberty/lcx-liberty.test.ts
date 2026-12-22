import { LcxLiberty, libertyError } from '../../../src/connectors/lcx-liberty/lcx-liberty';

jest.mock('../../../src/chains/ethereum/ethereum', () => ({
  Ethereum: {
    getInstance: jest.fn(async (network: string) => ({ chainId: network === 'mainnet' ? 1 : 8453 })),
  },
}));

jest.mock('../../../src/connectors/lcx-liberty/lcx-liberty.config', () => ({
  LcxLibertyConfig: {
    chain: 'ethereum',
    chainIds: { mainnet: 1, base: 8453, arbitrum: 42161 },
    networks: ['mainnet', 'base', 'arbitrum'],
    tradingTypes: ['router'],
    config: { apiKey: 'lbk_test', slippagePct: 0.5, deadlineSecs: 300 },
  },
}));

const QUOTE = {
  quoteId: 'q_1_2_3',
  chainId: 1,
  input: { token: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', amount: '1000000000000000000', decimals: 18 },
  output: {
    token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    amount: '3000000000',
    minimumAmount: '2985000000',
    decimals: 6,
  },
  priceImpactPct: 0.05,
  expiresAt: 2000000000,
  spender: '0x0000000000b1ae06c96aB73FF4360d7AeAaB56F0',
  nativeIn: false,
  nativeOut: false,
};

const jsonResponse = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

describe('LcxLiberty API client', () => {
  const fetchMock = jest.fn();

  beforeAll(() => {
    (global as any).fetch = fetchMock;
  });

  beforeEach(() => fetchMock.mockReset());

  it('POSTs /v1/quote with the bearer key, chain ID, base units and bps, and unwraps the envelope', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: { quote: QUOTE } }));
    const liberty = await LcxLiberty.getInstance('mainnet');

    const quote = await liberty.getQuote({
      tokenIn: QUOTE.input.token,
      tokenOut: QUOTE.output.token,
      amountIn: '1000000000000000000',
      slippageBps: 50,
    });

    expect(quote).toEqual(QUOTE);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://swap-api.lcx.com/v1/quote');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer lbk_test');
    expect(JSON.parse(init.body)).toEqual({
      chainId: 1,
      tokenIn: QUOTE.input.token,
      tokenOut: QUOTE.output.token,
      amountIn: '1000000000000000000',
      slippageBps: 50,
    });
  });

  it('builds calldata for a quoteId, paid to the recipient', async () => {
    const build = {
      routerDeployed: true,
      swap: { to: QUOTE.spender, data: '0xabcdef', value: '0', chainId: 1, gas: '210000' },
      minAmountOut: '2985000000',
      amountOut: '3000000000',
      deadline: '2000000300',
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, data: build }));
    const liberty = await LcxLiberty.getInstance('mainnet');

    await expect(liberty.buildSwap('q_1_2_3', '0x1234567890123456789012345678901234567890', 300)).resolves.toEqual(
      build,
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://swap-api.lcx.com/v1/build');
    expect(JSON.parse(init.body)).toEqual({
      quoteId: 'q_1_2_3',
      recipient: '0x1234567890123456789012345678901234567890',
      deadlineSecs: 300,
    });
  });

  it('refuses a build on a chain without a router', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { success: true, data: { routerDeployed: false, swap: { to: '', data: '' } } }),
    );
    const liberty = await LcxLiberty.getInstance('mainnet');

    await expect(liberty.buildSwap('q', '0x1234567890123456789012345678901234567890', 300)).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it('maps a no_route error to NO_ROUTE_FOUND', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { success: false, code: 'no_route', error: 'no_route', message: 'No route at this size' }),
    );
    const liberty = await LcxLiberty.getInstance('mainnet');

    await expect(
      liberty.getQuote({ tokenIn: QUOTE.input.token, tokenOut: QUOTE.output.token, amountIn: '1', slippageBps: 50 }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'NO_ROUTE_FOUND', message: expect.stringContaining('no_route') });
  });

  it('rejects a network Liberty does not route on', async () => {
    await expect(LcxLiberty.getInstance('celo')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects a network whose configured chain ID differs from Liberty’s', async () => {
    // The Ethereum mock answers 8453 for every network but mainnet.
    await expect(LcxLiberty.getInstance('arbitrum')).rejects.toThrow(/chain ID 8453/);
  });
});

describe('libertyError', () => {
  it.each([
    [401, 'INVALID_API_KEY', 400, undefined],
    [429, 'RATE_LIMITED', 429, 'RATE_LIMITED'],
    [429, 'QUOTA_EXCEEDED', 429, 'RATE_LIMITED'],
    [422, 'insufficient_liquidity', 400, 'NO_ROUTE_FOUND'],
    [400, 'price_moved', 400, 'SLIPPAGE_EXCEEDED'],
    [503, 'store_unavailable', 503, undefined],
    [410, 'QUOTE_EXPIRED', 400, undefined],
  ])('maps HTTP %i %s to %i', (status, code, statusCode, gatewayCode) => {
    const error = libertyError(status, { success: false, code, message: 'm' });
    expect(error.statusCode).toBe(statusCode);
    expect(error.code).toBe(gatewayCode);
    expect(error.message).toContain(code);
  });
});

describe('LcxLiberty.slippageBps', () => {
  it('converts percent to basis points', () => {
    expect(LcxLiberty.slippageBps(0.5)).toBe(50);
    expect(LcxLiberty.slippageBps(1)).toBe(100);
  });

  it('refuses slippage above Liberty’s 20% cap', () => {
    expect(() => LcxLiberty.slippageBps(25)).toThrow(/between 0 and 20/);
  });
});

describe('LcxLiberty API key', () => {
  it('fails with a 400 naming the config key when the key is missing', async () => {
    jest.resetModules();
    jest.doMock('../../../src/chains/ethereum/ethereum', () => ({
      Ethereum: { getInstance: jest.fn().mockResolvedValue({ chainId: 1 }) },
    }));
    jest.doMock('../../../src/connectors/lcx-liberty/lcx-liberty.config', () => ({
      LcxLibertyConfig: {
        chainIds: { mainnet: 1 },
        config: { apiKey: '', slippagePct: 0.5, deadlineSecs: 300 },
      },
    }));
    const { LcxLiberty: Fresh } = await import('../../../src/connectors/lcx-liberty/lcx-liberty');

    await expect(Fresh.getInstance('mainnet')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('lcx-liberty.apiKey'),
    });
  });
});
