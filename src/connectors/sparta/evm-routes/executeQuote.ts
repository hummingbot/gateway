import { BigNumber, utils } from 'ethers';

import { Ethereum } from '../../../chains/ethereum/ethereum';
import { SwapExecuteResponseType } from '../../../schemas/router-schema';
import { httpErrors } from '../../../services/error-handler';
import { quoteCache } from '../../../services/quote-cache';
import { SpartaEvmQuote } from '../sparta';

export async function executeQuote(walletAddress: string, network: string, quoteId: string): Promise<SwapExecuteResponseType> {
  const quote = quoteCache.get(quoteId, 'sparta-evm') as SpartaEvmQuote | undefined;
  const request = quoteCache.getRequest(quoteId, 'sparta-evm');
  if (!quote || !request) throw httpErrors.badRequest('SPARTA quote not found or expired.');
  if (request.network !== network) throw httpErrors.badRequest('SPARTA quote belongs to a different network. Request a fresh quote.');
  if (!quote.fetchedAt || Date.now() - quote.fetchedAt > 30000) throw httpErrors.badRequest('SPARTA quote expired. Request a fresh quote before execution.');
  if (request.walletAddress?.toLowerCase() !== walletAddress.toLowerCase()) {
    throw httpErrors.badRequest('The wallet must match the wallet used to create this SPARTA quote.');
  }
  if (!quote.tx?.to || !quote.tx.data || !utils.isAddress(quote.tx.to)) {
    throw httpErrors.badRequest('SPARTA quote does not contain a valid executable transaction.');
  }

  const ethereum = await Ethereum.getInstance(network);
  const wallet = await ethereum.getWallet(walletAddress);
  const isNativeSell = quote.sellToken === ethereum.nativeTokenSymbol || quote.sellToken.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  if (!isNativeSell && !quote.spender) throw httpErrors.badRequest('SPARTA quote is missing the required token spender.');
  if (quote.spender && !isNativeSell) {
    const sellToken = await ethereum.getToken(quote.sellToken);
    if (!sellToken) throw httpErrors.badRequest('SPARTA sell token is not recognized by Gateway.');
    const tokenContract = ethereum.getContract(quote.sellToken, wallet);
    const allowance = await ethereum.getERC20Allowance(tokenContract, wallet, quote.spender, sellToken.decimals);
    if (BigNumber.from(allowance.value).lt(BigNumber.from(quote.sellAmount))) {
      throw httpErrors.badRequest('Insufficient token allowance for the SPARTA quote. Approve the returned spender, then request a fresh quote.');
    }
  }

  const txResponse = await wallet.sendTransaction({
    to: quote.tx.to,
    data: quote.tx.data,
    value: quote.tx.value || '0',
    ...(quote.tx.gas ? { gasLimit: BigNumber.from(quote.tx.gas) } : {}),
  });
  const receipt = await ethereum.handleTransactionExecution(txResponse);
  const sellInfo = await ethereum.getToken(quote.sellToken);
  const buyInfo = await ethereum.getToken(quote.buyToken);
  if (!sellInfo || !buyInfo) throw httpErrors.badRequest('SPARTA quote token metadata is unavailable.');
  const result = ethereum.handleExecuteQuoteTransactionConfirmation(
    receipt,
    quote.sellToken,
    quote.buyToken,
    Number(utils.formatUnits(quote.sellAmount, sellInfo.decimals)),
    Number(utils.formatUnits(quote.buyAmount, buyInfo.decimals)),
    undefined,
    undefined,
    request.slippagePct,
  );
  if (result.status === -1) throw httpErrors.internalServerError('SPARTA swap failed on-chain.');
  if (result.status === 1) quoteCache.delete(quoteId);
  return result;
}
