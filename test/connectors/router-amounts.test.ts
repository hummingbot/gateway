import { BigNumber, ethers, utils } from 'ethers';

import { Ethereum } from '../../src/chains/ethereum/ethereum';
import { ZeroX } from '../../src/connectors/0x/0x';
import { executeQuote as zeroX } from '../../src/connectors/0x/router-routes/executeQuote';
import { executeQuote as pancake } from '../../src/connectors/pancakeswap/router-routes/executeQuote';
import { ChainExecuteSwapResponseSchema } from '../../src/schemas/chain-schema';
import { logger } from '../../src/services/logger';
import { quoteCache } from '../../src/services/quote-cache';
import { fastifyWithTypeProvider } from '../utils/testUtils';

jest.mock('../../src/services/quote-cache');

const wallet = '0x628010e5b0c4dc04caf498312486841630f8b567';
const pool = '0xb4cb800910b228ed3d0834cf79d697127bbb00e5';
const weth = { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18 };
const usdc = { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', decimals: 6 };
const hash = '0x' + 'ab'.repeat(32);
const transfer = (token: typeof weth, from: string, to: string, amount: string) => ({
  address: token.address,
  topics: [utils.id('Transfer(address,address,uint256)'), utils.hexZeroPad(from, 32), utils.hexZeroPad(to, 32)],
  data: utils.hexZeroPad(utils.parseUnits(amount, token.decimals).toHexString(), 32),
});

jest.mock('../../src/connectors/0x/0x');
describe.each([
  ['PancakeSwap', pancake],
  ['0x', zeroX],
] as const)('%s receipt amounts', (_, executeQuote) => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  async function run(
    logs: any[],
    { input = weth, output = usdc, side = 'SELL', quotedIn = '0.0012', quotedOut = '2.052311', status = 1 } = {},
  ) {
    (quoteCache.getRequest as jest.Mock).mockReturnValue({ side, slippagePct: 1 });
    (quoteCache.get as jest.Mock).mockReturnValue({
      sellTokenAddress: input.address,
      buyTokenAddress: output.address,
      sellAmount: utils.parseUnits(quotedIn, input.decimals).toString(),
      buyAmount: utils.parseUnits(quotedOut, output.decimals).toString(),
      request: { inputToken: input, outputToken: output, side, amount: quotedIn, slippagePct: 1 },
      quote: {
        trade: {
          inputAmount: { quotient: utils.parseUnits(quotedIn, input.decimals), toExact: () => quotedIn },
          outputAmount: { toExact: () => quotedOut },
        },
        methodParameters: { to: pool, calldata: '0x', value: '0x0' },
      },
    });
    (ZeroX.getInstance as jest.Mock).mockResolvedValue({ formatTokenAmount: utils.formatUnits });
    const receipt = {
      transactionHash: hash,
      status,
      logs,
      gasUsed: BigNumber.from(21000),
      effectiveGasPrice: BigNumber.from(1000000000),
    };
    jest.spyOn(Ethereum, 'getInstance').mockResolvedValue({
      getToken: async (address: string) => (address === input.address ? input : output),
      getERC20AllowanceByAddress: async () => ({ value: ethers.constants.MaxUint256 }),
      nativeTokenSymbol: 'ETH',
      isHardwareWallet: async () => false,
      getContract: () => ({ allowance: async () => ethers.constants.MaxUint256 }),
      sendTransactionForWallet: async () => ({ hash }),
      handleTransactionExecution: async () => (status === null ? null : receipt),
      handleExecuteQuoteTransactionConfirmation: Ethereum.prototype.handleExecuteQuoteTransactionConfirmation,
    } as any);
    return executeQuote(wallet, 'base', 'quote-id');
  }

  it('returns the submitted hash while the receipt is pending', async () => {
    const result = await run([], { status: null });
    expect(result.status).toBe(0);
    expect(result.signature).toBe(hash);
    expect(result.data).toBeUndefined();
    expect(quoteCache.delete).not.toHaveBeenCalled();
  });

  it('rejects a reverted receipt instead of reporting a fill', async () => {
    await expect(run([], { status: 0 })).rejects.toThrow(/failed|reverted/i);
    expect(quoteCache.delete).not.toHaveBeenCalled();
  });

  it('credits the base token on a BUY and labels the missing input as quoted', async () => {
    const { data } = await run([transfer(weth, pool, wallet, '0.0011')], {
      input: usdc,
      output: weth,
      side: 'BUY',
      quotedIn: '2.1',
      quotedOut: '0.001',
    });
    expect(data).toMatchObject({
      amountIn: 2.1,
      amountOut: 0.0011,
      amountSources: { amountIn: 'quote', amountOut: 'wallet_transfer' },
      baseTokenBalanceChange: 0.0011,
      quoteTokenBalanceChange: -2.1,
      slippagePct: 1,
    });
  });

  it('nets refunds and sums split credits', async () => {
    const result = await run([
      transfer(weth, wallet, pool, '0.0012'),
      transfer(weth, pool, wallet, '0.0001'),
      transfer(usdc, pool, wallet, '1.1'),
      transfer(usdc, pool, wallet, '1.2'),
    ]);
    expect(result.data).toMatchObject({ amountIn: 0.0011, amountOut: 2.3, fee: 0.000021 });
  });

  it.each([
    ['input', [transfer(usdc, pool, wallet, '2.1')], 0.0012, 2.1],
    ['output', [transfer(weth, wallet, pool, '0.001')], 0.001, 2.052311],
    ['input and output', [], 0.0012, 2.052311],
  ] as const)(
    'warns when using the quote for %s and keeps the confirmed hash',
    async (missing, logs, amountIn, amountOut) => {
      const warn = jest.spyOn(logger, 'warn');
      const result = await run([...logs]);
      expect(result).toMatchObject({ status: 1, signature: hash, data: { amountIn, amountOut, fee: 0.000021 } });
      expect(result.data.amountSources).toEqual({
        amountIn: missing.includes('input') ? 'quote' : 'wallet_transfer',
        amountOut: missing.includes('output') ? 'quote' : 'wallet_transfer',
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`using quoted ${missing}.`));
      expect(quoteCache.delete).toHaveBeenCalledWith('quote-id');
    },
  );

  it('serializes a measured input equal to its quote alongside a quoted output', async () => {
    const result = await run([transfer(weth, wallet, pool, '0.0012')]);
    const server = fastifyWithTypeProvider();
    try {
      server.get('/', { schema: { response: { 200: ChainExecuteSwapResponseSchema } } }, async () => result);
      const response = await server.inject({ method: 'GET', url: '/' });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({
        amountIn: '0.0012',
        amountOut: '2.052311',
        amountSources: { amountIn: 'wallet_transfer', amountOut: 'quote' },
      });
    } finally {
      await server.close();
    }
  });

  it('keeps a measured zero when the wallet receives a full refund', async () => {
    const warn = jest.spyOn(logger, 'warn');
    const result = await run([
      transfer(weth, wallet, pool, '0.0012'),
      transfer(weth, pool, wallet, '0.0012'),
      transfer(usdc, pool, wallet, '2.1'),
    ]);
    expect(result.data).toMatchObject({ amountIn: 0, amountOut: 2.1 });
    expect(result.data.amountSources).toEqual({ amountIn: 'wallet_transfer', amountOut: 'wallet_transfer' });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('using quoted'));
  });
});
