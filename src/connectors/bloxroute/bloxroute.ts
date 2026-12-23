import { httpErrors } from '../../services/error-handler';
import { createHttpClient, HttpClient, HttpClientError } from '../../services/http-client';
import { logger } from '../../services/logger';

import { BloxrouteConfig } from './bloxroute.config';

/**
 * Payer for a quote with no wallet behind it. The API has no quote-only endpoint: every
 * request builds a transaction, so it always needs one. This is Solana's incinerator
 * address, which nobody can sign for; the transaction built for it is discarded.
 */
const QUOTE_ONLY_PAYER = '1nc1nerator11111111111111111111111111111111';

/** The free tier allows about 5 requests/second per IP, and answers a 429 with Retry-After: 1. */
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_AFTER_SECONDS = 3;

/** Attempts to build a swap that still honours the quoted minimum while the price moves. */
const MAX_BUILD_ATTEMPTS = 3;

export interface BloxrouteRouteStep {
  platform: string;
  platformId: string;
  inputMint: string;
  inputAmount: number;
  outputMint: string;
  outputAmount: number;
  percent: number;
}

/** Response of GET /v1/swap. Amounts are raw (smallest-unit) JSON numbers. */
export interface BloxrouteSwapResponse {
  inputMint: string;
  inputAmount: number;
  outputMint: string;
  outputAmount: number;
  outputAmountMin: number;
  /** Percentage, NEGATIVE for a loss; null when the API has no reference price. */
  priceImpact: number | null;
  routeSteps: BloxrouteRouteStep[];
  /** Base64 unsigned version-1 transaction. */
  transaction: string;
}

export interface BloxrouteSwapParams {
  inputMint: string;
  outputMint: string;
  amountRaw: string;
  slippageBps: number;
}

export class Bloxroute {
  private static _instance: Bloxroute;
  public config: BloxrouteConfig.RootConfig;
  private httpClient: HttpClient;

  private constructor() {
    this.config = BloxrouteConfig.config;
    this.httpClient = createHttpClient({ baseURL: this.config.apiUrl, timeout: 30000 });
  }

  /** The API client. It holds no per-network state: the aggregator serves mainnet only. */
  public static getInstance(network: string): Bloxroute {
    if (!BloxrouteConfig.networks.includes(network)) {
      throw httpErrors.badRequest(
        `bloXroute does not support network '${network}'. Supported: ${BloxrouteConfig.networks.join(', ')}`,
      );
    }
    if (!Bloxroute._instance) {
      Bloxroute._instance = new Bloxroute();
    }
    return Bloxroute._instance;
  }

  /**
   * Prices an ExactIn swap; the API has no ExactOut mode.
   * @param payer Wallet the route is built for, when known
   */
  public async getQuote(params: BloxrouteSwapParams, payer: string = QUOTE_ONLY_PAYER): Promise<BloxrouteSwapResponse> {
    return this.requestSwap(params, payer);
  }

  /**
   * Builds the unsigned version-1 transaction, in wire format, for a swap that was quoted earlier.
   *
   * The API re-prices on every call and derives the on-chain minimum from the new price, so
   * applying the same slippage again would let the fill drop below the minimum the caller
   * was quoted. When the price has moved down, the slippage is tightened until the
   * transaction enforces at least `minAmountOut`; once the price itself is below it, the
   * swap is refused.
   */
  public async buildSwapTransaction(
    params: BloxrouteSwapParams,
    payer: string,
    minAmountOut: number,
  ): Promise<Uint8Array> {
    let slippageBps = params.slippageBps;
    for (let attempt = 0; attempt < MAX_BUILD_ATTEMPTS; attempt++) {
      const swap = await this.requestSwap({ ...params, slippageBps }, payer);
      if (swap.outputAmountMin >= minAmountOut) {
        return Uint8Array.from(Buffer.from(swap.transaction, 'base64'));
      }
      if (swap.outputAmount < minAmountOut) break;
      slippageBps = Math.floor((1 - minAmountOut / swap.outputAmount) * 10000);
      logger.info(`bloXroute price moved since the quote; tightening slippage to ${slippageBps} bps`);
    }
    throw httpErrors.slippageExceeded(
      'The price moved below the minimum output of this quote before it could be executed. Request a new quote.',
    );
  }

  private async requestSwap(params: BloxrouteSwapParams, payer: string): Promise<BloxrouteSwapResponse> {
    const { inputMint, outputMint, amountRaw, slippageBps } = params;
    logger.info(`bloXroute swap: ${inputMint} -> ${outputMint}, amountRaw=${amountRaw}, slippageBps=${slippageBps}`);

    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await this.httpClient.get<BloxrouteSwapResponse>('/v1/swap', {
          params: {
            inputMint,
            outputMint,
            amount: amountRaw,
            slippageBps,
            payer,
            // A positive fee makes the API count the priority fee field toward the size
            // limit; the real fee replaces it before signing.
            priorityFee: 1,
          },
        });
        if (!data?.transaction) {
          throw new Error('bloXroute API returned no transaction');
        }
        return data;
      } catch (error) {
        if (!(error instanceof HttpClientError)) throw error;
        const retryAfter = error.retryAfterSeconds ?? 1;
        if (error.isRateLimit && attempt < MAX_RATE_LIMIT_RETRIES && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
          logger.warn(`bloXroute rate limit hit, retrying in ${retryAfter}s`);
          await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
          continue;
        }
        throw this.toHttpError(error);
      }
    }
  }

  /** API errors are `{ code, message }`, where `code` is the stable part. */
  private toHttpError(error: HttpClientError): Error {
    const code = error.data?.code;
    const message = `bloXroute API error: ${error.data?.message ?? error.message}`;
    logger.error(`${message} (status ${error.status}, code ${code})`);
    switch (code) {
      case 'TOKEN_NOT_TRADABLE':
      case 'NO_ROUTE_FOUND':
      case 'ROUTE_EXCEEDS_LIMITS':
        return httpErrors.noRouteFound(message);
      case 'MISSING_PARAMETER':
      case 'INVALID_PARAMETER':
        return httpErrors.badRequest(message);
    }
    if (error.isRateLimit) return httpErrors.rateLimited(message);
    // Down, timing out or misbehaving: says nothing about whether the pair can be traded.
    return httpErrors.serviceUnavailable(message);
  }
}
