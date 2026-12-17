import { getAssociatedTokenAddressSync, getTransferHook, unpackAccount, unpackMint } from '@solana/spl-token';
import { Connection, PublicKey } from '@solana/web3.js';

// Hummingbot's platform fee on a router swap, in bps. A router that has its own fee
// field (Jupiter, DFlow) takes it inside the route, into PLATFORM_FEE_WALLET's
// associated token account for the swap's input mint, else its output mint.
// See https://hummingbot.org/about/fees/.
export const PLATFORM_FEE_BPS = 1;
// The wallet the platform fee is paid to. Its token accounts are made ahead of time,
// never by the swap: a swap whose mints it has no usable account for carries no fee.
export const PLATFORM_FEE_WALLET = 'FwsdFh8oDUgoaJ6A6nfjrmN53JgzpdwDwqfjCc93g9Rx';

export interface PlatformFeeAccount {
  // The token account the fee is paid to.
  account: string;
  // Which of the swap's mints the fee is taken in.
  mode: 'inputMint' | 'outputMint';
}

/**
 * The token account a swap's platform fee is paid to: PLATFORM_FEE_WALLET's associated
 * token account for the input mint, else for the output mint (never the output mint with
 * `inputMintOnly`). An account that does not exist or is frozen, and a mint with a
 * transfer hook program, cannot take the fee; with no usable account the swap carries no fee (null).
 */
export async function platformFeeAccount(
  connection: Connection,
  inputMint: string,
  outputMint: string,
  inputMintOnly: boolean = false,
): Promise<PlatformFeeAccount | null> {
  const feeWallet = new PublicKey(PLATFORM_FEE_WALLET);
  const sides: { mint: PublicKey; mode: PlatformFeeAccount['mode'] }[] = [
    { mint: new PublicKey(inputMint), mode: 'inputMint' },
  ];
  if (!inputMintOnly) sides.push({ mint: new PublicKey(outputMint), mode: 'outputMint' });
  const mintInfos = await connection.getMultipleAccountsInfo(sides.map((s) => s.mint));

  const candidates: { account: PublicKey; programId: PublicKey; mode: PlatformFeeAccount['mode'] }[] = [];
  sides.forEach(({ mint, mode }, i) => {
    const info = mintInfos[i];
    if (!info) return;
    // A mint can carry the extension with no hook program set (PYUSD, USDG): that mint has no hook.
    const hook = getTransferHook(unpackMint(mint, info, info.owner));
    if (hook && !hook.programId.equals(PublicKey.default)) return;
    candidates.push({
      account: getAssociatedTokenAddressSync(mint, feeWallet, false, info.owner),
      programId: info.owner,
      mode,
    });
  });
  if (candidates.length === 0) return null;

  const accountInfos = await connection.getMultipleAccountsInfo(candidates.map((c) => c.account));
  for (let i = 0; i < candidates.length; i++) {
    const info = accountInfos[i];
    const { account, programId, mode } = candidates[i];
    if (!info || !info.owner.equals(programId)) continue;
    if (unpackAccount(account, info, programId).isFrozen) continue;
    return { account: account.toBase58(), mode };
  }
  return null;
}
