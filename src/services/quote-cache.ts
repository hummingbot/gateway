import { logger } from './logger';

interface CachedQuote {
  connector: string;
  quote: any;
  request: any;
}

class QuoteCache {
  private static instance: QuoteCache;
  private cache: Map<string, CachedQuote>;

  private constructor() { this.cache = new Map(); }

  public static getInstance(): QuoteCache {
    if (!QuoteCache.instance) QuoteCache.instance = new QuoteCache();
    return QuoteCache.instance;
  }

  public get(quoteId: string, connector: string): any | null {
    const cached = this.cache.get(quoteId);
    return !cached || cached.connector !== connector ? null : cached.quote;
  }

  public getRequest(quoteId: string, connector: string): any | null {
    const cached = this.cache.get(quoteId);
    return !cached || cached.connector !== connector ? null : cached.request;
  }

  /**
   * Atomically consumes a quote before any asynchronous execution work begins.
   * A second request for the same quoteId cannot obtain the quote and therefore
   * cannot broadcast a duplicate swap. Failed attempts require a fresh quote.
   */
  public take(quoteId: string, connector: string): { quote: any; request: any } | null {
    const cached = this.cache.get(quoteId);
    if (!cached || cached.connector !== connector) return null;
    this.cache.delete(quoteId);
    logger.debug(`Quote cache: Claimed ${connector} quote ${quoteId} for one-time execution`);
    return { quote: cached.quote, request: cached.request };
  }

  public set(quoteId: string, connector: string, quote: any, request: any = {}): void {
    this.cache.set(quoteId, { connector, quote, request });
    logger.debug(`Quote cache: Stored ${connector} quote ${quoteId}`);
  }

  public delete(quoteId: string): void {
    if (this.cache.delete(quoteId)) logger.debug(`Quote cache: Deleted quote ${quoteId}`);
  }
}

export const quoteCache = QuoteCache.getInstance();
