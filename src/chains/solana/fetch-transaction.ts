import { Connection, PublicKey } from '@solana/web3.js';

/** JSON-RPC error for a transaction newer than the requested maxSupportedTransactionVersion. */
const UNSUPPORTED_TRANSACTION_VERSION = -32015;

/**
 * Read a transaction of any version, or null when it is not visible yet.
 *
 * web3.js 1.x rejects a version-1 transaction whatever maxSupportedTransactionVersion says:
 * asked for 0 the RPC refuses, asked for 1 its own response schema does. Those are read with
 * a raw request instead, with the account keys turned back into the PublicKeys web3.js would
 * have returned. `meta` has the same shape in every version.
 */
export async function fetchTransaction(
  connection: Connection,
  signature: string,
  parsed: boolean = false,
): Promise<any | null> {
  try {
    return parsed
      ? await connection.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0 })
      : await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  } catch (error: any) {
    if (error?.code !== UNSUPPORTED_TRANSACTION_VERSION) throw error;
  }

  // web3.js has no public method for a raw JSON-RPC request.
  const res = await (connection as any)._rpcRequest('getTransaction', [
    signature,
    { encoding: parsed ? 'jsonParsed' : 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 },
  ]);
  if (res.error) throw new Error(`failed to get transaction ${signature}: ${res.error.message}`);
  const message = res.result?.transaction?.message;
  if (message) {
    message.accountKeys = message.accountKeys.map((key: any) =>
      parsed ? { ...key, pubkey: new PublicKey(key.pubkey) } : new PublicKey(key),
    );
  }
  return res.result;
}
