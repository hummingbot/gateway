import { Solana } from '../../../../src/chains/solana/solana';
import { Bloxroute } from '../../../../src/connectors/bloxroute/bloxroute';
import { httpErrors } from '../../../../src/services/error-handler';
import { quoteCache } from '../../../../src/services/quote-cache';
import { fastifyWithTypeProvider } from '../../../utils/testUtils';
import { parseWire } from '../../../utils/wire';

jest.mock('../../../../src/chains/solana/solana');
jest.mock('../../../../src/connectors/bloxroute/bloxroute');

const SOL = { symbol: 'SOL', address: 'So11111111111111111111111111111111111111112', decimals: 9 };
const USDC = { symbol: 'USDC', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 };
const WALLET = 'AabEVCB1sWgCPxbn6hFYM4Ukj7UubpBRbbYqRnqRXnZD';

const sellQuote = {
  inputMint: SOL.address,
  inputAmount: 100_000_000,
  outputMint: USDC.address,
  outputAmount: 15_000_000,
  outputAmountMin: 14_925_000,
  priceImpact: -0.12,
  routeSteps: [],
  transaction: 'unused',
};
const buyQuote = {
  ...sellQuote,
  inputMint: USDC.address,
  inputAmount: 15_000_000,
  outputMint: SOL.address,
  outputAmount: 99_900_000,
  outputAmountMin: 99_400_500,
};

describe('/trading/router with bloxroute', () => {
  let server: any;
  const bloxroute = { getQuote: jest.fn(), buildSwapTransaction: jest.fn(), config: { priorityFeeLamports: 0 } };
  const solana = {
    getToken: jest.fn(async (symbol: string) => ({ SOL, USDC })[symbol] ?? null),
    sendAndConfirmV1TransactionForWallet: jest.fn(),
    getConfirmedTransactionData: jest.fn(),
    handleConfirmation: jest.fn(),
  };

  beforeAll(async () => {
    server = fastifyWithTypeProvider();
    await server.register(require('@fastify/sensible'));
    for (const [file, route] of [
      ['quoteSwap', 'quoteSwapRoute'],
      ['executeQuote', 'executeQuoteRoute'],
      ['executeSwap', 'executeSwapRoute'],
    ]) {
      await server.register((await import(`../../../../src/trading/trading-router-routes/${file}`))[route]);
    }
  });
  afterAll(() => server.close());

  beforeEach(() => {
    jest.clearAllMocks();
    bloxroute.getQuote.mockReset().mockResolvedValue(sellQuote);
    bloxroute.buildSwapTransaction.mockReset().mockResolvedValue('unsigned-tx');
    bloxroute.config.priorityFeeLamports = 0;
    (Bloxroute.getInstance as jest.Mock).mockReturnValue(bloxroute);
    (Solana.getInstance as jest.Mock).mockResolvedValue(solana);
    solana.sendAndConfirmV1TransactionForWallet.mockResolvedValue({ signature: 'sig', fee: 0.000085 });
    solana.getConfirmedTransactionData.mockResolvedValue({ meta: {} });
    solana.handleConfirmation.mockResolvedValue({
      signature: 'sig',
      status: 1,
      data: {
        tokenIn: SOL.address,
        tokenOut: USDC.address,
        amountIn: 0.1,
        amountOut: 15,
        fee: 0.000085,
        baseTokenBalanceChange: -0.1,
        quoteTokenBalanceChange: 15,
      },
    });
  });

  const pair = { chainNetwork: 'solana-mainnet-beta', connector: 'bloxroute', baseToken: 'SOL', quoteToken: 'USDC' };
  const quote = async (query: Record<string, string>) => {
    const res = await server.inject({
      method: 'GET',
      url: '/quote-swap',
      query: { ...pair, amount: '0.1', side: 'SELL', slippagePct: '0.5', ...query },
    });
    return { status: res.statusCode, body: parseWire(res.body) };
  };
  const execute = async (quoteId: string) => {
    const res = await server.inject({
      method: 'POST',
      url: '/execute-quote',
      body: { chainNetwork: 'solana-mainnet-beta', connector: 'bloxroute', walletAddress: WALLET, quoteId },
    });
    return { status: res.statusCode, body: parseWire(res.body) };
  };

  it('quotes a SELL', async () => {
    const { status, body } = await quote({});
    expect(status).toBe(200);
    expect(Number(body.amountIn)).toBe(0.1);
    expect(Number(body.amountOut)).toBe(15);
    expect(Number(body.price)).toBe(150);
    expect(Number(body.minAmountOut)).toBe(14.925);
    // The API's -0.12 is a 0.12% loss.
    expect(Number(body.priceImpactPct)).toBe(0.12);
    expect(body.approximation).toBeUndefined();
    expect(bloxroute.getQuote).toHaveBeenCalledWith(
      { inputMint: SOL.address, outputMint: USDC.address, amountRaw: '100000000', slippageBps: 50 },
      undefined,
    );
  });

  it.each([
    ['a price better than the reference', 0.3],
    ['an unknown impact', null],
  ])('reports no adverse impact for %s', async (_name, priceImpact) => {
    bloxroute.getQuote.mockResolvedValue({ ...sellQuote, priceImpact });
    expect(Number((await quote({})).body.priceImpactPct)).toBe(0);
  });

  it('approximates a BUY via the sell leg', async () => {
    bloxroute.getQuote.mockResolvedValueOnce(sellQuote).mockResolvedValueOnce(buyQuote);
    const { status, body } = await quote({ side: 'BUY' });
    expect(status).toBe(200);
    expect(body.approximation).toBe(true);
    expect(body.tokenIn).toBe(USDC.address);
    expect(Number(body.amountIn)).toBe(15);
    expect(Number(body.amountOut)).toBeCloseTo(0.0999, 9);
    expect(Number(body.price)).toBeCloseTo(15 / 0.0999, 6);
    expect(bloxroute.getQuote.mock.calls[1][0]).toMatchObject({ inputMint: USDC.address, amountRaw: '15000000' });
  });

  it('refuses a BUY when approximation is declined', async () => {
    const { status, body } = await quote({ side: 'BUY', approximateIfNoExactOut: 'false' });
    expect(status).toBe(400);
    expect(body.message).toContain('ExactIn only');
    expect(bloxroute.getQuote).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown token', async () => {
    const { status, body } = await quote({ baseToken: 'NOPE' });
    expect(status).toBe(400);
    expect(body.message).toContain('Token not found: NOPE');
  });

  it('passes a rate limit through as a rate limit', async () => {
    bloxroute.getQuote.mockRejectedValue(httpErrors.rateLimited('slow down'));
    expect((await quote({})).status).toBe(429);
  });

  it('executes a quote with the quoted terms, once', async () => {
    const { quoteId } = (await quote({})).body;
    const { status, body } = await execute(quoteId);
    expect(status).toBe(200);
    expect(body).toMatchObject({ signature: 'sig', status: 1 });
    expect(bloxroute.buildSwapTransaction).toHaveBeenCalledWith(
      { inputMint: SOL.address, outputMint: USDC.address, amountRaw: '100000000', slippageBps: 50 },
      WALLET,
      14_925_000,
    );
    expect(solana.sendAndConfirmV1TransactionForWallet).toHaveBeenCalledWith('unsigned-tx', WALLET, undefined);
    expect((await execute(quoteId)).status).toBe(400);
  });

  it('passes a configured priority fee', async () => {
    bloxroute.config.priorityFeeLamports = 50_000;
    await execute((await quote({})).body.quoteId);
    expect(solana.sendAndConfirmV1TransactionForWallet).toHaveBeenCalledWith('unsigned-tx', WALLET, 50_000);
  });

  it('keeps the quote when the swap is not confirmed', async () => {
    solana.handleConfirmation.mockResolvedValue({ signature: 'sig', status: 0 });
    const { quoteId } = (await quote({})).body;
    expect((await execute(quoteId)).body.status).toBe(0);
    expect(quoteCache.get(quoteId, 'bloxroute')).not.toBeNull();
  });

  it('quotes for the wallet and executes in one call', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/execute-swap',
      body: { ...pair, walletAddress: WALLET, amount: 0.1, side: 'SELL', slippagePct: 0.5 },
    });
    expect(res.statusCode).toBe(200);
    expect(bloxroute.getQuote).toHaveBeenCalledWith(expect.anything(), WALLET);
    expect(solana.sendAndConfirmV1TransactionForWallet).toHaveBeenCalledTimes(1);
  });
});
