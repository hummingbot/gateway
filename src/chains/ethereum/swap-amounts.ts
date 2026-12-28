import { BigNumber, utils, ethers } from 'ethers';

import { logger } from '../../services/logger';

const TRANSFER_TOPIC = utils.id('Transfer(address,address,uint256)');

// A route can split a fill across pools or send a refund. Measure the wallet's
// net transfer for each token, excluding movements between pools and the router.
function walletTransferAmount(
  receipt: ethers.providers.TransactionReceipt,
  wallet: string,
  token: { address: string; decimals: number },
  leg: 'input' | 'output',
): number | undefined {
  if (!utils.isHexString(token.address, 20) || !utils.isHexString(wallet, 20)) return;
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 255) return;
  const account = utils.hexZeroPad(wallet, 32).toLowerCase();
  let net = BigNumber.from(0);
  let matched = false;
  if (!Array.isArray(receipt.logs)) return;
  const seen = new Set<number>();
  for (const log of receipt.logs) {
    if (!log || typeof log.address !== 'string') return;
    if (log.removed || log.address.toLowerCase() !== token.address.toLowerCase()) continue;
    if (!Array.isArray(log.topics) || typeof log.topics[0] !== 'string') return;
    if (log.topics[0].toLowerCase() !== TRANSFER_TOPIC) continue;
    // A malformed event makes a partial sum unreliable.
    if (
      log.topics.length !== 3 ||
      !log.topics.slice(1).every((t) => typeof t === 'string' && /^0x0{24}[0-9a-f]{40}$/i.test(t)) ||
      !utils.isHexString(log.data, 32)
    ) {
      return;
    }
    if (log.logIndex != null) {
      if (seen.has(log.logIndex)) return;
      seen.add(log.logIndex);
    }
    const from = log.topics[1].toLowerCase() === account;
    const to = log.topics[2].toLowerCase() === account;
    if (from === to) continue;
    net = to ? net.add(log.data) : net.sub(log.data);
    matched = true;
  }
  const amount = leg === 'output' ? net : net.mul(-1);
  if (matched && !amount.isNegative()) return Number(utils.formatUnits(amount, token.decimals));
}

export function resolveSwapAmounts(
  txReceipt: ethers.providers.TransactionReceipt | null | undefined,
  walletAddress: string,
  inputToken: { address: string; decimals: number },
  outputToken: { address: string; decimals: number },
  quotedIn: number,
  quotedOut: number,
) {
  let spent: number | undefined;
  let received: number | undefined;
  if (txReceipt?.status === 1) {
    spent = walletTransferAmount(txReceipt, walletAddress, inputToken, 'input');
    received = walletTransferAmount(txReceipt, walletAddress, outputToken, 'output');
    if (spent === undefined || received === undefined) {
      const missing = spent === undefined ? (received === undefined ? 'input and output' : 'input') : 'output';
      logger.warn(`No reliable ${missing} transfers in ${txReceipt.transactionHash}, using quoted ${missing}.`);
    }
  }

  // A measured zero or a transfer equal to the quote is still receipt evidence.
  return {
    amountIn: spent ?? quotedIn,
    amountOut: received ?? quotedOut,
    amountSources: {
      amountIn: spent === undefined ? 'quote' : 'wallet_transfer',
      amountOut: received === undefined ? 'quote' : 'wallet_transfer',
    } as const,
  };
}
