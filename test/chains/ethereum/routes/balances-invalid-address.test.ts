import { FastifyInstance } from 'fastify';

import '../../../mocks/app-mocks';

import { gatewayApp } from '../../../../src/app';
import { Ethereum } from '../../../../src/chains/ethereum/ethereum';

describe('Ethereum Balances Route - malformed address', () => {
  let fastify: FastifyInstance;

  beforeAll(async () => {
    fastify = gatewayApp;
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
  });

  beforeEach(() => {
    // The real getTokenBalances runs; a malformed address must be refused before any wallet or RPC access.
    jest.spyOn(Ethereum, 'getInstance').mockResolvedValue(Object.create(Ethereum.prototype));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['0x123', 'notAnAddress'])('answers 400 for the malformed address %s', async (address) => {
    const response = await fastify.inject({
      method: 'POST',
      url: '/chains/ethereum/balances',
      payload: { network: 'mainnet', address, tokens: ['ETH'] },
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      statusCode: 400,
      message: `Invalid Ethereum address: ${address}`,
    });
  });
});
