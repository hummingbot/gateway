import { BorshCoder } from '@coral-xyz/anchor';
import { Keypair, PublicKey } from '@solana/web3.js';
import BN from 'bn.js';

import { Solana } from '../../../src/chains/solana/solana';
import { PANCAKESWAP_CLMM_PROGRAM_ID, PancakeswapSol } from '../../../src/connectors/pancakeswap-sol/pancakeswap-sol';
import { getTickArrayAddress } from '../../../src/connectors/pancakeswap-sol/pancakeswap-sol.parser';

jest.mock('../../../src/chains/solana/solana');

// #753: position-info reported billions of SOL and USDC in uncollected fees for positions whose
// range holds the current price. The pool parser counted PoolState's bytes by hand and missed
// the two u16 paddings after tick_current, so it read the fee growth accumulators 4 bytes early.
// An in-range position's fees are global growth less the growth outside its ticks, so the
// garbage went straight into them; out-of-range positions read normally because the global
// term cancels out of theirs. The accounts below are encoded with the program's own IDL.

const idl = require('../../../src/connectors/pancakeswap-sol/idl/clmm.json');
const coder = new BorshCoder(idl);

/** A zero value for any IDL type, so an account can be encoded with only the fields a test sets. */
const zeroOf = (type: any): any => {
  if (typeof type === 'string') {
    if (type === 'pubkey') return PublicKey.default;
    if (type === 'bool') return false;
    return /^[ui](64|128|256)$/.test(type) ? new BN(0) : 0;
  }
  if (type.array) return Array.from({ length: type.array[1] }, () => zeroOf(type.array[0]));
  if (type.defined) return zeroAccount(type.defined.name);
  throw new Error(`unhandled IDL type ${JSON.stringify(type)}`);
};
const zeroAccount = (name: string): Record<string, any> =>
  Object.fromEntries(idl.types.find((t: any) => t.name === name).type.fields.map((f: any) => [f.name, zeroOf(f.type)]));
// BorshAccountsCoder.encode writes into a fixed 1000-byte buffer and these accounts are larger, so
// encode with the account's layout directly and prepend its discriminator.
const encode = async (name: string, fields: Record<string, any>): Promise<Buffer> => {
  const layout = (coder.accounts as any).accountLayouts.get(name);
  const discriminator: number[] = idl.accounts.find((a: any) => a.name === name).discriminator;
  const data = Buffer.alloc(8 + layout.span);
  data.set(discriminator);
  const length = layout.encode({ ...zeroAccount(name), ...fields }, data, discriminator.length);
  return data.subarray(0, discriminator.length + length);
};

const SOL = new PublicKey('So11111111111111111111111111111111111111112');
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const POOL = Keypair.generate().publicKey;
const NFT = Keypair.generate().publicKey;
const TICK_SPACING = 10;
const TICK_CURRENT = -26560; // ~70 USDC per SOL
const TICK_LOWER = -29600;
const TICK_UPPER = -25550;
const Q64 = new BN(1).shln(64);

describe('pancakeswap-sol position-info fees', () => {
  it('computes an in-range position fees from the pool fee growth, not from bytes beside it', async () => {
    const liquidity = new BN(1_000_000);
    // Growth inside since the position's checkpoint: 1000 SOL-lamports and 50 micro-USDC per
    // unit of liquidity, in X64. With nothing outside either tick it is all the global growth.
    const pool = await encode('PoolState', {
      token_mint_0: SOL,
      token_mint_1: USDC,
      token_vault_0: Keypair.generate().publicKey,
      token_vault_1: Keypair.generate().publicKey,
      mint_decimals_0: 9,
      mint_decimals_1: 6,
      tick_spacing: TICK_SPACING,
      liquidity,
      sqrt_price_x64: new BN('4890000000000000000'),
      tick_current: TICK_CURRENT,
      padding3: 0xffff,
      padding4: 0xffff,
      fee_growth_global_0_x64: Q64.muln(1000),
      fee_growth_global_1_x64: Q64.muln(50),
    });
    const position = await encode('PersonalPositionState', {
      nft_mint: NFT,
      pool_id: POOL,
      tick_lower_index: TICK_LOWER,
      tick_upper_index: TICK_UPPER,
      liquidity,
    });
    const [positionPda] = PublicKey.findProgramAddressSync(
      [Buffer.from('position'), NFT.toBuffer()],
      PANCAKESWAP_CLMM_PROGRAM_ID,
    );
    const tickArrays = new Map<number, Buffer>();
    for (const start of [-30000, -29400, -25800, -25200]) {
      tickArrays.set(start, await encode('TickArrayState', { pool_id: POOL, start_tick_index: start }));
    }

    const accounts = new Map<string, { data: Buffer; owner: PublicKey }>([
      [positionPda.toBase58(), { data: position, owner: PANCAKESWAP_CLMM_PROGRAM_ID }],
      [POOL.toBase58(), { data: pool, owner: PANCAKESWAP_CLMM_PROGRAM_ID }],
    ]);
    const connection = {
      getAccountInfo: jest.fn(async (key: PublicKey) => accounts.get(key.toBase58()) ?? null),
      getTokenAccountBalance: jest.fn(async () => ({ value: { uiAmount: 1000 } })),
      getMultipleAccountsInfo: jest.fn(async (keys: PublicKey[]) =>
        keys.map((key) => {
          for (const [start, data] of tickArrays) {
            if (getTickArrayAddress(POOL, start).equals(key)) return { data };
          }
          return null;
        }),
      ),
    };
    (Solana.getInstance as jest.Mock).mockResolvedValue({
      connection,
      getToken: jest.fn(async (address: string) => ({ address, decimals: address === SOL.toBase58() ? 9 : 6 })),
    });
    (PancakeswapSol as any)._instances = {};

    const info = await (await PancakeswapSol.getInstance('mainnet-beta')).getPositionInfo(NFT.toBase58());

    // 1000 * 1e6 liquidity = 1e9 lamports = 1 SOL; 50 * 1e6 = 5e7 micro-USDC = 50 USDC
    expect(info.baseFeeAmount).toBe(1);
    expect(info.quoteFeeAmount).toBe(50);
  });
});
