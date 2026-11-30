import { BigNumber } from 'ethers';

import { Ethereum } from '../../../src/chains/ethereum/ethereum';

jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  redactUrl: jest.requireActual('../../../src/services/logger').redactUrl,
}));

// A Uniswap CLMM close on mainnet used 394k of its fixed 400k limit and reverted out of gas,
// with the fee paid (#629). The limit is now the node's estimate plus a margin, floored at
// the route's fixed figure, and a call the node cannot estimate is refused before any fee is
// paid; the method is unit-tested here against a stub contract.
const gasLimit = (estimate: () => Promise<BigNumber>, floor = 400000, marginPct?: number) =>
  (Ethereum.prototype as any).gasLimitWithMargin.call(
    {},
    { estimateGas: { multicall: jest.fn(estimate) } },
    'multicall',
    [['0xdeadbeef']],
    { value: BigNumber.from(0) },
    floor,
    marginPct,
  );

describe('Ethereum.gasLimitWithMargin', () => {
  it('adds the margin to an estimate above the floor', async () => {
    await expect(gasLimit(async () => BigNumber.from(600000))).resolves.toBe(750000);
    await expect(gasLimit(async () => BigNumber.from(600000), 400000, 10)).resolves.toBe(660000);
  });

  it('keeps the floor when the estimate with its margin is below it', async () => {
    await expect(gasLimit(async () => BigNumber.from(250000))).resolves.toBe(400000);
  });

  it('refuses the call, naming the reason, when the node cannot estimate', async () => {
    await expect(
      gasLimit(async () => {
        throw Object.assign(new Error('cannot estimate gas'), {
          code: 'UNPREDICTABLE_GAS_LIMIT',
          reason: 'execution reverted: Not approved',
        });
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Could not estimate gas for multicall: execution reverted: Not approved. The transaction was not sent.',
    });
  });

  it.each([
    [
      'on the error, over a wrapped transport error (a live mainnet node)',
      {
        reason: 'execution reverted: Not approved',
        error: { reason: 'processing response error', code: 'SERVER_ERROR' },
      },
    ],
    [
      'on the wrapped error, under the generic estimate message',
      { reason: 'cannot estimate gas; transaction may fail', error: { reason: 'execution reverted: Not approved' } },
    ],
  ])('names the contract reason when it sits %s', async (_where, shape) => {
    await expect(
      gasLimit(async () => {
        throw Object.assign(new Error('cannot estimate gas'), { code: 'UNPREDICTABLE_GAS_LIMIT', ...shape });
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Could not estimate gas for multicall: execution reverted: Not approved. The transaction was not sent.',
    });
  });

  it('answers 503 with only the error code, not the transport message, when the node did not answer', async () => {
    // an ethers SERVER_ERROR carries the request URL, and an Infura URL carries the credential
    const transportError = Object.assign(
      new Error(
        'missing response (requestBody=..., url="https://mainnet.infura.io/v3/0123456789abcdef0123456789abcdef", code=SERVER_ERROR)',
      ),
      { code: 'SERVER_ERROR' },
    );
    const refusal = gasLimit(async () => {
      throw transportError;
    });

    await expect(refusal).rejects.toMatchObject({
      statusCode: 503,
      message:
        'Could not estimate gas for multicall: the node did not answer (SERVER_ERROR). The transaction was not sent; retry.',
    });
    await expect(refusal).rejects.not.toMatchObject({ message: expect.stringContaining('0123456789abcdef') });
  });

  it('answers 503, not 400, for a transport error that carries a reason', async () => {
    // ethers sets `reason` on every error it makes; a timeout is not the contract refusing.
    await expect(
      gasLimit(async () => {
        throw Object.assign(new Error('timeout (requestBody=..., code=TIMEOUT)'), {
          code: 'TIMEOUT',
          reason: 'timeout',
        });
      }),
    ).rejects.toMatchObject({
      statusCode: 503,
      message:
        'Could not estimate gas for multicall: the node did not answer (TIMEOUT). The transaction was not sent; retry.',
    });
  });

  it('passes a throttled RPC up as the 429 RATE_LIMITED the provider already classified', async () => {
    const throttled = Object.assign(new Error('Too many requests'), { statusCode: 429, code: 'RATE_LIMITED' });

    await expect(
      gasLimit(async () => {
        throw throttled;
      }),
    ).rejects.toBe(throttled);
  });

  it('passes the arguments and overrides to the estimate', async () => {
    const estimateGas = { multicall: jest.fn().mockResolvedValue(BigNumber.from(500000)) };
    await (Ethereum.prototype as any).gasLimitWithMargin.call(
      {},
      { estimateGas },
      'multicall',
      [['0xdeadbeef']],
      { value: BigNumber.from(7) },
      400000,
    );
    expect(estimateGas.multicall).toHaveBeenCalledWith(['0xdeadbeef'], { value: BigNumber.from(7) });
  });

  it('refuses a custom-error revert as a 400 naming the selector, with the data for the caller', async () => {
    // Shape ethers v5 gave for a Universal Router TransactionDeadlinePassed() on a live mainnet
    // node: no reason string beyond "execution reverted", the selector two levels down.
    const refusal = gasLimit(async () => {
      throw Object.assign(new Error('cannot estimate gas; transaction may fail'), {
        code: 'UNPREDICTABLE_GAS_LIMIT',
        reason: 'execution reverted',
        error: { reason: 'processing response error', code: 'SERVER_ERROR', error: { data: '0x5bf6f916' } },
      });
    });

    await expect(refusal).rejects.toMatchObject({
      statusCode: 400,
      message: 'Could not estimate gas for multicall: execution reverted (0x5bf6f916). The transaction was not sent.',
      revertData: '0x5bf6f916',
    });
  });

  it('refuses as a 400, not a 503, when the wallet cannot pay the value and the fee', async () => {
    await expect(
      gasLimit(async () => {
        throw Object.assign(new Error('insufficient funds for intrinsic transaction cost'), {
          code: 'INSUFFICIENT_FUNDS',
          reason: 'insufficient funds for intrinsic transaction cost',
        });
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

// Ledger-signed calls, SDK multicalls and router calldata are estimated as raw transactions.
// A first approval writes a new allowance slot, which costs ~138k gas under EIP-8037 storage
// pricing: a fixed 100k limit reverts out of gas with the fee paid.
describe('Ethereum.txGasLimitWithMargin', () => {
  const tx = {
    from: '0x000000000000000000000000000000000000dEaD',
    to: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
    data: '0x87517c45',
  };

  it('estimates the transaction as sent from the wallet and lifts the limit past the floor', async () => {
    const estimateGas = jest.fn().mockResolvedValue(BigNumber.from(138226));
    const limit = await (Ethereum.prototype as any).txGasLimitWithMargin.call(
      { provider: { estimateGas } },
      'Permit2.approve',
      tx,
      100000,
    );

    expect(estimateGas).toHaveBeenCalledWith(tx);
    expect(limit).toBe(172782);
  });
});
