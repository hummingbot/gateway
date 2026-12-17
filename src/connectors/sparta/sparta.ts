import { createHttpClient, HttpClient, HttpClientError } from '../../services/http-client';
import { logger } from '../../services/logger';
import { SpartaConfig } from './sparta.config';

export interface SpartaEvmQuote {
  provider: '0x' | 'lifi';
  chainId: number;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  minBuyAmount: string;
  spender: string | null;
  tx: { to: string; data: string; value: string; gas?: string } | null;
  gasUnits: string | null;
  providerFeeUsd: number | null;
  providerFeeNote: string | null;
  route: string;
  etaSeconds: number | null;
  indicative: boolean;
  fetchedAt: number;
}

export interface SpartaSolanaQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  minOutAmount?: string;
  priceImpactPct?: string;
  route?: unknown[];
  routePlan?: unknown[];
  [key: string]: unknown;
}

export interface SpartaSolanaSwapBuild {
  transaction: string;
  lastValidBlockHeight?: number;
  minOutAmount?: string;
  otherAmountThreshold?: string;
  [key: string]: unknown;
}

/**
 * Thin authenticated client for SPARTA's public partner API.
 * The API key is server-side Gateway configuration and is never returned in
 * quote payloads or logs. SPARTA builds unsigned transactions; Gateway's wallet
 * layer remains responsible for signing and submission.
 */
export class Sparta {
  private static instances = new Map<string, Sparta>();
  private client: HttpClient;

  private constructor() {
    if (!SpartaConfig.config.apiKey) {
      throw new Error('SPARTA API key is not configured. Set sparta.apiKey in conf/connectors/sparta.yml.');
    }
    let apiUrl: URL;
    try { apiUrl = new URL(SpartaConfig.config.apiUrl); } catch { throw new Error('SPARTA apiUrl must be a valid HTTPS URL.'); }
    if (apiUrl.protocol !== 'https:') throw new Error('SPARTA apiUrl must use HTTPS so the partner API key cannot be sent over plaintext HTTP.');
    this.client = createHttpClient({
      baseURL: SpartaConfig.config.apiUrl,
      timeout: SpartaConfig.config.requestTimeout,
      headers: {
        'x-api-key': SpartaConfig.config.apiKey,
        'Content-Type': 'application/json',
      },
    });
  }

  public static getInstance(): Sparta {
    if (!this.instances.has('provider')) this.instances.set('provider', new Sparta());
    return this.instances.get('provider')!;
  }

  private async request<T>(label: string, operation: () => Promise<{ data: T }>): Promise<T> {
    try {
      const response = await operation();
      if (!response?.data) throw new Error('SPARTA returned an empty response.');
      return response.data;
    } catch (error) {
      if (error instanceof HttpClientError) {
        const status = error.status ?? 'network';
        const body = error.response?.data;
        const detail = typeof body === 'string' ? body : body ? JSON.stringify(body) : error.message;
        logger.error(`SPARTA ${label} failed (HTTP ${status}): ${detail}`);
        throw new Error(`SPARTA ${label} failed (HTTP ${status}): ${detail}`);
      }
      throw error;
    }
  }

  public async getEvmQuote(params: {
    provider: '0x' | 'lifi';
    chainId: number;
    sell: string;
    buy: string;
    amount: string;
    taker: string;
    slippageBps: number;
  }): Promise<SpartaEvmQuote> {
    const query = new URLSearchParams({
      provider: params.provider,
      chainId: String(params.chainId),
      sell: params.sell,
      buy: params.buy,
      amount: params.amount,
      taker: params.taker,
      slippageBps: String(params.slippageBps),
    });
    const result = await this.request<{ quote?: SpartaEvmQuote; unavailable?: { code?: string; message?: string }; error?: string }>('EVM quote', () =>
      this.client.get('/api/v1/evm/quote', { params: Object.fromEntries(query.entries()) }),
    );
    if (!result.quote) throw new Error(result.unavailable?.message || result.error || 'SPARTA returned no executable EVM quote.');
    return result.quote;
  }

  public getSolanaQuote(params: {
    amountIn: string;
    tokenIn: string;
    tokenOut: string;
    taker: string;
    slippageBps: number;
  }): Promise<SpartaSolanaQuote> {
    const query = new URLSearchParams({
      amount_in: params.amountIn,
      token_in: params.tokenIn,
      token_out: params.tokenOut,
      taker: params.taker,
      slippage_bps: String(params.slippageBps),
    });
    return this.request('Solana quote', () =>
      this.client.get<SpartaSolanaQuote>('/api/v1/defi/solana/jupiter/quote', {
        params: Object.fromEntries(query.entries()),
      }),
    );
  }

  public async buildSolanaSwap(params: {
    amountIn: string;
    tokenIn: string;
    tokenOut: string;
    taker: string;
    slippageBps: number;
    minOutAmount: string;
  }): Promise<SpartaSolanaSwapBuild> {
    return this.request('Solana swap build', () =>
      this.client.post<SpartaSolanaSwapBuild>('/api/v1/defi/solana/jupiter/swap-instructions', {
        amount_in: params.amountIn,
        token_in: params.tokenIn,
        token_out: params.tokenOut,
        taker: params.taker,
        slippage_bps: params.slippageBps,
        min_out_amount: params.minOutAmount,
      }),
    );
  }
}
