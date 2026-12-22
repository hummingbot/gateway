import { BigNumber, utils } from 'ethers';

import { Ethereum } from '../../chains/ethereum/ethereum';
import { HttpError, httpErrors } from '../../services/error-handler';
import { createHttpClient, HttpClient, HttpClientError } from '../../services/http-client';
import { logger } from '../../services/logger';

import { LcxLibertyConfig } from './lcx-liberty.config';

// LCX Liberty DEX aggregator API (https://dex.lcx.com/docs/api-overview)
export const LCX_LIBERTY_API_BASE = 'https://swap-api.lcx.com';

// Liberty rejects slippage above 2000 bps (20%).
export const MAX_SLIPPAGE_BPS = 2000;

/** POST /v1/quote, as the connector sends it: a same-chain, exact-input quote. */
export interface LcxLibertyQuoteParams {
  tokenIn: string;
  tokenOut: string;
  /** Base units of tokenIn, as an integer string */
  amountIn: string;
  slippageBps: number;
}

/** The fields of a Liberty quote the connector reads. Amounts are base-unit strings. */
export interface LcxLibertyQuote {
  quoteId: string;
  chainId: number;
  input: { token: string; amount: string; decimals?: number | null };
  output: { token: string; amount: string; minimumAmount: string; decimals?: number | null };
  /** Percent of input value lost (e.g. 0.185 = 0.185%). Null when a side cannot be priced. */
  priceImpactPct: number | null;
  gasEstimateWei: string | null;
  blockNumber: number;
  createdAt: number;
  /** Unix seconds; a quoteId is buildable for 120 s */
  expiresAt: number;
  slippageBps: number;
  venues: string[];
  /** The router to approve; checked against the pinned router before it is used */
  spender: string | null;
  stale: boolean;
  nativeIn: boolean;
  nativeOut: boolean;
  [key: string]: any;
}

/** POST /v1/build response */
export interface LcxLibertyBuild {
  routerDeployed: boolean;
  swap: {
    to: string;
    data: string;
    /** Wei; non-zero only when the native coin goes in */
    value: string;
    chainId: number;
    gas?: string | number | null;
  };
  minAmountOut: string;
  amountOut: string;
  deadline: string;
  [key: string]: any;
}

interface LibertyEnvelope<T> {
  success: boolean;
  data?: T;
  code?: string;
  error?: string;
  message?: string;
}

// Liberty error codes (https://dex.lcx.com/docs/errors) mapped to Gateway's error classes,
// so a caller can tell "no route" and "slow down" apart from a Gateway fault.
const NO_ROUTE_CODES = new Set(['no_route', 'insufficient_liquidity', 'impact_too_high', 'route_not_executable']);
const RATE_LIMIT_CODES = new Set(['RATE_LIMITED', 'QUOTA_EXCEEDED', 'TEMPORARILY_BLOCKED']);
const UNAVAILABLE_CODES = new Set([
  'AUTH_UNAVAILABLE',
  'store_unavailable',
  'quote_unavailable',
  'router_not_deployed',
  'pricing_unreliable',
]);
const sameAddress = (a: string | null | undefined, b: string): boolean => {
  if (!a) return false;
  try {
    return utils.getAddress(a) === utils.getAddress(b);
  } catch {
    return false;
  }
};

const AUTH_CODES = new Set(['INVALID_API_KEY', 'API_KEY_REQUIRED', 'ORIGIN_NOT_ALLOWED', 'IP_NOT_ALLOWED']);

export function libertyError(status: number | undefined, body: any): HttpError {
  const code: string | undefined = body?.code ?? body?.error;
  const message: string = body?.message ?? (typeof body === 'string' ? body : JSON.stringify(body ?? {}));
  const text = `LCX Liberty DEX API error${code ? ` (${code})` : ''}: ${message}`;

  if (code && AUTH_CODES.has(code)) {
    return httpErrors.badRequest(`${text}. Check lcx-liberty.apiKey in conf/connectors/lcx-liberty.yml`);
  }
  if ((code && RATE_LIMIT_CODES.has(code)) || status === 429) return httpErrors.rateLimited(text);
  if (code && NO_ROUTE_CODES.has(code)) return httpErrors.noRouteFound(text);
  if (code === 'price_moved') return httpErrors.slippageExceeded(text);
  if ((code && UNAVAILABLE_CODES.has(code)) || (status !== undefined && status >= 500)) {
    return httpErrors.serviceUnavailable(text);
  }
  return httpErrors.badRequest(text);
}

export class LcxLiberty {
  private static instances: Map<string, LcxLiberty> = new Map();
  private client: HttpClient;

  private constructor(
    public readonly network: string,
    public readonly chainId: number,
    /** Liberty's router on this network, pinned in config rather than taken from the API */
    public readonly router: string,
  ) {
    const apiKey = LcxLibertyConfig.config.apiKey;
    if (!apiKey) {
      // A configuration gap, not a Gateway fault: report it as a 400 rather than a 500.
      throw httpErrors.badRequest(
        'LCX Liberty DEX API key not configured. Set lcx-liberty.apiKey in conf/connectors/lcx-liberty.yml ' +
          '(get a free key at https://dex.lcx.com/dashboard).',
      );
    }

    this.client = createHttpClient({
      baseURL: LCX_LIBERTY_API_BASE,
      timeout: LcxLibertyConfig.config.requestTimeout || 30000,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
  }

  public static async getInstance(network: string): Promise<LcxLiberty> {
    if (!LcxLiberty.instances.has(network)) {
      const chainId = LcxLibertyConfig.chainIds[network];
      if (chainId === undefined) {
        throw httpErrors.badRequest(
          `LCX Liberty DEX does not support network ${network}. Supported: ${Object.keys(LcxLibertyConfig.chainIds).join(', ')}`,
        );
      }
      // The chain ID Gateway is configured with must be the one Liberty is asked to route on.
      const ethereum = await Ethereum.getInstance(network);
      if (ethereum.chainId !== chainId) {
        throw httpErrors.badRequest(
          `Network ${network} is configured with chain ID ${ethereum.chainId}, but LCX Liberty DEX serves it as ${chainId}`,
        );
      }
      const router = LcxLibertyConfig.routers[network];
      if (!router) {
        throw httpErrors.badRequest(`LCX Liberty DEX has no pinned router address for network ${network}`);
      }
      LcxLiberty.instances.set(network, new LcxLiberty(network, chainId, router));
    }
    return LcxLiberty.instances.get(network)!;
  }

  /** Slippage as Liberty's basis points, rejecting what the API would refuse. */
  public static slippageBps(slippagePct: number): number {
    const bps = Math.round(slippagePct * 100);
    if (!Number.isFinite(bps) || bps < 0 || bps > MAX_SLIPPAGE_BPS) {
      throw httpErrors.badRequest(`slippagePct must be between 0 and ${MAX_SLIPPAGE_BPS / 100} for LCX Liberty DEX`);
    }
    return bps;
  }

  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    let envelope: LibertyEnvelope<T>;
    try {
      const response = await this.client.post<LibertyEnvelope<T>>(path, body);
      envelope = response.data;
    } catch (error) {
      if (error instanceof HttpClientError && error.status === undefined) {
        // Timeout or network failure: nothing reached or came back from Liberty.
        throw httpErrors.serviceUnavailable(`LCX Liberty DEX unreachable: ${error.message}`);
      }
      if (error instanceof HttpClientError) {
        logger.error(`LCX Liberty DEX ${path} failed (${error.status}): ${JSON.stringify(error.data)}`);
        throw libertyError(error.status, error.data);
      }
      throw error;
    }
    if (!envelope?.success || envelope.data === undefined) {
      throw libertyError(undefined, envelope);
    }
    return envelope.data;
  }

  /** POST /v1/quote: best exact-input route. Read-only; nothing is built or sent. */
  public async getQuote(params: LcxLibertyQuoteParams): Promise<LcxLibertyQuote> {
    logger.info(
      `LCX Liberty quote on chain ${this.chainId}: ${params.amountIn} ${params.tokenIn} -> ${params.tokenOut} (${params.slippageBps} bps)`,
    );
    const data = await this.post<{ quote: LcxLibertyQuote }>('/v1/quote', {
      chainId: this.chainId,
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      amountIn: params.amountIn,
      slippageBps: params.slippageBps,
    });
    const quote = data?.quote;
    if (!quote?.quoteId) {
      throw httpErrors.serviceUnavailable('LCX Liberty DEX returned a quote without a quoteId');
    }
    // Nothing in the quote is taken on trust: it must be for the chain, tokens and router asked for.
    if (quote.chainId !== this.chainId) {
      throw httpErrors.serviceUnavailable(
        `LCX Liberty DEX returned a quote for chain ${quote.chainId}, not ${this.chainId}`,
      );
    }
    if (!sameAddress(quote.input?.token, params.tokenIn) || !sameAddress(quote.output?.token, params.tokenOut)) {
      throw httpErrors.serviceUnavailable('LCX Liberty DEX returned a quote for different tokens than requested');
    }
    // Gateway quotes ERC-20 tokens from its token list only, so native-coin legs are never asked for.
    if (quote.nativeIn || quote.nativeOut) {
      throw httpErrors.serviceUnavailable('LCX Liberty DEX returned a native-coin quote for an ERC-20 swap');
    }
    if (!sameAddress(quote.spender, this.router)) {
      throw httpErrors.serviceUnavailable(
        `LCX Liberty DEX named spender ${quote.spender}, not its router ${this.router} on ${this.network}`,
      );
    }
    return quote;
  }

  /**
   * POST /v1/build: calldata for a quote already held. The minimum output is derived from
   * the quote the caller was shown, not from a fresh price, and the output goes to `recipient`.
   */
  public async buildSwap(quoteId: string, recipient: string, deadlineSecs: number): Promise<LcxLibertyBuild> {
    logger.info(`LCX Liberty build for quote ${quoteId}, recipient ${recipient}`);
    const build = await this.post<LcxLibertyBuild>('/v1/build', { quoteId, recipient, deadlineSecs });
    if (!build?.routerDeployed) {
      throw httpErrors.serviceUnavailable(`LCX Liberty DEX has no router deployed on chain ${this.chainId}`);
    }
    if (!build.swap?.to || !build.swap?.data) {
      throw httpErrors.serviceUnavailable('LCX Liberty DEX build response did not include a transaction');
    }
    // The wallet signs this transaction, so it may only go to the pinned router, on this chain,
    // and carry no native coin (every input Gateway quotes is an ERC-20 pulled by allowance).
    if (!sameAddress(build.swap.to, this.router)) {
      throw httpErrors.internalServerError(
        `LCX Liberty DEX built a transaction to ${build.swap.to}, not its router ${this.router}; refusing to send it`,
      );
    }
    if (build.swap.chainId !== undefined && Number(build.swap.chainId) !== this.chainId) {
      throw httpErrors.internalServerError(
        `LCX Liberty DEX built a transaction for chain ${build.swap.chainId}, not ${this.chainId}; refusing to send it`,
      );
    }
    let value;
    try {
      value = BigNumber.from(build.swap.value || '0');
    } catch {
      throw httpErrors.internalServerError(
        `LCX Liberty DEX built a transaction with an invalid value ${build.swap.value}`,
      );
    }
    if (!value.isZero()) {
      throw httpErrors.internalServerError(
        `LCX Liberty DEX built a transaction sending ${value.toString()} wei of native coin for an ERC-20 swap; refusing to send it`,
      );
    }
    return build;
  }
}
