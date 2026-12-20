/**
 * Generic RPC connection interceptor for rate limit detection
 * Works with both Solana (@solana/web3.js Connection) and Ethereum (ethers Provider)
 */

import { Connection } from '@solana/web3.js';
import { providers, utils } from 'ethers';

import { logger, redactUrl } from '../services/logger';

// Read RPC retry policy, applied to both chains. This Proxy is the single
// retry layer: ethers and web3.js built-in 429 retries are disabled, so use
// bounded exponential backoff with jitter. Writes are never retried.
const READ_RETRY_ATTEMPTS = 3;
const READ_RETRY_BASE_DELAY_MS = 500;
const READ_RETRY_MAX_DELAY_MS = 5000;
const READ_RETRY_JITTER = 0.2;

/**
 * Deadline for a single read RPC request, applied by the Ethereum Proxy below.
 *
 * A read has no side effects, so a stalled node must surface as an error the caller
 * can act on — skip this round, retry on the next tick — rather than as a request
 * that hangs. Without this, a read has no deadline at all: `rateLimitAwareConnection`
 * leaves `ConnectionInfo.timeout` unset, so ethers' `_fetchData` falls back to its own
 * two-minute default. Two minutes outlives most clients' budget for a read, and the
 * failure it produces is a client-side "missing response", not an RPC error the
 * caller can classify.
 *
 * Writes are deliberately not raced (see the Proxy below): a timeout on a broadcast
 * leaves the transaction's fate unknown, and what to do about that is the caller's
 * decision, not a transport concern.
 *
 * 20s sits well above a healthy read (1-2s on a public BSC node, ~5s for a CLMM
 * positions read) and well below the 60s budgets clients typically put around one.
 */
export const READ_TIMEOUT_MS = 20000;

/**
 * Connection settings for an ethers HTTP provider that the retry Proxy below can
 * actually act on.
 *
 * `throttleLimit: 1` alone is not enough, and is in fact the reason 429s went
 * unretried. In ethers' `_fetchData`, an HTTP 429 sets `tryAgain` and re-enters the
 * fetch loop, whose bound is `throttleLimit`; at 1 the loop exits immediately and the
 * request ends at the final `throwError("failed response", ...)`, which carries only
 * `requestBody`, `requestMethod` and `url`. The status, headers and body — every trace
 * that this was a rate limit — are dropped, so nothing reaches `is429Error` to match on.
 * Measured against a node rate-limiting at 125 requests/second, 174 of 401 concurrent
 * `eth_call`s failed and `is429Error` recognised none of them.
 *
 * `throttleCallback` is consulted before that retry: returning false clears `tryAgain`,
 * so the 429 leaves through the non-2xx path instead and throws `"bad response"` with
 * `status: 429` intact. Same effect — ethers still does not retry — but the error stays
 * diagnosable. On the same test, all 160 failures were recognised.
 */
export function rateLimitAwareConnection(url: string): utils.ConnectionInfo {
  return {
    url,
    // Keep ethers from retrying, so the Proxy below is the single retry layer...
    throttleLimit: 1,
    // ...without letting it discard the evidence that a retry was warranted.
    throttleCallback: async () => false,
  };
}

/**
 * `429` where a message means the HTTP status: leading it ("429 Too Many Requests"), or named
 * as a status ("status=429", "status code 429", "HTTP 429"). Not the digits anywhere: an
 * error message carries whatever the node or the program said. A refused Solana send quotes
 * the program logs ("insufficient lamports 135904296", "consumed 429 of 200000 compute
 * units"), and an ethers error quotes the calldata, the addresses and the request body with
 * its JSON-RPC id. Matching those reported a transaction the chain had refused as a throttled
 * RPC.
 */
const STATUS_429 = /^\s*429\b|\b(?:status(?:\s*code)?|http(?:\s+error)?)\s*[=:]?\s*429\b/i;

/**
 * Detect if an error is a 429 rate limit error
 */
function is429Error(error: any): boolean {
  if (!error) return false;

  const errorStr = JSON.stringify(error);

  // Check various ways 429 might appear in RPC errors
  return (
    STATUS_429.test(error?.message ?? '') ||
    error?.message?.toLowerCase().includes('too many requests') ||
    error?.message?.toLowerCase().includes('rate limit') ||
    error?.code === 429 ||
    error?.status === 429 ||
    error?.response?.status === 429 ||
    errorStr.includes('"code": 429') ||
    errorStr.includes('"code":429') ||
    errorStr.includes('"status": 429') ||
    errorStr.includes('"status":429')
  );
}

function isRetryableReadMethod(prop: string | symbol): boolean {
  return typeof prop === 'string' && (prop.startsWith('get') || prop === 'call');
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return typeof (value as any)?.then === 'function';
}

export function readTimeoutError(method: string, timeoutMs: number): Error {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const error: any = new Error(`RPC read timeout: ${method} did not answer within ${timeoutMs}ms`);
  error.name = 'RpcReadTimeoutError';
  error.code = 'TIMEOUT';
  error.rpcMethod = method;
  return error;
}

/**
 * True for the error above, including when something in between (ethers' `wait()`,
 * a retry wrapper) re-wrapped it and kept only the message.
 *
 * Callers use this to tell "the node stopped answering" from "the transaction is
 * gone". That distinction is what decides whether the hash of a broadcast
 * transaction survives the timeout.
 */
export function isReadTimeoutError(error: unknown): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const err = error as any;
  if (!err) return false;
  if (err.name === 'RpcReadTimeoutError') return true;
  if (err.error?.name === 'RpcReadTimeoutError') return true;
  return typeof err.message === 'string' && err.message.includes('RPC read timeout');
}

/**
 * Reject a read that has not settled within `timeoutMs`.
 *
 * The underlying request is left running (the provider will abort it on its own
 * two-minute deadline); only the caller is released, which is the point: the caller
 * can retry, whereas it cannot tell a stalled node from a busy one.
 *
 * `budgetMs` is what the error reports, for callers working against a larger budget
 * that are only giving this attempt the time they have left.
 */
export function withReadTimeout<T>(
  promise: PromiseLike<T>,
  method: string,
  timeoutMs: number = READ_TIMEOUT_MS,
  budgetMs: number = timeoutMs,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timer = null;
      reject(readTimeoutError(method, budgetMs));
    }, timeoutMs);
    // Never hold the process open just for a read deadline.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handle = timer as any;
    if (handle && typeof handle.unref === 'function') handle.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  }) as Promise<T>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getReadRetryDelayMs(attempt: number): number {
  const delay = Math.min(READ_RETRY_BASE_DELAY_MS * 2 ** attempt, READ_RETRY_MAX_DELAY_MS);
  const jitter = delay * READ_RETRY_JITTER * (Math.random() * 2 - 1);
  return Math.round(delay + jitter);
}

/**
 * Create error message based on chain type
 */
function createRateLimitErrorMessage(rpcUrl: string, chainType: 'solana' | 'ethereum'): string {
  const redactedUrl = redactUrl(rpcUrl);

  if (chainType === 'solana') {
    return (
      `Solana RPC rate limit exceeded. Your current RPC endpoint (${redactedUrl}) has reached its rate limit. ` +
      `To fix: Add an RPC provider API key to conf/apiKeys.yml and set 'rpcProvider' in conf/chains/solana.yml`
    );
  } else {
    // Ethereum
    return (
      `Ethereum RPC rate limit exceeded. Your current RPC endpoint (${redactedUrl}) has reached its rate limit. ` +
      `To fix: Add an RPC provider API key to conf/apiKeys.yml and set 'rpcProvider' in conf/chains/ethereum.yml`
    );
  }
}

function createRateLimitError(rpcUrl: string, chainType: 'solana' | 'ethereum'): Error {
  const rateLimitError: any = new Error(createRateLimitErrorMessage(rpcUrl, chainType));
  rateLimitError.statusCode = 429;
  rateLimitError.name = 'TooManyRequestsError';
  return rateLimitError;
}

/**
 * Create a rate-limit aware Solana Connection using Proxy pattern
 *
 * @param connection - The Solana Connection instance to wrap
 * @param rpcUrl - The RPC URL for error messages
 * @returns Proxied Connection that throws errors with statusCode 429 on rate limits
 */
export function createRateLimitAwareSolanaConnection(connection: Connection, rpcUrl: string): Connection {
  return new Proxy(connection, {
    get(target: Connection, prop: string | symbol): any {
      const value = target[prop as keyof Connection];

      // Only intercept methods
      if (typeof value !== 'function') {
        return value;
      }

      // Return wrapped async function that catches 429 errors
      return async function (this: Connection, ...args: any[]) {
        const maxAttempts = isRetryableReadMethod(prop) ? READ_RETRY_ATTEMPTS + 1 : 1;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return
            return await (value as (...args: any[]) => any).apply(target, args);
          } catch (error: any) {
            if (typeof error?.message === 'string') {
              error.message = redactUrl(error.message);
            }
            if (!is429Error(error)) {
              throw error;
            }

            const redactedUrl = redactUrl(rpcUrl);
            if (attempt < maxAttempts - 1) {
              const delayMs = getReadRetryDelayMs(attempt);
              logger.warn(
                `Solana RPC rate limit exceeded: ${redactedUrl}, method: ${String(prop)}. ` +
                  `Retrying in ${delayMs}ms (${attempt + 1}/${READ_RETRY_ATTEMPTS})`,
              );
              await sleep(delayMs);
              continue;
            }

            logger.error(`⚠️  Solana RPC rate limit exceeded: ${redactedUrl}, method: ${String(prop)}`);
            logger.error(`Original error: ${error.message}`);
            throw createRateLimitError(rpcUrl, 'solana');
          }
        }
      };
    },
  });
}

/**
 * Create a rate-limit aware Ethereum Provider using Proxy pattern
 *
 * @param provider - The ethers Provider instance to wrap
 * @param rpcUrl - The RPC URL for error messages
 * @returns Proxied Provider that throws errors with statusCode 429 on rate limits
 */
export function createRateLimitAwareEthereumProvider<T extends providers.BaseProvider>(provider: T, rpcUrl: string): T {
  return new Proxy(provider, {
    get(target: T, prop: string | symbol): any {
      const value = target[prop as keyof T];

      // Only intercept methods
      if (typeof value !== 'function') {
        return value;
      }

      // Return wrapped async function that retries read 429s, then normalizes.
      // This is the single retry layer for Ethereum reads: the underlying provider
      // is built by rateLimitAwareConnection so ethers does NOT retry 429s itself,
      // avoiding a compounding retry. This also covers rate limits returned as a
      // JSON-RPC error body (HTTP 200), which ethers' own throttle would ignore.
      return async function (this: T, ...args: any[]) {
        const isRead = isRetryableReadMethod(prop);
        const maxAttempts = isRead ? READ_RETRY_ATTEMPTS + 1 : 1;
        // One deadline for the whole call, retries and their backoff included.
        // A per-attempt deadline is not a deadline, it is a multiplier: three slow
        // 429s would each get a fresh 20s and the caller would wait four times over.
        const deadline = isRead ? Date.now() + READ_TIMEOUT_MS : 0;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            // Reads get a deadline; writes do not. A read that stalls is retried on
            // the caller's next tick, so failing it early loses nothing. A write that
            // stalls may still have reached the chain, so this layer hands the caller
            // the real error instead of inventing a "timeout" verdict.
            //
            // The budget is checked *before* the provider is called, never after a
            // call has already been made: a read started on a spent budget has to be
            // discarded, and its promise would then reject with nobody listening.
            // Node 22 treats that unhandled rejection as fatal, so a retry refused a
            // millisecond earlier must not leave one behind.
            const remainingMs = isRead ? deadline - Date.now() : Number.POSITIVE_INFINITY;
            if (isRead && remainingMs <= 0) {
              throw readTimeoutError(String(prop), READ_TIMEOUT_MS);
            }

            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            const result = (value as (...args: any[]) => any).apply(target, args);
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return
            if (isRead && isPromiseLike(result)) {
              return await withReadTimeout(result as PromiseLike<unknown>, String(prop), remainingMs, READ_TIMEOUT_MS);
            }
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return
            return await result;
          } catch (error: any) {
            if (typeof error?.message === 'string') {
              error.message = redactUrl(error.message);
            }
            if (!is429Error(error)) {
              throw error;
            }

            const redactedUrl = redactUrl(rpcUrl);
            const delayMs = getReadRetryDelayMs(attempt);
            const remainingMs = deadline - Date.now();
            // Only retry if the backoff plus the next attempt still fit the budget.
            if (attempt < maxAttempts - 1 && remainingMs > delayMs) {
              logger.warn(
                `Ethereum RPC rate limit exceeded: ${redactedUrl}, method: ${String(prop)}. ` +
                  `Retrying in ${delayMs}ms (${attempt + 1}/${READ_RETRY_ATTEMPTS})`,
              );
              await sleep(delayMs);
              continue;
            }

            logger.error(`⚠️  Ethereum RPC rate limit exceeded: ${redactedUrl}, method: ${String(prop)}`);
            logger.error(`Original error: ${error.message}`);
            throw createRateLimitError(rpcUrl, 'ethereum');
          }
        }
      };
    },
  }) as T;
}
