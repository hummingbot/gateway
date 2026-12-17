// DFlow answers 401/403 to a rejected API key and 429 once the rate limit is hit, which
// on the keyless dev endpoint happens quickly. The quote path used to fold both into
// "No route found", which pointed users at liquidity when the fix was the API key.

jest.mock('../../../src/services/config-manager-v2');
jest.mock('../../../src/chains/solana/solana');
jest.mock('../../../src/chains/solana/solana.utils', () => ({
  getAvailableSolanaNetworks: () => ['mainnet-beta'],
}));
jest.mock('../../../src/chains/solana/solana.config', () => ({
  networks: ['mainnet-beta'],
  getSolanaChainConfig: () => ({ defaultNetwork: 'mainnet-beta', defaultWallet: 'wallet', rpcProvider: 'url' }),
  getSolanaNetworkConfig: () => ({ confirmRetryCount: 3, confirmRetryInterval: 1 }),
}));
jest.mock('../../../src/services/http-client', () => ({
  createHttpClient: jest.fn(),
  HttpClientError: class HttpClientError extends Error {
    status?: number;
    constructor(message: string, options?: { status?: number }) {
      super(message);
      this.status = options?.status;
    }
    get isRateLimit(): boolean {
      return this.status === 429;
    }
  },
}));
jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// The API key is read when the dflow module loads, so each case loads it afresh; the
// mocks are then taken from the same fresh registry the module imports from.
const loadDFlow = async (apiKey: string | undefined, status: number) => {
  jest.resetModules();
  const { ConfigManagerV2 } = await import('../../../src/services/config-manager-v2');
  const { createHttpClient, HttpClientError } = await import('../../../src/services/http-client');
  const { Solana } = await import('../../../src/chains/solana/solana');

  const values: Record<string, any> = {
    'dflow.slippagePct': 1,
    'dflow.computeUnitPriceMicroLamports': 0,
    'dflow.dynamicComputeUnitLimit': true,
    'dflow.apiKey': apiKey,
  };
  (ConfigManagerV2.getInstance as jest.Mock).mockReturnValue({ get: (path: string) => values[path] });

  const refused = () => new (HttpClientError as any)(`Request failed with status ${status}`, { status });
  const get = jest.fn().mockRejectedValue(refused());
  const post = jest.fn().mockRejectedValue(refused());
  (createHttpClient as jest.Mock).mockReturnValue({ get, post });
  (Solana.getInstance as jest.Mock).mockResolvedValue({
    network: 'mainnet-beta',
    // No mint is found, so the quote asks for no platform fee.
    connection: { getMultipleAccountsInfo: jest.fn(async (keys: unknown[]) => keys.map(() => null)) },
  });

  const { DFlow } = await import('../../../src/connectors/dflow/dflow');
  return { dflow: await DFlow.getInstance('mainnet-beta'), createHttpClient: createHttpClient as jest.Mock, post };
};

const quote: any = { inAmount: '100000000', outAmount: '15000000' };

describe('DFlow API key', () => {
  it('sends the configured key to the production endpoint', async () => {
    const { createHttpClient } = await loadDFlow('a-key', 401);

    expect(createHttpClient).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://quote-api.dflow.net',
        headers: expect.objectContaining({ 'x-api-key': 'a-key' }),
      }),
    );
  });

  it('uses the keyless dev endpoint when no key is configured', async () => {
    const { createHttpClient } = await loadDFlow(undefined, 401);

    const options = createHttpClient.mock.calls[0][0];
    expect(options.baseURL).toBe('https://dev-quote-api.dflow.net');
    expect(options.headers).not.toHaveProperty('x-api-key');
  });
});

describe('DFlow quote when the API refuses the request', () => {
  it('names the rejected API key, with the 401, when one is configured', async () => {
    const { dflow } = await loadDFlow('not-a-real-key', 401);

    await expect(dflow.getQuote(SOL, USDC, '100000000', 100)).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringContaining('rejected the configured API key'),
    });
  });

  it('names the missing API key, with the 403, when none is configured', async () => {
    const { dflow } = await loadDFlow(undefined, 403);

    await expect(dflow.getQuote(SOL, USDC, '100000000', 100)).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('no API key is configured'),
    });
  });

  it('reports a 429 as a rate limit that names the keyless endpoint', async () => {
    const { dflow } = await loadDFlow(undefined, 429);

    await expect(dflow.getQuote(SOL, USDC, '100000000', 100)).rejects.toMatchObject({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: expect.stringContaining('set dflow.apiKey'),
    });
  });
});

describe('DFlow swap builder when the API refuses the request', () => {
  it('names the API key, with the 401, and does not spend the retries on it', async () => {
    const { dflow, post } = await loadDFlow('not-a-real-key', 401);

    await expect(dflow.buildSwapTransactionUnsigned('wallet', quote)).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringContaining('rejected the configured API key'),
    });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

export {};
