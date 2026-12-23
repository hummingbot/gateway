import * as crypto from 'crypto';

import {
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
} from '@solana/kit-v8';
import { Keypair, PublicKey } from '@solana/web3.js';

jest.mock('../../../src/services/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  redactUrl: jest.fn((url: string) => url),
}));

jest.mock('../../../src/services/config-manager-v2', () => ({
  ConfigManagerV2: {
    getInstance: jest.fn(() => ({
      get: jest.fn((key: string) => {
        if (key === 'solana.defaultNetwork') return 'mainnet-beta';
        if (key === 'solana.defaultWallet') return 'test-wallet';
        if (key === 'solana.rpcProvider') return 'url';
        if (key === 'solana-mainnet-beta.nodeURL') return 'https://api.mainnet-beta.solana.com';
        if (key === 'solana-mainnet-beta.nativeCurrencySymbol') return 'SOL';
        if (key === 'solana-mainnet-beta.defaultComputeUnits') return 200000;
        if (key === 'solana-mainnet-beta.confirmRetryInterval') return 0;
        if (key === 'solana-mainnet-beta.confirmRetryCount') return 1;
        if (key === 'solana-mainnet-beta.minPriorityFeePerCU') return 0;
        return undefined;
      }),
    })),
  },
}));

import { Solana } from '../../../src/chains/solana/solana';
import apiResponse from '../../connectors/bloxroute/swap-response.json';
import { buildV1Transaction } from '../../utils/solana-v1';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const keypair = Keypair.generate();
const address = keypair.publicKey.toBase58();

const unsupportedVersion = () =>
  Object.assign(new Error('Transaction version (1) is not supported by the requesting client'), { code: -32015 });

/** A confirmed v1 swap of 1 SOL for 57 USDC, as the RPC returns it. */
const rawResult = (encoding: string, err: any = null) => ({
  slot: 5,
  version: 1,
  transaction: { message: { accountKeys: [encoding === 'jsonParsed' ? { pubkey: address, signer: true } : address] } },
  meta: {
    err,
    fee: 85_000,
    logMessages: [],
    preBalances: [3_000_000_000],
    postBalances: [1_999_915_000],
    preTokenBalances: [],
    postTokenBalances: [{ mint: USDC, owner: address, uiTokenAmount: { uiAmount: 57 } }],
  },
});

describe('version-1 Solana transactions', () => {
  let solana: Solana;
  // Held here because solana.connection is a proxy that wraps every function read from it.
  let conn: Record<string, jest.Mock>;
  let tx: Uint8Array;
  let onChainError: any;

  beforeEach(async () => {
    (Solana as any)._instances = new Map();
    solana = await Solana.getInstance('mainnet-beta');
    conn = {};
    onChainError = null;
    tx = buildV1Transaction(address);

    jest.spyOn(solana, 'prepareWallet').mockResolvedValue({ wallet: keypair, walletType: 'local' });
    jest.spyOn(solana, 'estimateGasPrice').mockResolvedValue(0.2);
    conn.getLatestBlockhash = jest.fn().mockResolvedValue({ blockhash: 'b', lastValidBlockHeight: 10 });
    conn.getBlockHeight = jest.fn().mockResolvedValue(1);
    conn.sendRawTransaction = jest.fn(async (bytes: Uint8Array) =>
      getSignatureFromTransaction(getTransactionDecoder().decode(bytes)),
    );
    conn.getSignatureStatuses = jest
      .fn()
      .mockResolvedValue({ value: [{ err: null, confirmationStatus: 'confirmed' }] });
    conn.getTransaction = jest.fn().mockRejectedValue(unsupportedVersion());
    conn.getParsedTransaction = jest.fn().mockRejectedValue(unsupportedVersion());
    conn._rpcRequest = jest.fn(async (method: string, args: any[]) =>
      method === 'simulateTransaction'
        ? { result: { value: { err: null, logs: [], unitsConsumed: 300_000 } } }
        : { result: rawResult(args[1].encoding, onChainError) },
    );
    Object.assign(solana.connection, conn);
  });

  afterEach(() => jest.restoreAllMocks());

  /** The transaction that was broadcast. */
  const sent = () => {
    const transaction = getTransactionDecoder().decode(conn.sendRawTransaction.mock.calls[0][0]);
    const message: any = decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(transaction.messageBytes),
    );
    return { ...transaction, message, id: getSignatureFromTransaction(transaction) };
  };

  it('simulates, signs, sends and confirms, paying the estimated price for the whole limit', async () => {
    const result = await solana.sendAndConfirmV1TransactionForWallet(tx, address);
    expect(result.signature).toBe(sent().id);
    expect(result.fee).toBeCloseTo(0.000085, 9);
    // 0.2 lamports/CU over the message's 400,000 CU limit
    expect(sent().message.config.priorityFeeLamports).toBe(80_000n);
  });

  it('signs the message it sends, changing nothing but the priority fee', async () => {
    await solana.sendAndConfirmV1TransactionForWallet(tx, address);
    const { messageBytes, signatures, message } = sent();
    const publicKey = crypto.createPublicKey({
      key: Buffer.from('302a300506032b6570032100' + Buffer.from(keypair.publicKey.toBytes()).toString('hex'), 'hex'),
      format: 'der',
      type: 'spki',
    });
    const signature = Uint8Array.from(Object.values(signatures)[0]!);
    expect(crypto.verify(null, Uint8Array.from(messageBytes), publicKey, signature)).toBe(true);
    expect(message.config).toEqual({
      computeUnitLimit: 400_000,
      loadedAccountsDataSizeLimit: 1_000_000,
      priorityFeeLamports: 80_000n,
    });
    expect(message.instructions).toHaveLength(1);
    expect([...message.instructions[0].data]).toEqual([1, 2, 3]);
  });

  it('reads a transaction captured from the bloXroute API', async () => {
    const captured = Uint8Array.from(Buffer.from(apiResponse.transaction, 'base64'));
    await expect(
      solana.sendAndConfirmV1TransactionForWallet(captured, '1nc1nerator11111111111111111111111111111111', 5),
    ).rejects.toThrow(); // the test key is not the captured payer's, so signing fails after simulation
    expect(conn._rpcRequest).toHaveBeenCalledWith('simulateTransaction', expect.anything());
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
  });

  it('refuses a transaction of another version', async () => {
    // A v0 transaction: one empty signature, then a message with no instructions.
    const v0 = Uint8Array.from([
      1,
      ...new Array(64).fill(0),
      0x80,
      1,
      0,
      0,
      1,
      ...keypair.publicKey.toBytes(),
      ...new Array(32).fill(7),
      0,
      0,
    ]);
    await expect(solana.sendAndConfirmV1TransactionForWallet(v0, address)).rejects.toThrow('got version 0');
  });

  it('uses an explicit priority fee as the total', async () => {
    await solana.sendAndConfirmV1TransactionForWallet(tx, address, 12_345);
    expect(solana.estimateGasPrice).not.toHaveBeenCalled();
    expect(sent().message.config.priorityFeeLamports).toBe(12_345n);
  });

  it('does not send a transaction whose simulation fails', async () => {
    conn._rpcRequest.mockResolvedValue({ result: { value: { err: 'AccountNotFound', logs: [] } } });
    await expect(solana.sendAndConfirmV1TransactionForWallet(tx, address)).rejects.toMatchObject({ statusCode: 400 });
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
  });

  it('does not send when the simulation request itself fails', async () => {
    conn._rpcRequest.mockResolvedValue({ error: { code: -32602, message: 'invalid transaction' } });
    await expect(solana.sendAndConfirmV1TransactionForWallet(tx, address)).rejects.toThrow('invalid transaction');
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
  });

  it('refuses hardware wallets before simulating', async () => {
    jest.spyOn(solana, 'prepareWallet').mockResolvedValue({ wallet: keypair.publicKey, walletType: 'hardware' });
    await expect(solana.sendAndConfirmV1TransactionForWallet(tx, address)).rejects.toThrow('Hardware wallets');
    expect(conn._rpcRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['another fee payer', buildV1Transaction(Keypair.generate().publicKey.toBase58())],
    ['a second signer', buildV1Transaction(address, [Keypair.generate().publicKey.toBase58()])],
  ])('refuses a transaction with %s', async (_name, other) => {
    await expect(solana.sendAndConfirmV1TransactionForWallet(other, address)).rejects.toThrow('Refusing to sign');
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
  });

  it('reports the signature of a v1 transaction that had already landed', async () => {
    conn.sendRawTransaction.mockRejectedValue(new Error('This transaction has already been processed'));
    const { signature } = await solana.sendAndConfirmV1TransactionForWallet(tx, address);
    expect(signature).toBe(sent().id);
  });

  it('reports a v1 transaction that landed and failed as a failure', async () => {
    onChainError = { InstructionError: [0, { Custom: 1 }] };
    conn.getSignatureStatuses.mockResolvedValue({ value: [{ err: onChainError }] });
    await expect(solana.sendAndConfirmV1TransactionForWallet(tx, address)).rejects.toThrow(
      'landed on-chain but failed',
    );
  });

  it('reads the amounts of a confirmed v1 swap', async () => {
    const txData = await solana.getConfirmedTransactionData('sig');
    const result = await solana.handleConfirmation('sig', txData, SOL, USDC, address);
    expect(result.status).toBe(1);
    expect(result.data?.amountIn).toBeCloseTo(1, 9);
    expect(result.data?.amountOut).toBe(57);
  });

  it('returns v1 data to the transaction poller', async () => {
    const txData: any = await solana.getTransaction('sig');
    expect(txData.slot).toBe(5);
    expect(txData.transaction.message.accountKeys[0]).toBeInstanceOf(PublicKey);
  });

  it('does not re-request on any other RPC error', async () => {
    conn.getTransaction.mockRejectedValue(new Error('boom'));
    await expect(solana.getTransaction('sig')).rejects.toThrow('boom');
    expect(conn._rpcRequest).not.toHaveBeenCalled();
  });
});
