import { VersionedTransaction } from '@solana/web3.js';

import { Solana } from '../../../chains/solana/solana';
import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { quoteCache } from '../../../services/quote-cache';
import { toRawAmount } from '../../../services/raw-amount';
import { Sparta } from '../sparta';
import { SpartaConfig } from '../sparta.config';

export async function executeQuote(walletAddress: string, network: string, quoteId: string): Promise<SwapExecuteResponseType> {
  if (network !== 'mainnet-beta') throw httpErrors.badRequest('SPARTA partner Solana routing is available on mainnet-beta only.');
  const claimed = quoteCache.take(quoteId, 'sparta-solana');
  if (!claimed) throw httpErrors.badRequest('SPARTA Solana quote not found, expired, or already submitted. Request a fresh quote.');
  const quote = claimed.quote as any;
  const request = claimed.request;
  if (request.network !== network) throw httpErrors.badRequest('SPARTA quote belongs to a different Solana network. Request a fresh quote.');
  if (request.walletAddress !== walletAddress) throw httpErrors.badRequest('The wallet must match the wallet used to create this SPARTA quote.');
  const input = request.input;
  const output = request.output;
  if (!input || !output) throw httpErrors.badRequest('SPARTA quote token metadata is missing.');

  const amountIn = toRawAmount(Number(request.amount), input.decimals);
  const built = await Sparta.getInstance().buildSolanaSwap({
    amountIn, tokenIn: input.address, tokenOut: output.address, taker: walletAddress,
    slippageBps: Math.max(10, Math.min(5000, Math.round(Number(request.slippagePct ?? SpartaConfig.config.slippagePct) * 100))),
    minOutAmount: String(quote.minOutAmount || quote.outAmount),
  });
  const requiredMinimum = String(quote.minOutAmount || quote.outAmount);
  const enforcedMinimum = String((built as any).minOutAmount ?? (built as any).otherAmountThreshold ?? '');
  if (!/^\\d+$/.test(enforcedMinimum) || BigInt(enforcedMinimum) < BigInt(requiredMinimum)) {
    throw httpErrors.badRequest('SPARTA swap builder did not confirm enforcement of the quoted minimum output. Refusing to sign.');
  }
  if (!built.transaction || built.inputMint && built.inputMint !== input.address || built.outputMint && built.outputMint !== output.address) {
    throw httpErrors.badRequest('SPARTA did not return a valid unsigned transaction for the quoted Solana pair.');
  }
  const transaction = VersionedTransaction.deserialize(Buffer.from(built.transaction, 'base64'));
  const solana = await Solana.getInstance(network);
  const { signature } = await solana.sendAndConfirmTransactionForWallet(transaction, walletAddress);
  const txData = await solana.getConfirmedTransactionData(signature);
  const result = await solana.handleConfirmation(
    signature, txData, input.address, output.address, walletAddress, undefined,
    Number(request.slippagePct ?? SpartaConfig.config.slippagePct),
  );
  return result as SwapExecuteResponseType;
}
