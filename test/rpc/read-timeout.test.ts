import { providers } from 'ethers';

import {
  READ_TIMEOUT_MS,
  createRateLimitAwareEthereumProvider,
  isReadTimeoutError,
  readTimeoutError,
  withReadTimeout,
} from '../../src/rpc/rpc-connection-interceptor';

/**
 * A read RPC has to fail, not hang.
 *
 * `rateLimitAwareConnection` leaves `ConnectionInfo.timeout` unset, so ethers'
 * `_fetchData` applies its own two-minute default. A public node that accepts the
 * connection and then stalls therefore holds a caller's read for up to 120s — longer
 * than the budget a trading client puts around it. That client then reports "no
 * response" from a read that never had a deadline, which is how a routine RPC stall
 * became a HALT of a live LP position (hummingbot LP controller, 2026-12-19).
 *
 * These tests pin the transport half of the fix: reads are raced against
 * READ_TIMEOUT_MS, writes are not, and the 429 retry layer keeps working inside it.
 */

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
const ADDRESS = '0x0000000000000000000000000000000000000000';

describe('read RPC deadline', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('is below the budget a client puts around a read, and above healthy latency', () => {
    expect(READ_TIMEOUT_MS).toBeLessThan(60000);
    expect(READ_TIMEOUT_MS).toBeGreaterThanOrEqual(10000);
  });

  it('rejects a stalled read instead of leaving it pending', async () => {
    const stub = { getBalance: jest.fn(() => never<string>()) };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const read = wrapped.getBalance(ADDRESS);
    const assertion = expect(read).rejects.toMatchObject({
      name: 'RpcReadTimeoutError',
      code: 'TIMEOUT',
      rpcMethod: 'getBalance',
    });

    await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await assertion;
  });

  it('does not treat a stalled read as a rate limit to retry', async () => {
    const stub = { getBalance: jest.fn(() => never<string>()) };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const read = wrapped.getBalance(ADDRESS);
    const assertion = expect(read).rejects.toMatchObject({ name: 'RpcReadTimeoutError' });

    await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await assertion;
    // One attempt: a timeout says the node is unresponsive, not throttled, and a
    // retry inside the same call would only multiply the caller's wait.
    expect(stub.getBalance).toHaveBeenCalledTimes(1);
  });

  it('covers eth_call, which is where CLMM reads go', async () => {
    const stub = { call: jest.fn(() => never<string>()) };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const read = wrapped.call({ to: ADDRESS });
    const assertion = expect(read).rejects.toMatchObject({
      name: 'RpcReadTimeoutError',
      rpcMethod: 'call',
    });

    await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await assertion;
  });

  it('leaves a read that answers in time untouched', async () => {
    const stub = { call: jest.fn(async () => '0x01') };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    await expect(wrapped.call({ to: ADDRESS })).resolves.toBe('0x01');
  });

  it('never races a write: a stalled broadcast may still land', async () => {
    let resolveTx: (value: { hash: string }) => void = () => undefined;
    const pending = new Promise<{ hash: string }>((resolve) => {
      resolveTx = resolve;
    });
    const stub = { sendTransaction: jest.fn(() => pending) };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const sent = wrapped.sendTransaction('0xdeadbeef');
    await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS * 3);
    resolveTx({ hash: '0xhash' });

    await expect(sent).resolves.toEqual({ hash: '0xhash' });
  });

  it('keeps the 429 retry working inside the deadline', async () => {
    const throttled = Object.assign(new Error('429 Too Many Requests'), { statusCode: 429 });
    const stub = {
      getBalance: jest.fn().mockRejectedValueOnce(throttled).mockResolvedValueOnce('0xok'),
    };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const read = wrapped.getBalance(ADDRESS);
    const assertion = expect(read).resolves.toBe('0xok');

    // Past the backoff, still short of the timeout.
    await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1000);
    await assertion;
    expect(stub.getBalance).toHaveBeenCalledTimes(2);
  });

  // A deadline that restarts on every attempt is not a deadline. Before this, four
  // slow 429s each got a fresh 20s and the caller waited ~79s — past its own budget.
  it('bounds the whole read, retries and backoff included', async () => {
    const throttled = Object.assign(new Error('429 Too Many Requests'), { statusCode: 429 });
    const stub = {
      getBalance: jest.fn(
        () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(throttled), READ_TIMEOUT_MS - 1_000);
          }),
      ),
    };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const startedAt = Date.now();
    let elapsedMs = 0;
    const read = wrapped.getBalance(ADDRESS).catch((error: unknown) => {
      elapsedMs = Date.now() - startedAt;
      throw error;
    });
    const assertion = expect(read).rejects.toMatchObject({ name: 'RpcReadTimeoutError' });

    await jest.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 30_000);
    await assertion;

    // Four attempts of ~19s each would be ~79s; one budget is one READ_TIMEOUT_MS.
    expect(elapsedMs).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThanOrEqual(READ_TIMEOUT_MS);
    // The second attempt only had the leftover second, so it is not a full retry cycle.
    expect(stub.getBalance).toHaveBeenCalledTimes(2);
  });

  // The budget check has to come before the provider call, not after it. If the
  // backoff timer wakes late — a blocked event loop is enough — the next attempt finds
  // the budget already spent. Checking the clock after starting the call throws away a
  // promise that still rejects later, with no handler: an unhandled rejection, which
  // Node 22 turns into a fatal error. A refused retry must not be started at all.
  it('refuses a retry it has no budget left to wait for, without calling the node', async () => {
    const throttled = Object.assign(new Error('429 Too Many Requests'), { statusCode: 429 });
    const stub = { getBalance: jest.fn().mockRejectedValue(throttled) };
    const wrapped = createRateLimitAwareEthereumProvider(stub as unknown as providers.BaseProvider, 'https://node');

    const read = wrapped.getBalance(ADDRESS);
    const assertion = expect(read).rejects.toMatchObject({ name: 'RpcReadTimeoutError' });

    // Let the 429 land and the backoff start, then jump the clock past the deadline the
    // way a late timer would, and let the backoff fire.
    await jest.advanceTimersByTimeAsync(300);
    jest.setSystemTime(Date.now() + READ_TIMEOUT_MS);
    await jest.advanceTimersByTimeAsync(1_000);
    await assertion;

    // One call: the second attempt was refused before it reached the provider.
    expect(stub.getBalance).toHaveBeenCalledTimes(1);
  });

  it('recognises its own timeout after something in between re-wraps it', () => {
    expect(isReadTimeoutError(readTimeoutError('eth_call', READ_TIMEOUT_MS))).toBe(true);
    expect(isReadTimeoutError({ error: readTimeoutError('getTransactionReceipt', READ_TIMEOUT_MS) })).toBe(true);
    expect(
      isReadTimeoutError(
        new Error('could not detect network: RPC read timeout: getTransactionReceipt did not answer within 20000ms'),
      ),
    ).toBe(true);
    expect(isReadTimeoutError(Object.assign(new Error('429'), { statusCode: 429 }))).toBe(false);
    expect(isReadTimeoutError(undefined)).toBe(false);
  });

  it('reports which method and how long, so the stall is diagnosable', async () => {
    const read = withReadTimeout(never<string>(), 'eth_getLogs', 50);
    const assertion = expect(read).rejects.toMatchObject({
      name: 'RpcReadTimeoutError',
      message: 'RPC read timeout: eth_getLogs did not answer within 50ms',
    });

    await jest.advanceTimersByTimeAsync(50);
    await assertion;
  });
});
