import { Token, CurrencyAmount, TradeType, Percent } from '@pancakeswap/sdk';
import { PoolType, SMART_ROUTER_ADDRESSES, SwapRouter, V3_QUOTER_ADDRESSES } from '@pancakeswap/smart-router';
import { computePairAddress } from '@pancakeswap/v2-sdk';
import { abi as quoterAbi } from '@pancakeswap/v3-periphery/artifacts/contracts/interfaces/IQuoterV2.sol/IQuoterV2.json';
import { BigNumber, Contract, utils } from 'ethers';

import { UniversalRouterService } from '../../../src/connectors/pancakeswap/universal-router';

jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  return {
    ...actual,
    Contract: jest.fn(),
  };
});

const WBNB = new Token(1, '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18, 'WBNB', 'Wrapped Ether');
const USDC = new Token(1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6, 'USDC', 'USD Coin');
// PancakeSwap's V2 factory on Ethereum mainnet; the pair lives at the address it derives.
const V2_PAIR = computePairAddress({
  factoryAddress: '0x1097053Fd2ea711dad45caCcc45EfF7548fCB362',
  tokenA: WBNB,
  tokenB: USDC,
});

const quoteOptions = (protocols: PoolType[]) => ({
  slippageTolerance: new Percent(1, 100),
  deadline: Math.floor(Date.now() / 1000) + 1800,
  recipient: '0x0000000000000000000000000000000000000001',
  protocols,
});

// Every pool read reverts, as a call to an address with no contract does.
const noContract = () => Promise.reject(new Error('call revert exception'));
const emptyAddress = () => ({
  getReserves: jest.fn(noContract),
  token0: jest.fn(noContract),
  liquidity: jest.fn(noContract),
  slot0: jest.fn(noContract),
});

describe('UniversalRouterService (pancakeswap)', () => {
  let universalRouter: UniversalRouterService;

  beforeEach(() => {
    (Contract as unknown as jest.Mock).mockReset();
    // The smart router prices gas while ranking routes.
    const provider = { getGasPrice: jest.fn().mockResolvedValue(BigNumber.from('20000000000')) };
    universalRouter = new UniversalRouterService(provider as any, 1, 'mainnet');
  });

  it('quotes a V2 swap from the reserves of the pair at its factory address', async () => {
    // 1,000 WBNB against 3,000,000 USDC; only the direct pair exists. 1 WBNB in, 0.25% fee:
    // 1e18·9975·3e12 / (1e21·10000 + 1e18·9975) = 2989517955 raw USDC.
    (Contract as unknown as jest.Mock).mockImplementation((address: string) =>
      address === V2_PAIR
        ? {
            getReserves: jest
              .fn()
              .mockResolvedValue([BigNumber.from('1000000000000000000000'), BigNumber.from('3000000000000'), 0]),
            token0: jest.fn().mockResolvedValue(WBNB.address),
          }
        : emptyAddress(),
    );

    const amount = CurrencyAmount.fromRawAmount(WBNB, '1000000000000000000');
    const quote = await universalRouter.getQuote(
      WBNB,
      USDC,
      amount,
      TradeType.EXACT_INPUT,
      quoteOptions([PoolType.V2]),
    );

    expect(quote.quote.quotient.toString()).toBe('2989517955');
    expect(quote.methodParameters.to).toBe('0x13f4EA83D0bd40E75C8222255bc855a974568Dd4');
  });

  it('reports no route when no V2 pair or V3 pool exists', async () => {
    (Contract as unknown as jest.Mock).mockImplementation(emptyAddress);

    const amount = CurrencyAmount.fromRawAmount(WBNB, '1000000000000000000');
    await expect(
      universalRouter.getQuote(WBNB, USDC, amount, TradeType.EXACT_INPUT, quoteOptions([PoolType.V2, PoolType.V3])),
    ).rejects.toThrow('No routes found for WBNB -> USDC');
  });
});

// #777: the router found a live V3 pool, then failed to quote it if there was no V2 pair.
// Run the real smart router, with only pool reads and the two Multicall RPCs stubbed.
describe('PancakeSwap V3 router on BSC', () => {
  const usdt = new Token(56, '0x55d398326f99059fF775485246999027B3197955', 18, 'USDT');
  const usdc = new Token(56, '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18, 'USDC');
  const pool = '0x92b7807bF19b7DDdf89b706143896d05228f3121';
  const sqrtPriceX96 = BigNumber.from(2).pow(96);
  const quoter = new utils.Interface(quoterAbi);
  const multicall = new utils.Interface([
    'function gasLeft() view returns (uint256)',
    'function multicallWithGasLimitation((address target,uint256 gasLimit,bytes callData)[] calls,uint256) returns (uint256,(bool,uint256,bytes)[],uint256)',
  ]);
  const options = { ...quoteOptions([PoolType.V2, PoolType.V3]), maxSplits: 1 };

  const setup = ({ failQuoter = false, includeV2 = false } = {}) => {
    const pair = computePairAddress({
      factoryAddress: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73',
      tokenA: usdt,
      tokenB: usdc,
    });
    const liquidity = utils.parseEther('1000000');
    (Contract as unknown as jest.Mock).mockImplementation((address: string) => {
      if (address === pool) {
        return { liquidity: async () => liquidity, slot0: async () => [sqrtPriceX96, 0, 0, 0, 0, 0, true] };
      }
      if (includeV2 && address === pair) {
        return { getReserves: async () => [liquidity, liquidity, 0], token0: async () => usdt.address };
      }
      return emptyAddress();
    });

    const requests = jest.fn();
    const call = async ({ data }) => {
      if (data === multicall.getSighash('gasLeft')) {
        return multicall.encodeFunctionResult('gasLeft', [100000000]);
      }
      const [batch] = multicall.decodeFunctionData('multicallWithGasLimitation', data);
      const results = batch.map(({ target, callData }) => {
        const { name, args } = quoter.parseTransaction({ data: callData });
        requests(target, name, args[0]);
        if (failQuoter) return [false, 100000, '0x'];
        // Deterministic prices for each fraction of the amount requested by SmartRouter.
        const quoted = args[1].mul(name === 'quoteExactInput' ? 99 : 101).div(100);
        return [true, 100000, quoter.encodeFunctionResult(name, [quoted, [sqrtPriceX96], [1], 100000])];
      });
      return multicall.encodeFunctionResult('multicallWithGasLimitation', [123, results, results.length - 1]);
    };
    const provider = { call, getGasPrice: async () => BigNumber.from('1000000000') };
    return { router: new UniversalRouterService(provider as any, 56, 'bsc'), requests };
  };

  it.each([
    ['quoteExactInput', TradeType.EXACT_INPUT, '100', '99'],
    ['quoteExactOutput', TradeType.EXACT_OUTPUT, '101', '100'],
  ] as const)('uses %s when there is no V2 pair', async (method, tradeType, amountIn, amountOut) => {
    const { router, requests } = setup();
    const exactIn = tradeType === TradeType.EXACT_INPUT;
    const amount = CurrencyAmount.fromRawAmount(exactIn ? usdt : usdc, utils.parseEther('100').toString());
    const quote = await router.getQuote(usdt, usdc, amount, tradeType, options);

    // The quoter expects the path in reverse for exact output.
    const [first, last] = exactIn ? [usdt, usdc] : [usdc, usdt];
    const path = utils.solidityPack(['address', 'uint24', 'address'], [first.address, 100, last.address]);
    expect(requests).toHaveBeenCalledWith(V3_QUOTER_ADDRESSES[56], method, path);
    expect(quote.trade.inputAmount.toExact()).toBe(amountIn);
    expect(quote.trade.outputAmount.toExact()).toBe(amountOut);
    expect(quote.trade.routes[0].pools[0]).toMatchObject({ type: PoolType.V3, address: pool, tick: 0 });

    // Exact output reverses the quoter path, but the swap must still pay USDT and deliver USDC.
    const { to, value, calldata } = quote.methodParameters;
    expect(to).toBe(SMART_ROUTER_ADDRESSES[56]);
    expect(BigNumber.from(value).isZero()).toBe(true);
    const abi = new utils.Interface(SwapRouter.ABI);
    const [deadline, calls] = abi.decodeFunctionData('multicall(uint256,bytes[])', calldata);
    expect(deadline.toNumber()).toBe(options.deadline);
    expect(calls).toHaveLength(1);
    const [swap] = abi.decodeFunctionData(exactIn ? 'exactInputSingle' : 'exactOutputSingle', calls[0]);
    expect(swap.tokenIn).toBe(usdt.address);
    expect(swap.tokenOut).toBe(usdc.address);
    expect(swap.recipient).toBe(options.recipient);
    expect(swap.fee).toBe(100);
    expect(exactIn ? swap.amountIn : swap.amountOut).toEqual(utils.parseEther('100'));
    // With 1% tolerance, the SDK floors 99 / 1.01 for a sell and permits 101 * 1.01 for a buy.
    if (exactIn) {
      expect(swap.amountOutMinimum).toEqual(utils.parseEther('99').mul(100).div(101));
    } else {
      expect(swap.amountInMaximum).toEqual(utils.parseEther('102.01'));
    }
  });

  it('does not fabricate a V3 quote when the quoter reverts', async () => {
    const { router, requests } = setup({ failQuoter: true });
    const amount = CurrencyAmount.fromRawAmount(usdt, utils.parseEther('100').toString());
    await expect(router.getQuote(usdt, usdc, amount, TradeType.EXACT_INPUT, options)).rejects.toThrow(
      'Cannot find a valid swap route',
    );
    expect(requests).toHaveBeenCalled();
  });

  it('still returns a valid V2 route when the V3 quoter reverts', async () => {
    const { router, requests } = setup({ failQuoter: true, includeV2: true });
    const amount = CurrencyAmount.fromRawAmount(usdt, utils.parseEther('100').toString());
    const quote = await router.getQuote(usdt, usdc, amount, TradeType.EXACT_INPUT, options);
    expect(requests).toHaveBeenCalled();
    expect(quote.trade.routes[0].pools[0].type).toBe(PoolType.V2);
  });
});
