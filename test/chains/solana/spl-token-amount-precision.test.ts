/**
 * SPL token balance changes and inner transfer sums must not leak floating-point noise (issue #772).
 *
 * Subtracting pre-divided `uiAmount` floats (e.g. 15.162177 - 12.220251 = 2.9419260000000005)
 * or summing separately divided inner transfers (0.1 + 0.2 = 0.30000000000000004) introduces
 * extra decimal digits beyond the token's precision. Computing in integer base units (BigInt)
 * and scaling once by `decimals` preserves the exact decimal value.
 */
import { Keypair } from '@solana/web3.js';

import { Solana } from '../../../src/chains/solana/solana';
import { rawTokenAmountToNumber, transfersByProgramInstruction } from '../../../src/chains/solana/solana.utils';
import { extractInnerTransferAmounts } from '../../../src/connectors/orca/orca.utils';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const createSolana = (): any => Object.create(Solana.prototype);

const tokenEntry = (owner: string, mint: string, rawAmount: string, decimals: number, accountIndex = 1) => ({
  accountIndex,
  mint,
  owner,
  uiTokenAmount: {
    amount: rawAmount,
    decimals,
    uiAmount: Number(rawAmount) / 10 ** decimals,
  },
});

describe('SPL token amount precision (issue #772)', () => {
  describe('rawTokenAmountToNumber', () => {
    it.each<[bigint, number, number]>([
      [0n, 6, 0],
      [2941926n, 6, 2.941926],
      [-2941926n, 6, -2.941926],
      [1414868n, 6, 1.414868],
      [-1414868n, 6, -1.414868],
      [300000n, 6, 0.3],
      [1n, 6, 0.000001],
      [42n, 0, 42],
      [230919729n, 9, 0.230919729],
      [123456789n, 18, 1.23456789e-10],
    ])('converts %s base units with %i decimals to exact %s', (raw, decimals, expected) => {
      expect(rawTokenAmountToNumber(raw, decimals)).toBe(expected);
    });
  });

  describe('extractBalanceChangesAndFee SPL delta math', () => {
    it.each<[string, string, number, number]>([
      // Issue #772 swap repro: 15.162177 - 12.220251 = 2.9419260000000005 in float math
      ['12220251', '15162177', 6, 2.941926],
      // Reverse direction (SELL USDC -> SOL)
      ['15162177', '12220251', 6, -2.941926],
      // Issue #772 CLMM open/close repro: 15.162177 - 13.747309 = 1.4148680000000002 in float math
      ['13747309', '15162177', 6, 1.414868],
      ['15162177', '13747309', 6, -1.414868],
      // Classic 0.3 - 0.1 = 0.19999999999999998 in float math
      ['100000', '300000', 6, 0.2],
      // 9-decimal SPL token delta
      ['100000000', '330919729', 9, 0.230919729],
    ])('pre=%s post=%s (decimals=%i) yields exact %s', async (preRaw, postRaw, decimals, expected) => {
      const owner = Keypair.generate().publicKey;
      const instance = createSolana();
      instance._fetchTransactionWithRetry = jest.fn().mockResolvedValue({
        meta: {
          fee: 5000,
          preBalances: [1_000_000_000],
          postBalances: [999_995_000],
          preTokenBalances: [tokenEntry(owner.toBase58(), USDC_MINT, preRaw, decimals)],
          postTokenBalances: [tokenEntry(owner.toBase58(), USDC_MINT, postRaw, decimals)],
        },
        transaction: { message: { accountKeys: [{ pubkey: owner }] } },
      });

      const { balanceChanges } = await instance.extractBalanceChangesAndFee('sig', owner.toBase58(), [USDC_MINT]);

      expect(balanceChanges[0]).toBe(expected);
      expect(String(balanceChanges[0])).toBe(String(expected));
    });

    it('sums multiple token accounts owned by the same wallet for the same mint in base units', async () => {
      const owner = Keypair.generate().publicKey;
      const ownerStr = owner.toBase58();
      const instance = createSolana();
      instance._fetchTransactionWithRetry = jest.fn().mockResolvedValue({
        meta: {
          fee: 5000,
          preBalances: [1_000_000_000],
          postBalances: [999_995_000],
          preTokenBalances: [tokenEntry(ownerStr, USDC_MINT, '100000', 6, 1)],
          postTokenBalances: [
            tokenEntry(ownerStr, USDC_MINT, '200000', 6, 1),
            tokenEntry(ownerStr, USDC_MINT, '200000', 6, 2),
          ],
        },
        transaction: { message: { accountKeys: [{ pubkey: owner }] } },
      });

      const { balanceChanges } = await instance.extractBalanceChangesAndFee('sig', ownerStr, [USDC_MINT]);

      // 0.2 + 0.2 - 0.1 = 0.30000000000000004 in float math, exact 0.3 in BigInt
      expect(balanceChanges[0]).toBe(0.3);
    });

    it('handles newly created and closed token accounts without float noise', async () => {
      const owner = Keypair.generate().publicKey;
      const ownerStr = owner.toBase58();
      const otherMint = Keypair.generate().publicKey.toBase58();
      const instance = createSolana();
      instance._fetchTransactionWithRetry = jest.fn().mockResolvedValue({
        meta: {
          fee: 5000,
          preBalances: [1_000_000_000],
          postBalances: [999_995_000],
          preTokenBalances: [tokenEntry(ownerStr, otherMint, '1414868', 6, 2)],
          postTokenBalances: [tokenEntry(ownerStr, USDC_MINT, '2941926', 6, 1)],
        },
        transaction: { message: { accountKeys: [{ pubkey: owner }] } },
      });

      const { balanceChanges } = await instance.extractBalanceChangesAndFee('sig', ownerStr, [USDC_MINT, otherMint]);

      expect(balanceChanges).toEqual([2.941926, -1.414868]);
    });

    it('handleConfirmation reports exact amountOut and quoteTokenBalanceChange for the issue #772 swap', async () => {
      const owner = Keypair.generate().publicKey;
      const ownerStr = owner.toBase58();
      const txData = {
        meta: {
          err: null,
          fee: 10423,
          preBalances: [1_000_000_000],
          postBalances: [959_989_577],
          preTokenBalances: [tokenEntry(ownerStr, USDC_MINT, '12220251', 6)],
          postTokenBalances: [tokenEntry(ownerStr, USDC_MINT, '15162177', 6)],
        },
        transaction: { message: { accountKeys: [{ pubkey: owner }] } },
      };
      const instance = createSolana();
      instance._fetchTransactionWithRetry = jest.fn().mockResolvedValue(txData);

      const res = await instance.handleConfirmation('sig', txData, SOL_MINT, USDC_MINT, ownerStr, 'SELL', 1);

      expect(res.data?.amountIn).toBe(0.04);
      expect(res.data?.amountOut).toBe(2.941926);
      expect(res.data?.fee).toBe(0.000010423);
      expect(res.data?.baseTokenBalanceChange).toBe(-0.04);
      expect(res.data?.quoteTokenBalanceChange).toBe(2.941926);
    });

    it('extractClmmBalanceChanges reports exact SPL quoteTokenChange for position open/close', async () => {
      const owner = Keypair.generate().publicKey;
      const ownerStr = owner.toBase58();
      const instance = createSolana();
      instance._fetchTransactionWithRetry = jest.fn().mockResolvedValue({
        meta: {
          fee: 5000,
          preBalances: [1_000_000_000],
          postBalances: [959_995_000],
          preTokenBalances: [tokenEntry(ownerStr, USDC_MINT, '15162177', 6)],
          postTokenBalances: [tokenEntry(ownerStr, USDC_MINT, '13747309', 6)],
        },
        transaction: { message: { accountKeys: [{ pubkey: owner }] } },
      });

      const { baseTokenChange, quoteTokenChange } = await instance.extractClmmBalanceChanges(
        'sig',
        ownerStr,
        { address: SOL_MINT, symbol: 'SOL' },
        { address: USDC_MINT, symbol: 'USDC' },
      );

      expect(baseTokenChange).toBe(-0.04);
      expect(quoteTokenChange).toBe(-1.414868);
    });
  });

  describe('inner transfer summation', () => {
    const PROGRAM_ID = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc';
    const parsedTx = {
      transaction: {
        message: {
          accountKeys: [],
          instructions: [{ programId: PROGRAM_ID }],
        },
      },
      meta: {
        preTokenBalances: [],
        postTokenBalances: [],
        innerInstructions: [
          {
            index: 0,
            instructions: [
              {
                parsed: {
                  type: 'transferChecked',
                  info: { mint: USDC_MINT, tokenAmount: { amount: '100000', decimals: 6 } },
                },
              },
              {
                parsed: {
                  type: 'transferChecked',
                  info: { mint: USDC_MINT, tokenAmount: { amount: '200000', decimals: 6 } },
                },
              },
            ],
          },
        ],
      },
    };

    it('transfersByProgramInstruction sums inner SPL transfers in base units without float drift', () => {
      const rows = transfersByProgramInstruction(parsedTx, PROGRAM_ID, [USDC_MINT]);

      expect(rows).toEqual([[0.3]]);
    });

    it('extractInnerTransferAmounts sums inner SPL transfers in base units without float drift', async () => {
      const fakeConnection = {
        getParsedTransaction: jest.fn().mockResolvedValue(parsedTx),
      } as any;

      const { transferGroups } = await extractInnerTransferAmounts(fakeConnection, 'sig', PROGRAM_ID, [USDC_MINT]);

      expect(transferGroups).toEqual([[0.3]]);
    });
  });
});
