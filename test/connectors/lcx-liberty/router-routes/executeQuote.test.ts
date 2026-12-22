import { BigNumber } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { LcxLiberty } from '../../../../src/connectors/lcx-liberty/lcx-liberty';
import { quoteCache } from '../../../../src/services/quote-cache';
import { fastifyWithTypeProvider } from '../../../utils/testUtils';
import { parseWire } from '../../../utils/wire';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/connectors/lcx-liberty/lcx-liberty');
jest.mock('../../../../src/connectors/lcx-liberty/lcx-liberty.config', () => ({
  LcxLibertyConfig: {
    chain: 'ethereum',
    chainIds: { mainnet: 1 },
    routers: { mainnet: '0x0000000000b1ae06c96aB73FF4360d7AeAaB56F0' },
    networks: ['mainnet'],
    tradingTypes: ['router'],
    config: { apiKey: 'lbk_test', slippagePct: 0.5, deadlineSecs: 300 },
  },
}));

const buildApp = async () => {
  const server = fastifyWithTypeProvider();
  await server.register(require('@fastify/sensible'));
  const { executeQuoteRoute } = await import('../../../../src/trading/trading-router-routes/executeQuote');
  await server.register(executeQuoteRoute);
  return server;
};

const WALLET = '0x1234567890123456789012345678901234567890';
const QUOTE_ID = 'lcx-test-quote';
const ROUTER = '0x0000000000b1ae06c96aB73FF4360d7AeAaB56F0';
const mockWETH = { symbol: 'WETH', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 };
const mockUSDC = { symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 };

const cacheQuote = (overrides: Record<string, any> = {}) =>
  quoteCache.set(QUOTE_ID, 'lcx-liberty', {
    network: 'mainnet',
    side: 'SELL',
    inputToken: mockWETH,
    outputToken: mockUSDC,
    slippagePct: 0.5,
    isApproximation: false,
    libertyQuote: {
      quoteId: 'q_liberty',
      input: { token: mockWETH.address, amount: '1000000000000000000' },
      output: { token: mockUSDC.address, amount: '3000000000', minimumAmount: '2985000000' },
      expiresAt: Math.floor(Date.now() / 1000) + 100,
      spender: ROUTER,
      nativeIn: false,
      ...overrides,
    },
  });

const BUILD = {
  routerDeployed: true,
  swap: { to: ROUTER, data: '0xdeadbeef', value: '0', chainId: 1, gas: '240000' },
  minAmountOut: '2985000000',
  amountOut: '3000000000',
  deadline: '0',
};

const mockEthereum = (allowance: string) => {
  const ethereum = {
    provider: {},
    getContract: jest.fn().mockReturnValue({}),
    getERC20AllowanceByAddress: jest.fn().mockResolvedValue({ value: BigNumber.from(allowance) }),
    sendTransactionForWallet: jest.fn().mockResolvedValue({ hash: '0xabc' }),
    handleTransactionExecution: jest.fn().mockResolvedValue({ transactionHash: '0xabc', status: 1 }),
    handleExecuteQuoteTransactionConfirmation: jest.fn().mockReturnValue({ signature: '0xabc', status: 1 }),
  };
  (Ethereum.getInstance as jest.Mock).mockResolvedValue(ethereum);
  return ethereum;
};

const mockLiberty = (build: any = BUILD) => {
  const liberty = { router: ROUTER, buildSwap: jest.fn().mockResolvedValue(build) };
  (LcxLiberty.getInstance as jest.Mock).mockResolvedValue(liberty);
  return liberty;
};

const execute = (server: any) =>
  server.inject({
    method: 'POST',
    url: '/execute-quote',
    payload: { chainNetwork: 'ethereum-mainnet', connector: 'lcx-liberty', walletAddress: WALLET, quoteId: QUOTE_ID },
  });

describe('POST /execute-quote (lcx-liberty)', () => {
  let server: any;

  beforeAll(async () => {
    server = await buildApp();
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    quoteCache.delete(QUOTE_ID);
  });

  it('checks the allowance against the quoted router, builds for the wallet, and sends the calldata', async () => {
    cacheQuote();
    const ethereum = mockEthereum('1000000000000000000');
    const liberty = mockLiberty();

    const response = await execute(server);

    expect(response.statusCode).toBe(200);
    expect(ethereum.getERC20AllowanceByAddress).toHaveBeenCalledWith({}, WALLET, ROUTER, 18);
    expect(liberty.buildSwap).toHaveBeenCalledWith('q_liberty', WALLET, 300);
    expect(ethereum.sendTransactionForWallet).toHaveBeenCalledWith(
      WALLET,
      expect.objectContaining({ to: ROUTER, data: '0xdeadbeef', value: 0, gasLimit: 240000 }),
    );
    expect(ethereum.handleExecuteQuoteTransactionConfirmation).toHaveBeenCalledWith(
      { transactionHash: '0xabc', status: 1 },
      mockWETH.address,
      mockUSDC.address,
      1,
      3000,
      'SELL',
      '0xabc',
      0.5,
    );
    expect(parseWire(response.body)).toMatchObject({ signature: '0xabc', status: 1 });
    expect(quoteCache.get(QUOTE_ID, 'lcx-liberty')).toBeNull();
  });

  it('refuses with the spender to approve when the allowance is short', async () => {
    cacheQuote();
    const ethereum = mockEthereum('0');
    const liberty = mockLiberty();

    const response = await execute(server);

    expect(response.statusCode).toBe(400);
    expect(parseWire(response.body).message).toContain(ROUTER);
    expect(liberty.buildSwap).not.toHaveBeenCalled();
    expect(ethereum.sendTransactionForWallet).not.toHaveBeenCalled();
  });

  it('checks the allowance against the pinned router, never the cached quote’s spender', async () => {
    cacheQuote({ spender: '0x9999999999999999999999999999999999999999', nativeIn: true });
    const ethereum = mockEthereum('1000000000000000000');
    mockLiberty();

    const response = await execute(server);

    expect(response.statusCode).toBe(200);
    expect(ethereum.getERC20AllowanceByAddress).toHaveBeenCalledWith({}, WALLET, ROUTER, 18);
    expect(ethereum.sendTransactionForWallet).toHaveBeenCalledWith(
      WALLET,
      expect.objectContaining({ to: ROUTER, value: 0 }),
    );
  });

  it('sends nothing when the build is refused', async () => {
    cacheQuote();
    const ethereum = mockEthereum('1000000000000000000');
    const liberty = mockLiberty();
    const refused = Object.assign(new Error('refusing to send it'), { statusCode: 500 });
    liberty.buildSwap.mockRejectedValue(refused);

    const response = await execute(server);

    expect(response.statusCode).toBe(500);
    expect(ethereum.sendTransactionForWallet).not.toHaveBeenCalled();
  });

  it('refuses a quote past Liberty’s 120-second window without building it', async () => {
    cacheQuote({ expiresAt: Math.floor(Date.now() / 1000) - 1 });
    mockEthereum('1000000000000000000');
    const liberty = mockLiberty();

    const response = await execute(server);

    expect(response.statusCode).toBe(400);
    expect(parseWire(response.body).message).toContain('Re-quote');
    expect(liberty.buildSwap).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown quoteId', async () => {
    mockEthereum('0');
    mockLiberty();

    const response = await execute(server);

    expect(response.statusCode).toBe(400);
    expect(parseWire(response.body).message).toContain('Quote not found');
  });
});
