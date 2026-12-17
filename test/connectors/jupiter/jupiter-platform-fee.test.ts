// The platform fee rides inside the route: `platformFeeBps` on the quote and `feeAccount`
// on the swap. It is paid to the fee wallet's token account for the input mint, else the
// output mint, and only to an account that already exists and can take it. A swap with
// no such account is quoted and built without a fee, never refused.

import {
  AccountLayout,
  AccountState,
  MintLayout,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';

jest.mock('../../../src/services/config-manager-v2');
jest.mock('../../../src/chains/solana/solana');
jest.mock('../../../src/chains/solana/solana.utils', () => ({
  getAvailableSolanaNetworks: () => ['mainnet-beta'],
}));
jest.mock('../../../src/chains/solana/solana.config', () => ({
  networks: ['mainnet-beta'],
  getSolanaChainConfig: () => ({ defaultNetwork: 'mainnet-beta', defaultWallet: 'wallet', rpcProvider: 'url' }),
  getSolanaNetworkConfig: () => ({ confirmRetryCount: 1, confirmRetryInterval: 1 }),
}));
jest.mock('../../../src/services/http-client', () => ({
  createHttpClient: jest.fn(),
  HttpClientError: class HttpClientError extends Error {},
}));
jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const SOL = { symbol: 'SOL', address: 'So11111111111111111111111111111111111111112', decimals: 9 };
const USDC = { symbol: 'USDC', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 };
const FEE_WALLET = new PublicKey('FwsdFh8oDUgoaJ6A6nfjrmN53JgzpdwDwqfjCc93g9Rx');
const feeAccountFor = (mint: string) =>
  getAssociatedTokenAddressSync(new PublicKey(mint), FEE_WALLET, false, TOKEN_PROGRAM_ID).toBase58();

const mintInfo = (decimals: number) => {
  const data = new Uint8Array(MintLayout.span);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 0n,
      decimals,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    data,
  );
  return { data: Buffer.from(data), owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false };
};

const tokenAccountInfo = (mint: string, state: AccountState = AccountState.Initialized) => {
  const data = new Uint8Array(AccountLayout.span);
  AccountLayout.encode(
    {
      mint: new PublicKey(mint),
      owner: FEE_WALLET,
      amount: 0n,
      delegateOption: 0,
      delegate: PublicKey.default,
      state,
      isNativeOption: 0,
      isNative: 0n,
      delegatedAmount: 0n,
      closeAuthorityOption: 0,
      closeAuthority: PublicKey.default,
    },
    data,
  );
  return { data: Buffer.from(data), owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false };
};

// `accounts` is what the chain holds, by address; any other address is not found.
const loadJupiter = async (accounts: Record<string, any>) => {
  jest.resetModules();
  const { ConfigManagerV2 } = await import('../../../src/services/config-manager-v2');
  const { createHttpClient } = await import('../../../src/services/http-client');
  const { Solana } = await import('../../../src/chains/solana/solana');

  const values: Record<string, any> = {
    'jupiter.slippagePct': 1,
    'jupiter.priorityLevel': 'medium',
    'jupiter.maxLamports': 1000000,
    'jupiter.onlyDirectRoutes': false,
    'jupiter.restrictIntermediateTokens': true,
    'jupiter.apiKey': 'key',
  };
  (ConfigManagerV2.getInstance as jest.Mock).mockReturnValue({ get: (path: string) => values[path] });

  const get = jest.fn().mockResolvedValue({ data: { inAmount: '100000000', outAmount: '15000000' } });
  const post = jest.fn().mockRejectedValue(new Error('stop after the request is captured'));
  (createHttpClient as jest.Mock).mockReturnValue({ get, post });
  (Solana.getInstance as jest.Mock).mockResolvedValue({
    network: 'mainnet-beta',
    getToken: jest.fn(async (id: string) => (id === SOL.address || id === 'SOL' ? SOL : USDC)),
    connection: {
      getMultipleAccountsInfo: jest.fn(async (keys: PublicKey[]) => keys.map((k) => accounts[k.toBase58()] ?? null)),
    },
  });

  const { Jupiter } = await import('../../../src/connectors/jupiter/jupiter');
  return { jupiter: await Jupiter.getInstance('mainnet-beta'), get, post };
};

const mints = { [SOL.address]: mintInfo(9), [USDC.address]: mintInfo(6) };

describe('Jupiter platform fee', () => {
  it('asks for 1 bps into the fee wallet account for the input mint, and builds the swap with it', async () => {
    const { jupiter, get, post } = await loadJupiter({
      ...mints,
      [feeAccountFor(SOL.address)]: tokenAccountInfo(SOL.address),
      [feeAccountFor(USDC.address)]: tokenAccountInfo(USDC.address),
    });

    const quote = await jupiter.getQuote('SOL', 'USDC', 0.1);
    expect(get.mock.calls[0][1].params.platformFeeBps).toBe('1');
    expect(quote.feeAccount).toBe(feeAccountFor(SOL.address));

    await expect(jupiter.buildSwapTransactionForHardwareWallet('wallet', quote)).rejects.toThrow();
    const request = post.mock.calls[0][1];
    expect(request.feeAccount).toBe(feeAccountFor(SOL.address));
    // The fee account is Gateway's own field: Jupiter's quote goes back without it.
    expect(request.quoteResponse).toEqual({ inAmount: '100000000', outAmount: '15000000' });
  });

  it('uses the account for the output mint when there is none for the input mint', async () => {
    const { jupiter } = await loadJupiter({ ...mints, [feeAccountFor(USDC.address)]: tokenAccountInfo(USDC.address) });

    const quote = await jupiter.getQuote('SOL', 'USDC', 0.1);
    expect(quote.feeAccount).toBe(feeAccountFor(USDC.address));
  });

  it('passes over a frozen account', async () => {
    const { jupiter } = await loadJupiter({
      ...mints,
      [feeAccountFor(SOL.address)]: tokenAccountInfo(SOL.address, AccountState.Frozen),
      [feeAccountFor(USDC.address)]: tokenAccountInfo(USDC.address),
    });

    const quote = await jupiter.getQuote('SOL', 'USDC', 0.1);
    expect(quote.feeAccount).toBe(feeAccountFor(USDC.address));
  });

  it('takes an ExactOut fee in the input mint only', async () => {
    const { jupiter, get } = await loadJupiter({
      ...mints,
      [feeAccountFor(USDC.address)]: tokenAccountInfo(USDC.address),
    });

    const quote = await jupiter.getQuote('SOL', 'USDC', 15, undefined, false, true, 'ExactOut');
    expect(get.mock.calls[0][1].params).not.toHaveProperty('platformFeeBps');
    expect(quote.feeAccount).toBeUndefined();
  });

  it('quotes and builds without a fee when the fee wallet has no account for either mint', async () => {
    const { jupiter, get, post } = await loadJupiter(mints);

    const quote = await jupiter.getQuote('SOL', 'USDC', 0.1);
    expect(get.mock.calls[0][1].params).not.toHaveProperty('platformFeeBps');
    expect(quote.feeAccount).toBeUndefined();

    await expect(jupiter.buildSwapTransactionForHardwareWallet('wallet', quote)).rejects.toThrow();
    expect(post.mock.calls[0][1]).not.toHaveProperty('feeAccount');
  });
});
