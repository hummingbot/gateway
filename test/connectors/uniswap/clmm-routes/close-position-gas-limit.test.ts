import { Token } from '@uniswap/sdk-core';
import { Pool, TickMath, encodeSqrtRatioX96, nearestUsableTick } from '@uniswap/v3-sdk';
import { BigNumber } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { Uniswap } from '../../../../src/connectors/uniswap/uniswap';
import { getUniswapV3NftManagerAddress } from '../../../../src/connectors/uniswap/uniswap.contracts';
import { fastifyWithTypeProvider } from '../../../utils/testUtils';
import { collectLog, decreaseLiquidityLog } from '../../../utils/v3PositionLogs';
import { parseWire } from '../../../utils/wire';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/connectors/uniswap/uniswap');
jest.mock('@ethersproject/contracts');

// Route-level contract for the gas limit of a Uniswap V3 CLMM close (#629): the estimate is
// asked for the same multicall, calldata and value that are then sent, and the limit that
// reaches prepareGasOptions is the estimate with its margin, or the fixed 400k floor when the
// estimate is lower; a close the node cannot estimate is refused before anything is sent.

const WETH = new Token(8453, '0x4200000000000000000000000000000000000006', 18, 'WETH', 'Wrapped Ether');
const USDC = new Token(8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 6, 'USDC', 'USD Coin');
const mockWallet = '0x0000000000000000000000000000000000000001';
const positionAddress = '1268766';
const txHash = '0x3333333333333333333333333333333333333333333333333333333333333333';
const FIXED_CLOSE_GAS_LIMIT = 400000;
const positionManager = getUniswapV3NftManagerAddress('base');
// What the close moves: principal 0.5 WETH + 1500 USDC, plus 0.001 WETH + 2 USDC of fees.
const PRINCIPAL0 = BigNumber.from('500000000000000000');
const PRINCIPAL1 = BigNumber.from('1500000000');
const FEES0 = BigNumber.from('1000000000000000');
const FEES1 = BigNumber.from('2000000');

const { Ethereum: RealEthereum } = jest.requireActual('../../../../src/chains/ethereum/ethereum');

/** A live WETH/USDC 0.3% pool at ~3000 USDC per WETH. */
const buildPool = () => {
  const sqrtRatioX96 = encodeSqrtRatioX96('3000000000', '1000000000000000000');
  return new Pool(WETH, USDC, 3000, sqrtRatioX96, '1000000000000', TickMath.getTickAtSqrtRatio(sqrtRatioX96));
};

const buildApp = async () => {
  const server = fastifyWithTypeProvider();
  await server.register(require('@fastify/sensible'));
  const { closePositionRoute } = await import('../../../../src/trading/trading-clmm-routes/close');
  await server.register(closePositionRoute);
  return server;
};

/** Wire the stubs; returns the spies the assertions read. */
const primeMocks = (estimate: () => Promise<BigNumber>) => {
  const pool = buildPool();
  (Uniswap.getInstance as jest.Mock).mockResolvedValue({
    checkNFTOwnership: jest.fn().mockResolvedValue(undefined),
    getToken: jest.fn((address: string) =>
      Promise.resolve(address.toLowerCase() === WETH.address.toLowerCase() ? WETH : USDC),
    ),
    getV3Pool: jest.fn().mockResolvedValue(pool),
  });

  const estimateGas = jest.fn((_tx: any) => estimate());
  const signTransaction = jest.fn(async (_tx: any) => '0xsigned');
  const ethereum: any = {
    chainId: 8453,
    nativeTokenSymbol: 'ETH',
    provider: {
      estimateGas,
      getTransactionCount: jest.fn().mockResolvedValue(7),
      sendTransaction: jest.fn().mockResolvedValue({ hash: txHash, nonce: 7 }),
    },
    isHardwareWallet: jest.fn().mockResolvedValue(false),
    getWallet: jest.fn().mockResolvedValue({ address: mockWallet, signTransaction }),
    prepareGasOptions: jest.fn(async (_gasPrice: number | undefined, gasLimit: number) => ({ gasLimit })),
    handleTransactionExecution: jest.fn().mockResolvedValue({
      status: 1,
      transactionHash: txHash,
      logs: [
        decreaseLiquidityLog(positionManager, positionAddress, PRINCIPAL0, PRINCIPAL1),
        collectLog(positionManager, positionAddress, mockWallet, PRINCIPAL0.add(FEES0), PRINCIPAL1.add(FEES1)),
      ],
      gasUsed: BigNumber.from(394011),
      effectiveGasPrice: BigNumber.from('1000000000'),
    }),
  };
  // The real send path and confirmation gate, bound to the stubbed instance.
  for (const method of [
    'handleTransactionConfirmation',
    'sendTransactionForWallet',
    'txGasLimitWithMargin',
    'broadcastSignedTransaction',
  ]) {
    ethereum[method] = RealEthereum.prototype[method].bind(ethereum);
  }
  (Ethereum.getInstance as jest.Mock).mockResolvedValue(ethereum);
  (Ethereum.getWalletAddressExample as jest.Mock).mockResolvedValue(mockWallet);

  const { Contract } = require('@ethersproject/contracts');
  (Contract as jest.Mock).mockImplementation(() => ({
    positions: jest.fn().mockResolvedValue({
      token0: WETH.address,
      token1: USDC.address,
      fee: 3000,
      tickLower: nearestUsableTick(pool.tickCurrent - 600, pool.tickSpacing),
      tickUpper: nearestUsableTick(pool.tickCurrent + 600, pool.tickSpacing),
      liquidity: BigNumber.from('1000000000000'),
      // Untouched since its last update: tokensOwed has not caught up with the fees earned.
      tokensOwed0: BigNumber.from(0),
      tokensOwed1: BigNumber.from(0),
    }),
  }));

  return { ethereum, estimateGas, signTransaction };
};

const close = (server: any) =>
  server.inject({
    method: 'POST',
    url: '/close',
    payload: {
      chainNetwork: 'ethereum-base',
      connector: 'uniswap',
      walletAddress: mockWallet,
      positionAddress,
    },
  });

describe('POST /close (Uniswap V3 CLMM) — gas limit', () => {
  let server: any;

  beforeEach(async () => {
    jest.clearAllMocks();
    (Ethereum.getWalletAddressExample as jest.Mock) = jest.fn().mockResolvedValue(mockWallet);
    server = await buildApp();
  });

  afterEach(async () => {
    await server.close();
  });

  it('estimates the very multicall it sends and forwards the estimate with its margin', async () => {
    const { ethereum, estimateGas, signTransaction } = primeMocks(async () => BigNumber.from(600000));

    const response = await close(server);

    expect(response.statusCode).toBe(200);
    expect(parseWire(response.body).signature).toBe(txHash);

    // one estimate, one signature, for the same call from the same wallet
    expect(estimateGas).toHaveBeenCalledTimes(1);
    expect(signTransaction).toHaveBeenCalledTimes(1);
    const [estimated] = estimateGas.mock.calls[0];
    const [signed] = signTransaction.mock.calls[0];
    expect(estimated.from).toBe(mockWallet);
    expect(estimated.to).toBe(signed.to);
    expect(estimated.data).toBe(signed.data);
    expect(estimated.value.toString()).toBe(signed.value.toString());

    // 600k + 25% reaches prepareGasOptions and the transaction
    expect(ethereum.prepareGasOptions).toHaveBeenCalledWith(undefined, 750000);
    expect(signed.gasLimit).toBe(750000);
  });

  it('reports the principal and fees the receipt shows, not the stale tokensOwed', async () => {
    primeMocks(async () => BigNumber.from(250000));

    const body = parseWire((await close(server)).body);

    // token0 (WETH) is base, token1 (USDC) quote.
    expect(body.data.baseTokenAmountRemoved).toBe(0.5);
    expect(body.data.quoteTokenAmountRemoved).toBe(1500);
    expect(body.data.baseFeeAmountCollected).toBe(0.001);
    expect(body.data.quoteFeeAmountCollected).toBe(2);
  });

  it('keeps the fixed 400k when the estimate is lower', async () => {
    const { ethereum, signTransaction } = primeMocks(async () => BigNumber.from(250000));

    const response = await close(server);

    expect(response.statusCode).toBe(200);
    expect(ethereum.prepareGasOptions).toHaveBeenCalledWith(undefined, FIXED_CLOSE_GAS_LIMIT);
    expect(signTransaction.mock.calls[0][0].gasLimit).toBe(FIXED_CLOSE_GAS_LIMIT);
  });

  it('refuses the close, with the reason, and sends nothing when the estimate fails', async () => {
    const { ethereum, signTransaction } = primeMocks(async () => {
      throw Object.assign(new Error('cannot estimate gas'), {
        code: 'UNPREDICTABLE_GAS_LIMIT',
        reason: 'execution reverted: Not approved',
      });
    });

    const response = await close(server);

    expect(response.statusCode).toBe(400);
    expect(parseWire(response.body).message).toContain('execution reverted: Not approved');
    expect(ethereum.prepareGasOptions).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });
});
