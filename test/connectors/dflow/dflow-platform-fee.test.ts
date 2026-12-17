// DFlow takes the platform fee inside the route: `platformFeeBps` and `platformFeeMode`
// on the quote, `feeAccount` on the swap. The mode follows the fee wallet's account: the
// input mint's, else the output mint's. With no account the swap carries no fee.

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

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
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

const tokenAccountInfo = (mint: string) => {
  const data = new Uint8Array(AccountLayout.span);
  AccountLayout.encode(
    {
      mint: new PublicKey(mint),
      owner: FEE_WALLET,
      amount: 0n,
      delegateOption: 0,
      delegate: PublicKey.default,
      state: AccountState.Initialized,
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

const dflowQuote = { inputMint: SOL, outputMint: USDC, inAmount: '100000000', outAmount: '15000000' };

// `accounts` is what the chain holds, by address; any other address is not found.
const loadDFlow = async (accounts: Record<string, any>) => {
  jest.resetModules();
  const { ConfigManagerV2 } = await import('../../../src/services/config-manager-v2');
  const { createHttpClient } = await import('../../../src/services/http-client');
  const { Solana } = await import('../../../src/chains/solana/solana');

  const values: Record<string, any> = {
    'dflow.slippagePct': 1,
    'dflow.apiKey': 'key',
    'dflow.dynamicComputeUnitLimit': true,
    'dflow.computeUnitPriceMicroLamports': 0,
  };
  (ConfigManagerV2.getInstance as jest.Mock).mockReturnValue({ get: (path: string) => values[path] });

  const get = jest.fn().mockResolvedValue({ data: dflowQuote });
  const post = jest.fn().mockRejectedValue(new Error('stop after the request is captured'));
  (createHttpClient as jest.Mock).mockReturnValue({ get, post });
  (Solana.getInstance as jest.Mock).mockResolvedValue({
    network: 'mainnet-beta',
    connection: {
      getMultipleAccountsInfo: jest.fn(async (keys: PublicKey[]) => keys.map((k) => accounts[k.toBase58()] ?? null)),
    },
  });

  const { DFlow } = await import('../../../src/connectors/dflow/dflow');
  return { dflow: await DFlow.getInstance('mainnet-beta'), get, post };
};

const mints = { [SOL]: mintInfo(9), [USDC]: mintInfo(6) };

describe('DFlow platform fee', () => {
  it('asks for 1 bps in the input mint and builds the swap with the fee account', async () => {
    const { dflow, get, post } = await loadDFlow({ ...mints, [feeAccountFor(SOL)]: tokenAccountInfo(SOL) });

    const quote = await dflow.getQuote(SOL, USDC, '100000000', 50);
    expect(get.mock.calls[0][1].params).toMatchObject({ platformFeeBps: '1', platformFeeMode: 'inputMint' });
    expect(quote.feeAccount).toBe(feeAccountFor(SOL));

    await expect(dflow.buildSwapTransactionUnsigned('wallet', quote)).rejects.toThrow();
    const request = post.mock.calls[0][1];
    expect(request.feeAccount).toBe(feeAccountFor(SOL));
    // The fee account is Gateway's own field: DFlow's quote goes back without it.
    expect(request.quoteResponse).toEqual(dflowQuote);
  });

  it('takes the fee in the output mint when the fee wallet has no account for the input mint', async () => {
    const { dflow, get } = await loadDFlow({ ...mints, [feeAccountFor(USDC)]: tokenAccountInfo(USDC) });

    const quote = await dflow.getQuote(SOL, USDC, '100000000', 50);
    expect(get.mock.calls[0][1].params).toMatchObject({ platformFeeBps: '1', platformFeeMode: 'outputMint' });
    expect(quote.feeAccount).toBe(feeAccountFor(USDC));
  });

  it('quotes and builds without a fee when the fee wallet has no account for either mint', async () => {
    const { dflow, get, post } = await loadDFlow(mints);

    const quote = await dflow.getQuote(SOL, USDC, '100000000', 50);
    expect(get.mock.calls[0][1].params).not.toHaveProperty('platformFeeBps');
    expect(get.mock.calls[0][1].params).not.toHaveProperty('platformFeeMode');
    expect(quote.feeAccount).toBeUndefined();

    await expect(dflow.buildSwapTransactionUnsigned('wallet', quote)).rejects.toThrow();
    expect(post.mock.calls[0][1]).not.toHaveProperty('feeAccount');
  });
});
