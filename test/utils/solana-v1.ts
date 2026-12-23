import {
  address,
  appendTransactionMessageInstruction,
  Blockhash,
  compileTransaction,
  createTransactionMessage,
  getTransactionEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit-v8';

/** An unsigned version-1 transaction in wire format, with a 400,000 compute unit limit. */
export function buildV1Transaction(feePayer: string, otherSigners: string[] = []): Uint8Array {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: 'BAcZSSo7dNxLaAiXBmMXkq8gbeX35g7i2HyFnUQgTeiv' as Blockhash, lastValidBlockHeight: 10n },
        m,
      ),
    (m) => setTransactionMessageConfig({ computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 1_000_000 }, m),
    (m) =>
      appendTransactionMessageInstruction(
        {
          programAddress: address('BLXJD1miMgFTjCNR9B9KRPnhXMQZQaANvC7EGRVeTphD'),
          // Role 2: read-only signer
          accounts: otherSigners.map((signer) => ({ address: address(signer), role: 2 })),
          data: Uint8Array.from([1, 2, 3]),
        },
        m,
      ),
  );
  return Uint8Array.from(getTransactionEncoder().encode(compileTransaction(message)));
}
