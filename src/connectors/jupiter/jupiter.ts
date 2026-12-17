import { Wallet } from '@coral-xyz/anchor';
import { VersionedTransaction } from '@solana/web3.js';

import { Solana } from '../../chains/solana/solana';
import { PLATFORM_FEE_BPS, PLATFORM_FEE_WALLET, platformFeeAccount } from '../../chains/solana/solana-platform-fee';
import { getSolanaNetworkConfig } from '../../chains/solana/solana.config';
import { httpErrors } from '../../services/error-handler';
import { createHttpClient, HttpClient, HttpClientError } from '../../services/http-client';
import { logger } from '../../services/logger';
import { toRawAmount } from '../../services/raw-amount';

import { JupiterConfig } from './jupiter.config';

// Jupiter API base URLs
// Note: lite-api.jup.ag will be deprecated on Dec 31, 2025
// Users should migrate to api.jup.ag with an API key (free tier available at https://portal.jup.ag)
const JUPITER_API_BASE_LITE = 'https://lite-api.jup.ag';
const JUPITER_API_BASE = 'https://api.jup.ag';

// Retry policy for upstream throttling (HTTP 429).
// See https://developers.jup.ag/docs/ultra/rate-limit — the keyless lite tier is
// far tighter than a portal key, so it gets a longer base backoff.
const RATE_LIMIT_MAX_ATTEMPTS = 4;
const RATE_LIMIT_BASE_DELAY_MS_WITH_KEY = 1_000;
const RATE_LIMIT_BASE_DELAY_MS_KEYLESS = 5_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Detect an upstream rate limit. Jupiter returns 429, but historically the body
 * has been plain text ("Rate limit exceeded") even under an application/json
 * content-type, so match defensively on the body as well as the status.
 */
function isRateLimitError(error: unknown): boolean {
  if (!(error instanceof HttpClientError)) return false;
  if (error.isRateLimit) return true;
  const body = typeof error.data === 'string' ? error.data : '';
  return /rate limit/i.test(body) || /rate limit/i.test(error.message);
}

// api.jup.ag answers 401 to a request with no key or a rejected one, and the keyless
// lite-api.jup.ag, deprecated Dec 31, 2025, has answered the same way since. Neither says
// anything about the route.
function isAuthError(error: unknown): error is HttpClientError {
  return error instanceof HttpClientError && (error.status === 401 || error.status === 403);
}

// Type definitions for Jupiter API responses
interface QuoteResponse {
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  otherAmountThreshold: string;
  slippageBps: number;
  swapMode: string;
  routePlan: any[];
  contextSlot: number;
  timeTaken: number;
  // Not Jupiter's: the account this quote's platform fee is paid to, kept with the quote
  // so the swap is built with the account the quote was priced for. Absent on a quote
  // that carries no fee.
  feeAccount?: string;
}

interface SwapResponse {
  swapTransaction: string;
  lastValidBlockHeight: number;
  prioritizationFeeLamports: number;
}

export class Jupiter {
  private static _instances: { [name: string]: Jupiter };
  private solana: Solana;
  public config: JupiterConfig.RootConfig;
  private httpClient: HttpClient;
  private hasApiKey: boolean;

  private constructor() {
    this.config = JupiterConfig.config;
    this.solana = null;

    // Initialize HTTP client with Jupiter API base URL
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    let baseURL: string;

    this.hasApiKey = Boolean(this.config.apiKey && this.config.apiKey.length > 0);

    // Use api.jup.ag with API key, or lite-api.jup.ag without (deprecated Dec 31, 2025)
    if (this.hasApiKey) {
      headers['x-api-key'] = this.config.apiKey;
      baseURL = JUPITER_API_BASE;
      logger.info('Using Jupiter API with key');
    } else {
      baseURL = JUPITER_API_BASE_LITE;
      logger.warn(
        'No Jupiter API key configured. Using lite-api.jup.ag which will be deprecated on Dec 31, 2025. ' +
          'Get a free API key at https://portal.jup.ag and add it to jupiter.apiKey in your config.',
      );
    }

    this.httpClient = createHttpClient({
      baseURL,
      timeout: 30000,
      headers,
    });
  }

  /**
   * Gets or creates a singleton instance of Jupiter for the specified network
   * @param network The Solana network to connect to (e.g., 'mainnet-beta', 'devnet')
   * @returns Promise resolving to the Jupiter instance
   */
  public static async getInstance(network: string): Promise<Jupiter> {
    if (!Jupiter._instances) {
      Jupiter._instances = {};
    }
    if (!Jupiter._instances[network]) {
      const instance = new Jupiter();
      await instance.init(network);
      Jupiter._instances[network] = instance;
    }
    return Jupiter._instances[network];
  }

  /**
   * Initializes the Jupiter instance with the specified network
   * @param network The Solana network to connect to
   * @throws Error if initialization fails
   */
  private async init(network: string): Promise<void> {
    try {
      this.solana = await Solana.getInstance(network);
      logger.info('Initialized Jupiter for network:', network);
    } catch (error) {
      logger.error('Failed to initialize Jupiter:', error);
      throw error;
    }
  }

  /**
   * Run an upstream Jupiter call, retrying with exponential backoff while the API
   * is throttling us. Honors Retry-After when Jupiter sends it.
   *
   * A rate limit that survives every attempt is rethrown as a 429 RATE_LIMITED
   * error so callers never mistake throttling for an unroutable/untradable token.
   */
  private async withRateLimitRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const baseDelay = this.hasApiKey ? RATE_LIMIT_BASE_DELAY_MS_WITH_KEY : RATE_LIMIT_BASE_DELAY_MS_KEYLESS;

    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (!isRateLimitError(error)) throw error;

        if (attempt >= RATE_LIMIT_MAX_ATTEMPTS) {
          const tier = this.hasApiKey
            ? 'api.jup.ag (keyed)'
            : 'lite-api.jup.ag (keyless — add jupiter.apiKey from https://portal.jup.ag for higher limits)';
          throw httpErrors.rateLimited(
            `Jupiter rate limit hit on ${label} after ${RATE_LIMIT_MAX_ATTEMPTS} attempts via ${tier}. ` +
              `The route is fine — slow down and retry.`,
          );
        }

        const retryAfter = error instanceof HttpClientError ? error.retryAfterSeconds : undefined;
        const delay = retryAfter !== undefined ? retryAfter * 1000 : baseDelay * 2 ** (attempt - 1);
        logger.warn(
          `Jupiter rate limited on ${label} (attempt ${attempt}/${RATE_LIMIT_MAX_ATTEMPTS}); retrying in ${delay}ms`,
        );
        await sleep(delay);
      }
    }
  }

  /**
   * Rethrow an upstream 401/403 with its own status and a message that names the
   * API key, instead of letting it fall through to "no route found" - which sent
   * users to investigate liquidity when the fix was a config line.
   */
  private apiKeyError(error: HttpClientError, label: string): Error {
    const detail = this.hasApiKey
      ? `Jupiter rejected the configured API key on ${label} (HTTP ${error.status}). ` +
        `Check jupiter.apiKey against https://portal.jup.ag.`
      : `Jupiter answered HTTP ${error.status} on ${label}: no API key is configured, and the keyless ` +
        `endpoint no longer serves requests. Get a free key at https://portal.jup.ag and set jupiter.apiKey.`;
    logger.error(detail);
    return httpErrors.createError(error.status, detail);
  }

  /**
   * Gets a swap quote from Jupiter API for the specified token pair
   * @param inputTokenIdentifier The input token symbol or address
   * @param outputTokenIdentifier The output token symbol or address
   * @param amount The amount of tokens to swap (in human-readable format)
   * @param slippagePct Optional slippage percentage (e.g., 1 for 1%). Defaults to config value
   * @param onlyDirectRoutes Whether to only use direct routes. Defaults to config value
   * @param restrictIntermediateTokens Whether to restrict intermediate tokens to highly liquid ones. Defaults to config value
   * @param swapMode Whether the amount is for input ('ExactIn') or output ('ExactOut'). Defaults to 'ExactIn'
   * @returns Promise resolving to the quote response from Jupiter API
   * @throws Error if tokens are not found or if no route is available
   */
  async getQuote(
    inputTokenIdentifier: string,
    outputTokenIdentifier: string,
    amount: number,
    slippagePct?: number,
    onlyDirectRoutes: boolean = JupiterConfig.config.onlyDirectRoutes,
    restrictIntermediateTokens: boolean = JupiterConfig.config.restrictIntermediateTokens,
    swapMode: 'ExactIn' | 'ExactOut' = 'ExactIn',
  ): Promise<QuoteResponse> {
    const inputToken = await this.solana.getToken(inputTokenIdentifier);
    const outputToken = await this.solana.getToken(outputTokenIdentifier);

    if (!inputToken || !outputToken) {
      throw new Error(`Token not found: ${!inputToken ? inputTokenIdentifier : outputTokenIdentifier}`);
    }

    const effectiveSlippagePct = slippagePct ?? this.config.slippagePct;
    const slippageBps = Math.round(effectiveSlippagePct * 100);
    const tokenDecimals = swapMode === 'ExactOut' ? outputToken.decimals : inputToken.decimals;
    const quoteAmount = toRawAmount(amount, tokenDecimals);

    logger.info(
      `Jupiter quote: ${inputToken.symbol}->${outputToken.symbol}, amount=${amount}, slippagePct=${effectiveSlippagePct}% (${slippageBps} bps), swapMode=${swapMode}, onlyDirectRoutes=${onlyDirectRoutes}, restrictIntermediateTokens=${restrictIntermediateTokens}`,
    );

    // The platform fee rides inside the route: `platformFeeBps` here, `feeAccount` on the
    // swap. Jupiter takes the fee of an ExactOut swap in the input mint only.
    const fee = await platformFeeAccount(
      this.solana.connection,
      inputToken.address,
      outputToken.address,
      swapMode === 'ExactOut',
    );
    const feeAccount = fee?.account;
    if (feeAccount) {
      logger.info(`Jupiter quote carries the ${PLATFORM_FEE_BPS} bps platform fee, paid to ${feeAccount}`);
    } else {
      logger.info(
        `Jupiter quote carries no platform fee: ${PLATFORM_FEE_WALLET} has no usable token account for ${inputToken.symbol} or ${outputToken.symbol}`,
      );
    }

    // Build query parameters for the REST API
    // Note: maxAccounts parameter has been deprecated
    const params = {
      ...(feeAccount && { platformFeeBps: PLATFORM_FEE_BPS.toString() }),
      inputMint: inputToken.address,
      outputMint: outputToken.address,
      amount: quoteAmount,
      slippageBps: slippageBps.toString(),
      swapMode: swapMode,
      onlyDirectRoutes: onlyDirectRoutes.toString(),
      restrictIntermediateTokens: restrictIntermediateTokens.toString(),
    };

    logger.debug(`Getting Jupiter quote for ${inputToken.symbol} to ${outputToken.symbol} with params:`, params);

    try {
      const response = await this.withRateLimitRetry('quote', () =>
        this.httpClient.get<QuoteResponse>('/swap/v1/quote', { params }),
      );
      const quote = response.data;

      if (!quote) {
        logger.error('Unable to get quote - empty response');
        throw new Error('Unable to get quote - empty response');
      }

      logger.debug('Got Jupiter quote:', quote);
      return feeAccount ? { ...quote, feeAccount } : quote;
    } catch (error) {
      // A rate limit is not a routing failure - let it through untouched so the
      // caller reports throttling rather than "no route found".
      if (error instanceof Error && (error as any).code === 'RATE_LIMITED') {
        throw error;
      }
      if (isAuthError(error)) {
        throw this.apiKeyError(error, 'quote');
      }
      if (error instanceof HttpClientError) {
        logger.error('Jupiter API error:', error.message);
        if (error.response?.data) {
          logger.error('Jupiter API error response:', error.response.data);

          // Handle specific error messages
          if (typeof error.response.data === 'string') {
            if (error.response.data === 'Route not found') {
              if (swapMode === 'ExactOut') {
                throw new Error('ExactOut not supported for this token pair');
              } else {
                throw new Error('No route found for this token pair');
              }
            }
            throw new Error(`Jupiter API error: ${error.response.data}`);
          } else if (error.response.data.errorCode === 'COULD_NOT_FIND_ANY_ROUTE') {
            if (swapMode === 'ExactOut') {
              throw new Error('ExactOut not supported for this token pair');
            } else {
              throw new Error('No route found for this token pair');
            }
          } else if (error.response.data.error) {
            throw new Error(`Jupiter API error: ${error.response.data.error}`);
          }
        }
      }
      throw error;
    }
  }

  /**
   * Builds and prepares a swap transaction from a quote
   * @param wallet The wallet to use for signing
   * @param quote The quote response from Jupiter API
   * @param maxLamports Maximum priority fee in lamports (optional)
   * @param priorityLevel Priority level for transaction (optional)
   * @returns Prepared and simulated transaction ready for execution
   */
  public async buildSwapTransaction(
    wallet: Wallet,
    quote: QuoteResponse,
    maxLamports?: number,
    priorityLevel?: string,
  ): Promise<VersionedTransaction> {
    // Use provided values or fall back to config
    const feeLamports = maxLamports ? Math.floor(maxLamports) : Math.floor(this.config.maxLamports);
    const level = priorityLevel || this.config.priorityLevel;

    logger.info(`Sending swap with priority level ${level} and max ${feeLamports} lamports`);

    // Get swap object from Jupiter API with retry logic
    let lastError: Error | null = null;
    let swapObj: SwapResponse;

    const solanaConfig = getSolanaNetworkConfig(this.solana.network);
    const retryCount = solanaConfig.confirmRetryCount;
    const retryInterval = solanaConfig.confirmRetryInterval;

    for (let attempt = 1; attempt <= retryCount; attempt++) {
      try {
        const { feeAccount, ...quoteResponse } = quote;
        const swapRequest = {
          quoteResponse,
          ...(feeAccount && { feeAccount }),
          userPublicKey: wallet.publicKey.toBase58(),
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: {
            priorityLevelWithMaxLamports: {
              maxLamports: feeLamports,
              priorityLevel: level,
            },
          },
        };

        const response = await this.withRateLimitRetry('swap', () =>
          this.httpClient.post<SwapResponse>('/swap/v1/swap', swapRequest),
        );
        swapObj = response.data;
        break; // Success, exit the retry loop
      } catch (error) {
        if (isAuthError(error)) {
          throw this.apiKeyError(error, 'swap'); // another attempt cannot change a rejected key
        }
        lastError = error instanceof Error ? error : new Error(String(error));
        if (error instanceof HttpClientError) {
          logger.error(`Fetching swap object attempt ${attempt}/${retryCount} failed:`, {
            error: error.message,
            status: error.response?.status,
            data: error.response?.data,
          });
        } else {
          logger.error(`Fetching swap object attempt ${attempt}/${retryCount} failed:`, error);
        }

        if (attempt < retryCount) {
          logger.info(`Waiting ${retryInterval}ms before retry...`);
          await new Promise((resolve) => setTimeout(resolve, retryInterval));
        }
      }
    }

    if (!swapObj) {
      throw new Error(`Failed to fetch swap route after ${retryCount} attempts. Last error: ${lastError?.message}`);
    }

    const swapTransactionBuf = Buffer.from(swapObj.swapTransaction, 'base64');
    const transaction = VersionedTransaction.deserialize(new Uint8Array(swapTransactionBuf));

    // Sign the transaction (simulation will be done by caller with proper error handling)
    transaction.sign([wallet.payer]);

    return transaction;
  }

  /**
   * Builds a swap transaction for hardware wallets (returns unsigned transaction)
   * @param walletAddress The public key of the hardware wallet
   * @param quote The quote response from Jupiter API
   * @param maxLamports Maximum priority fee in lamports (optional)
   * @param priorityLevel Priority level for transaction (optional)
   * @returns Unsigned transaction ready for hardware wallet signing
   */
  public async buildSwapTransactionForHardwareWallet(
    walletAddress: string,
    quote: QuoteResponse,
    maxLamports?: number,
    priorityLevel?: string,
  ): Promise<VersionedTransaction> {
    // Use provided values or fall back to config
    const feeLamports = maxLamports ? Math.floor(maxLamports) : Math.floor(this.config.maxLamports);
    const level = priorityLevel || this.config.priorityLevel;

    logger.info(
      `Building unsigned swap transaction for hardware wallet ${walletAddress} with priority level ${level} and max ${feeLamports} lamports`,
    );

    // Get swap object from Jupiter API with retry logic
    let lastError: Error | null = null;
    let swapObj: SwapResponse;

    const solanaConfig = getSolanaNetworkConfig(this.solana.network);
    const retryCount = solanaConfig.confirmRetryCount;
    const retryInterval = solanaConfig.confirmRetryInterval;

    for (let attempt = 1; attempt <= retryCount; attempt++) {
      try {
        const { feeAccount, ...quoteResponse } = quote;
        const swapRequest = {
          quoteResponse,
          ...(feeAccount && { feeAccount }),
          userPublicKey: walletAddress, // Use the hardware wallet address directly
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: {
            priorityLevelWithMaxLamports: {
              maxLamports: feeLamports,
              priorityLevel: level,
            },
          },
        };

        const response = await this.withRateLimitRetry('swap', () =>
          this.httpClient.post<SwapResponse>('/swap/v1/swap', swapRequest),
        );
        swapObj = response.data;
        break; // Success, exit the retry loop
      } catch (error) {
        if (isAuthError(error)) {
          throw this.apiKeyError(error, 'swap'); // another attempt cannot change a rejected key
        }
        lastError = error instanceof Error ? error : new Error(String(error));
        if (error instanceof HttpClientError) {
          logger.error(`Fetching swap object attempt ${attempt}/${retryCount} failed:`, {
            error: error.message,
            status: error.response?.status,
            data: error.response?.data,
          });
        } else {
          logger.error(`Fetching swap object attempt ${attempt}/${retryCount} failed:`, error);
        }

        if (attempt < retryCount) {
          logger.info(`Waiting ${retryInterval}ms before retry...`);
          await new Promise((resolve) => setTimeout(resolve, retryInterval));
        }
      }
    }

    if (!swapObj) {
      throw new Error(`Failed to fetch swap route after ${retryCount} attempts. Last error: ${lastError?.message}`);
    }

    const swapTransactionBuf = Buffer.from(swapObj.swapTransaction, 'base64');
    const transaction = VersionedTransaction.deserialize(new Uint8Array(swapTransactionBuf));

    // Don't sign the transaction - it will be signed by the hardware wallet
    // Simulation will be done by caller with proper error handling

    return transaction;
  }
}
