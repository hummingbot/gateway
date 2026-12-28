import { BigNumber, ethers, utils } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { executeQuote } from '../../../../src/connectors/uniswap/router-routes/executeQuote';
import { quoteCache } from '../../../../src/services/quote-cache';

jest.mock('../../../../src/services/quote-cache');

const wallet = '0x628010e5b0c4dc04caf498312486841630f8b567';
const pool = '0xb4cb800910b228ed3d0834cf79d697127bbb00e5';
const weth = { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18 };
const usdc = { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', decimals: 6 };
const wbnb = { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', symbol: 'WBNB', decimals: 18 };
const usdt = { address: '0x55d398326f99059ff775485246999027b3197955', symbol: 'USDT', decimals: 18 };
const hash = '0x' + 'ab'.repeat(32);
const transfer = (token: typeof weth, from: string, to: string, amount: string) => ({
  address: token.address,
  topics: [utils.id('Transfer(address,address,uint256)'), utils.hexZeroPad(from, 32), utils.hexZeroPad(to, 32)],
  data: utils.hexZeroPad(utils.parseUnits(amount, token.decimals).toHexString(), 32),
});

describe('Uniswap router execution amounts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  async function run(
    logs: any[],
    { input = weth, output = usdc, side = 'SELL', quotedIn = '0.0012', quotedOut = '2.052311', status = 1 } = {},
  ) {
    (quoteCache.get as jest.Mock).mockReturnValue({
      request: { inputToken: input, outputToken: output, side, amount: quotedIn, slippagePct: 1 },
      quote: {
        trade: {
          inputAmount: { quotient: utils.parseUnits(quotedIn, input.decimals), toExact: () => quotedIn },
          outputAmount: { toExact: () => quotedOut },
        },
        methodParameters: { to: pool, calldata: '0x', value: '0x0' },
      },
    });
    jest.spyOn(ethers, 'Contract').mockImplementation(
      () =>
        ({
          allowance: async () => [ethers.constants.MaxUint256, 0],
        }) as any,
    );
    const receipt = {
      transactionHash: hash,
      status,
      logs,
      gasUsed: BigNumber.from(21000),
      effectiveGasPrice: BigNumber.from(1000000000),
    };
    jest.spyOn(Ethereum, 'getInstance').mockResolvedValue({
      nativeTokenSymbol: 'ETH',
      isHardwareWallet: async () => false,
      getContract: () => ({ allowance: async () => ethers.constants.MaxUint256 }),
      sendTransactionForWallet: async () => ({ hash }),
      handleTransactionExecution: async () => (status === null ? null : receipt),
      handleExecuteQuoteTransactionConfirmation: Ethereum.prototype.handleExecuteQuoteTransactionConfirmation,
    } as any);
    return executeQuote(wallet, output === wbnb ? 'bsc' : 'base', 'quote-id');
  }

  it('uses the higher USDC credit from #771 on Base and preserves the gas fee', async () => {
    const { data } = await run([transfer(usdc, pool, wallet, '2.052596'), transfer(weth, wallet, pool, '0.0012')]);
    expect(data).toMatchObject({
      amountIn: 0.0012,
      amountOut: 2.052596,
      amountSources: { amountIn: 'wallet_transfer', amountOut: 'wallet_transfer' },
      baseTokenBalanceChange: -0.0012,
      quoteTokenBalanceChange: 2.052596,
      fee: 0.000021,
      slippagePct: 1,
    });
  });

  it('uses the lower WBNB credit from #771 on BSC', async () => {
    const { data } = await run(
      [transfer(wbnb, pool, wallet, '0.005341482781839096'), transfer(usdt, wallet, pool, '3')],
      {
        input: usdt,
        output: wbnb,
        quotedIn: '3',
        quotedOut: '0.005343872269267638',
      },
    );
    expect(data).toMatchObject({ amountOut: 0.005341482781839096, quoteTokenBalanceChange: 0.005341482781839096 });
  });

  it('nets split fills and refunds in raw units before applying BUY orientation', async () => {
    const { data } = await run(
      [
        transfer(usdc, wallet, pool, '5'),
        transfer(usdc, pool, wallet, '0.123456'),
        transfer(weth, pool, wallet, '0.001'),
        transfer(weth, pool, wallet, '0.002'),
        transfer(weth, pool, usdc.address, '50'),
        transfer(weth, wallet, wallet, '10'),
        transfer(wbnb, pool, wallet, '30'),
      ],
      { input: usdc, output: weth, side: 'BUY', quotedIn: '5', quotedOut: '0.0029' },
    );
    expect(data).toMatchObject({
      amountIn: 4.876544,
      amountOut: 0.003,
      baseTokenBalanceChange: 0.003,
      quoteTokenBalanceChange: -4.876544,
    });
  });

  it('preserves the quote for a leg without usable evidence and keeps the confirmed hash', async () => {
    const result = await run([
      transfer(weth, wallet, pool, '0.0011'),
      { ...transfer(usdc, pool, wallet, '8'), removed: true },
      { ...transfer(usdc, pool, wallet, '4'), data: '0xff' },
    ]);
    expect(result).toMatchObject({ signature: hash, status: 1, data: { amountIn: 0.0011, amountOut: 2.052311 } });
    expect(result.data.amountSources).toEqual({ amountIn: 'wallet_transfer', amountOut: 'quote' });
  });

  it('ignores removed transfers, non-Transfer events and transfers to other accounts', async () => {
    const { data } = await run([
      { ...transfer(usdc, pool, wallet, '8'), removed: true },
      { ...transfer(usdc, pool, wallet, '7'), topics: [utils.id('Approval(address,address,uint256)')] },
      transfer(usdc, pool, weth.address, '6'),
      transfer(usdc, pool, wallet, '2.05'),
    ]);
    expect(data.amountOut).toBe(2.05);
  });

  it('never counts a duplicated log twice', async () => {
    const log = { ...transfer(usdc, pool, wallet, '2.05'), logIndex: 26 };
    const { data } = await run([log, log]);
    expect(data.amountOut).toBe(2.052311);
  });

  it('keeps a successful response even when the receipt has incomplete log fields', async () => {
    expect(await run([{ address: usdc.address }])).toMatchObject({ signature: hash, status: 1 });
  });

  it('keeps pending transactions pending', async () => {
    expect(await run([], { status: null })).toEqual({ signature: hash, status: 0, data: undefined });
    expect(quoteCache.delete).not.toHaveBeenCalled();
  });

  it('still rejects reverted transactions', async () => {
    await expect(run([transfer(usdc, pool, wallet, '5')], { status: 0 })).rejects.toThrow(/reverted/);
  });
});
