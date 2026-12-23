jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  redactUrl: jest.fn((url: string) => url),
}));

import { Bloxroute } from '../../../src/connectors/bloxroute/bloxroute';

import apiResponse from './swap-response.json';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WALLET = 'AabEVCB1sWgCPxbn6hFYM4Ukj7UubpBRbbYqRnqRXnZD';
const params = { inputMint: SOL, outputMint: USDC, amountRaw: '100000000', slippageBps: 100 };

const reply = (status: number, body: any, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

describe('Bloxroute API client', () => {
  let fetchMock: jest.SpyInstance;
  const bloxroute = Bloxroute.getInstance('mainnet-beta');
  const requestUrl = (call: number) => new URL(fetchMock.mock.calls[call][0]);

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('supports mainnet only', () => {
    expect(() => Bloxroute.getInstance('devnet')).toThrow("does not support network 'devnet'");
  });

  it('quotes on the free endpoint without credentials or a wallet', async () => {
    fetchMock.mockResolvedValue(reply(200, apiResponse));
    const quote = await bloxroute.getQuote(params);

    expect(quote.outputAmount).toBe(apiResponse.outputAmount);
    const url = requestUrl(0);
    expect(url.origin + url.pathname).toBe('https://api-dev.blox.ag/v1/swap');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      inputMint: SOL,
      outputMint: USDC,
      amount: '100000000',
      slippageBps: '100',
      payer: '1nc1nerator11111111111111111111111111111111',
      priorityFee: '1',
    });
    expect(fetchMock.mock.calls[0][1].headers).toEqual({});
  });

  it('waits out the rate limit', async () => {
    fetchMock
      .mockResolvedValueOnce(
        reply(429, { code: 'RATE_LIMITED', message: 'Rate limit exceeded' }, { 'retry-after': '0' }),
      )
      .mockResolvedValueOnce(reply(200, apiResponse));
    await expect(bloxroute.getQuote(params)).resolves.toMatchObject({ outputAmount: apiResponse.outputAmount });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up on a persistent rate limit without calling it a missing route', async () => {
    fetchMock.mockImplementation(async () =>
      reply(429, { code: 'RATE_LIMITED', message: 'Rate limit exceeded' }, { 'retry-after': '0' }),
    );
    await expect(bloxroute.getQuote(params)).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    [422, 'NO_ROUTE_FOUND', 'NO_ROUTE_FOUND', 400],
    [422, 'TOKEN_NOT_TRADABLE', 'NO_ROUTE_FOUND', 400],
    [422, 'ROUTE_EXCEEDS_LIMITS', 'NO_ROUTE_FOUND', 400],
    [400, 'INVALID_PARAMETER', undefined, 400],
    [503, 'SERVICE_UNAVAILABLE', undefined, 503],
    [500, 'INTERNAL_ERROR', undefined, 503],
  ])('maps %i %s', async (status, code, expectedCode, statusCode) => {
    fetchMock.mockResolvedValue(reply(status, { code, message: 'why' }));
    const error: any = await bloxroute.getQuote(params).catch((e) => e);
    expect(error.statusCode).toBe(statusCode);
    expect(error.message).toContain('why');
    if (expectedCode) expect(error.code).toBe(expectedCode);
    else expect(error.code).not.toBe('NO_ROUTE_FOUND');
  });

  describe('buildSwapTransaction', () => {
    const priced = (outputAmount: number, outputAmountMin: number) =>
      reply(200, { ...apiResponse, outputAmount, outputAmountMin });

    it('builds for the executing wallet when the new minimum covers the quoted one', async () => {
      fetchMock.mockResolvedValue(priced(1_010_000, 999_900));
      const tx = await bloxroute.buildSwapTransaction(params, WALLET, 990_000);
      expect(Buffer.from(tx).toString('base64')).toBe(apiResponse.transaction);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(requestUrl(0).searchParams.get('payer')).toBe(WALLET);
    });

    it('tightens slippage so a lower price cannot lower the quoted minimum', async () => {
      fetchMock.mockResolvedValueOnce(priced(995_000, 985_050)).mockResolvedValueOnce(priced(995_000, 990_025));
      await bloxroute.buildSwapTransaction(params, WALLET, 990_000);
      // 990,000 / 995,000 leaves 50.25 bps
      expect(requestUrl(1).searchParams.get('slippageBps')).toBe('50');
    });

    it('refuses once the price is below the quoted minimum', async () => {
      fetchMock.mockResolvedValue(priced(980_000, 970_200));
      await expect(bloxroute.buildSwapTransaction(params, WALLET, 990_000)).rejects.toMatchObject({
        code: 'SLIPPAGE_EXCEEDED',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('stops after three attempts while the price keeps falling', async () => {
      fetchMock.mockImplementation(async () => priced(995_000, 985_050));
      await expect(bloxroute.buildSwapTransaction(params, WALLET, 990_000)).rejects.toThrow('Request a new quote');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });
});
