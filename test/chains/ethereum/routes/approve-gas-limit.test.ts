import { BigNumber } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { approveEthereumToken } from '../../../../src/chains/ethereum/routes/approve';

const signTransaction = jest.fn();
jest.mock('../../../../src/chains/ethereum/ethereum-ledger', () => ({
  EthereumLedger: jest.fn().mockImplementation(() => ({ signTransaction })),
}));

const WALLET = '0x000000000000000000000000000000000000dEaD';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

// A first approval writes a new allowance slot. Under EIP-8037 storage pricing that costs
// ~138k gas (USDC approve) and ~130k (Permit2 approve): the fixed 100k these paths used to
// send would be mined, run out of gas and spend the fee. The limit is the node's estimate
// plus a margin, so it follows the chain's gas schedule.
describe('approve gas limit (Ledger, Universal Router flow)', () => {
  const estimates: Record<string, number> = { [USDC]: 138226, [PERMIT2]: 130166 };
  const estimateGas = jest.fn(async (tx: { to: string }) => BigNumber.from(estimates[tx.to]));

  beforeEach(() => {
    jest.clearAllMocks();
    signTransaction.mockImplementation(async (_address: string, tx: unknown) => JSON.stringify(tx));

    const ethereum = Object.assign(Object.create(Ethereum.prototype), {
      network: 'mainnet',
      chainId: 1,
      provider: {
        estimateGas,
        getTransactionCount: jest.fn().mockResolvedValue(7),
        sendTransaction: jest.fn().mockResolvedValue({ hash: '0xabc' }),
      },
      init: jest.fn(),
      isHardwareWallet: jest.fn().mockResolvedValue(true),
      getToken: jest.fn().mockResolvedValue({ address: USDC, decimals: 6, symbol: 'USDC' }),
      getContract: jest.fn().mockReturnValue({ allowance: jest.fn().mockResolvedValue(BigNumber.from(0)) }),
      prepareGasOptions: jest.fn(async (_gasPrice: number | undefined, gasLimit: number) => ({ gasLimit })),
      handleTransactionConfirmation: jest.fn().mockResolvedValue({
        confirmed: true,
        signature: '0xabc',
        receipt: { gasUsed: BigNumber.from(1), effectiveGasPrice: BigNumber.from(1) },
      }),
    });
    jest.spyOn(Ethereum, 'getInstance').mockResolvedValue(ethereum);
  });

  it('signs the ERC-20 and the Permit2 approve with the estimate plus its margin, estimated from the wallet', async () => {
    await approveEthereumToken({} as any, 'mainnet', WALLET, 'uniswap/router', 'USDC');

    const sent = signTransaction.mock.calls.map(([, tx]) => tx);
    expect(sent.map((tx) => [tx.to, tx.gasLimit])).toEqual([
      [USDC, 172782],
      [PERMIT2, 162707],
    ]);
    for (const [tx] of estimateGas.mock.calls) {
      expect(tx).toMatchObject({ from: WALLET });
    }
  });

  it('refuses the approval, naming the reason, and signs nothing when the estimate reverts', async () => {
    estimateGas.mockRejectedValueOnce(
      Object.assign(new Error('cannot estimate gas'), {
        code: 'UNPREDICTABLE_GAS_LIMIT',
        reason: 'execution reverted: blacklisted',
      }),
    );

    await expect(approveEthereumToken({} as any, 'mainnet', WALLET, 'uniswap/router', 'USDC')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('execution reverted: blacklisted'),
    });
    expect(signTransaction).not.toHaveBeenCalled();
  });
});
