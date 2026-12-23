jest.mock('../../../src/services/config-manager-v2', () => ({
  ConfigManagerV2: { getInstance: () => ({ get: jest.fn() }) },
}));

import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Keypair, PublicKey } from '@solana/web3.js';

import { Solana } from '../../../src/chains/solana/solana';
import { encodedTokenAccount } from '../../helpers/solanaTokenAccounts';

const OWNER = Keypair.generate().publicKey;
const LISTED = Keypair.generate().publicKey;

const solana = () => {
  const instance = Object.create(Solana.prototype);
  instance.getTokenList = jest.fn().mockResolvedValue([{ address: LISTED.toBase58(), symbol: 'LISTED', decimals: 6 }]);
  instance.connection = {
    getBalance: jest.fn().mockResolvedValue(0),
    getTokenAccountsByOwner: jest.fn(async (_owner: PublicKey, filter: { programId: PublicKey }) => ({
      value: filter.programId.equals(TOKEN_PROGRAM_ID)
        ? [
            encodedTokenAccount(OWNER, LISTED, 1_000_000n, TOKEN_PROGRAM_ID),
            encodedTokenAccount(OWNER, LISTED, 2_000_000n, TOKEN_PROGRAM_ID),
          ]
        : [],
    })),
  };
  return instance as Solana;
};

describe('getBalances with multiple token accounts for one mint', () => {
  it('sums balances across accounts for the same mint', async () => {
    const balances = await solana().getBalances(OWNER.toBase58(), [LISTED.toBase58()]);
    expect(balances[LISTED.toBase58()]).toBe(3);
  });
});
