import { FastifyInstance } from 'fastify';

import { BalanceResponseType } from '../../../schemas/chain-schema';
import { logger, redactUrl } from '../../../services/logger';
import { balanceResponse } from '../../wallet-balances';
import { Ethereum } from '../ethereum';

export async function getEthereumBalances(
  fastify: FastifyInstance,
  network: string,
  address: string,
  tokens?: string[],
): Promise<BalanceResponseType> {
  try {
    const ethereum = await Ethereum.getInstance(network);
    return balanceResponse(await ethereum.getTokenBalances(address, tokens));
  } catch (error) {
    const message = redactUrl(error.message);
    logger.error(`Error getting balances: ${message}`);

    // A caller's error (a 4xx, such as a malformed address) and a rate limit (429) pass
    // through as they are; only an unexpected failure becomes a 500.
    if (error.statusCode && error.statusCode < 500) {
      error.message = message;
      throw error;
    }
    throw fastify.httpErrors.internalServerError(`Failed to get balances: ${message}`);
  }
}
