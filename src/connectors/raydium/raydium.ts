import {
  Raydium as RaydiumSDK,
  ApiV3PoolInfoConcentratedItem,
  ApiV3PoolInfoStandardItemCpmm,
  AmmRpcData,
  ComputeAmountOutParam,
  CpmmKeys,
  CpmmParsedRpcData,
  PersonalPositionLayout,
  CLMM_PROGRAM_ID,
  DEVNET_PROGRAM_ID,
  getPdaPersonalPositionAddress,
  PoolUtils,
  ClmmKeys,
  ClmmParsedRpcData,
  TxVersion,
  AmmV4Keys,
  AmmV5Keys,
} from '@raydium-io/raydium-sdk-v2';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

import { Solana } from '../../chains/solana/solana';
import { PoolInfo as AmmPoolInfo } from '../../schemas/amm-schema';
import { PoolInfo as ClmmPoolInfo, PositionInfo } from '../../schemas/clmm-schema';
import { httpErrors } from '../../services/error-handler';
import { logger } from '../../services/logger';

import { RaydiumConfig } from './raydium.config';
import { isValidClmm, isValidAmm, isValidCpmm, tickToPrice } from './raydium.utils';

// Chain-read state of a Raydium AMM v4 or CPMM pool, as the SDK's builders take it.
export type RaydiumAmmPool =
  | {
      poolType: 'amm';
      poolInfo: ComputeAmountOutParam['poolInfo'];
      poolKeys: AmmV4Keys | AmmV5Keys;
      rpcData: AmmRpcData;
    }
  | {
      poolType: 'cpmm';
      poolInfo: ApiV3PoolInfoStandardItemCpmm;
      poolKeys: CpmmKeys;
      rpcData: CpmmParsedRpcData;
    };

// Internal type that includes poolType for internal use
interface InternalAmmPoolInfo extends AmmPoolInfo {
  poolType?: 'amm' | 'cpmm';
}

// SPL token account layout: mint at 0..32, owner at 32..64, amount (u64 LE) at 64..72.
const TOKEN_ACCOUNT_OWNER_OFFSET = 32;
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;

/** Return only the mint, so a wallet's whole token ledger does not come back. */
const MINT_SLICE = { offset: 0, length: 32 };

/** Base58 of a u64 little-endian 1 — the balance an NFT holding carries. */
const AMOUNT_ONE_BASE58 = bs58.encode(Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]));

/**
 * Accounts that `walletAddress` owns holding exactly one unit.
 *
 * This is deliberately looser than the old check, which also required the mint to have
 * zero decimals and so meant reading every mint. Letting through a dust balance of one
 * raw unit costs nothing: the personal-position PDA lookup below is what decides whether
 * a mint is really a Raydium position.
 */
const nftHoldingFilters = (walletAddress: string) => [
  { memcmp: { offset: TOKEN_ACCOUNT_OWNER_OFFSET, bytes: walletAddress } },
  { memcmp: { offset: TOKEN_ACCOUNT_AMOUNT_OFFSET, bytes: AMOUNT_ONE_BASE58 } },
];

export class Raydium {
  private static _instances: { [name: string]: Raydium };
  public solana: Solana; // Changed to public for use in route handlers
  public raydiumSDK: RaydiumSDK;
  public config: RaydiumConfig.RootConfig;
  public txVersion: TxVersion;
  private owner?: Keypair;

  private constructor() {
    this.config = RaydiumConfig.config;
    this.solana = null;
    this.txVersion = TxVersion.V0;
  }

  /** Gets singleton instance of Raydium */
  public static async getInstance(network: string): Promise<Raydium> {
    if (!Raydium._instances) {
      Raydium._instances = {};
    }

    if (!Raydium._instances[network]) {
      const instance = new Raydium();
      await instance.init(network);
      Raydium._instances[network] = instance;
    }

    return Raydium._instances[network];
  }

  /** Initializes Raydium instance */
  private async init(network: string) {
    try {
      this.solana = await Solana.getInstance(network);

      // Skip loading owner wallet - it will be provided in each operation
      const raydiumCluster = this.solana.network == `mainnet-beta` ? 'mainnet' : 'devnet';

      // Initialize Raydium SDK with optional owner
      this.raydiumSDK = await RaydiumSDK.load({
        connection: this.solana.connection,
        cluster: raydiumCluster,
        owner: this.owner, // undefined if no wallet present
        disableFeatureCheck: true,
        blockhashCommitment: 'confirmed',
      });

      logger.info('Raydium initialized with no default wallet');
    } catch (error) {
      logger.error('Raydium initialization failed:', error);
      throw error;
    }
  }

  /** Sets the owner for SDK operations */
  public async setOwner(owner: Keypair | PublicKey): Promise<void> {
    // If it's a PublicKey (hardware wallet), we only set it for read operations
    // For transaction building, we'll use the public key but sign externally
    this.owner = owner as Keypair;
    const raydiumCluster = this.solana.network == `mainnet-beta` ? 'mainnet' : 'devnet';

    // For hardware wallets (PublicKey), we need to create a dummy Keypair for SDK initialization
    // The SDK will use this for reading owner's positions, but we'll handle signing separately
    let sdkOwner: Keypair;
    if (owner instanceof PublicKey) {
      // Create a dummy keypair with the same public key for read-only operations
      sdkOwner = Keypair.generate();
      // Override the publicKey getter to return the hardware wallet's public key
      Object.defineProperty(sdkOwner, 'publicKey', {
        get: () => owner,
        configurable: true,
      });
    } else {
      sdkOwner = owner;
    }

    // Reinitialize SDK with the owner
    this.raydiumSDK = await RaydiumSDK.load({
      connection: this.solana.connection,
      cluster: raydiumCluster,
      owner: sdkOwner,
      disableFeatureCheck: true,
      blockhashCommitment: 'confirmed',
    });

    logger.info('Raydium SDK reinitialized with owner');
  }

  async getClmmPoolfromRPC(poolAddress: string): Promise<ClmmParsedRpcData | null> {
    const poolInfoResponse: ClmmParsedRpcData = await this.raydiumSDK.clmm.getRpcClmmPoolInfo({ poolId: poolAddress });
    return poolInfoResponse;
  }

  async getClmmPoolfromAPI(poolAddress: string): Promise<[ApiV3PoolInfoConcentratedItem, ClmmKeys] | null> {
    const poolInfoResponse = await this.raydiumSDK.api.fetchPoolById({
      ids: poolAddress,
    });
    let poolInfo: ApiV3PoolInfoConcentratedItem;
    let poolKeys: ClmmKeys | undefined;

    if (this.solana.network === 'mainnet-beta') {
      const data = await this.raydiumSDK.api.fetchPoolById({
        ids: poolAddress,
      });
      poolInfo = data[0] as ApiV3PoolInfoConcentratedItem;
    } else {
      const data = await this.raydiumSDK.clmm.getPoolInfoFromRpc(poolAddress);
      poolInfo = data.poolInfo;
      poolKeys = data.poolKeys;
    }
    if (!poolInfoResponse || !poolInfoResponse[0]) {
      logger.error('Pool not found for address: ' + poolAddress);
      return null;
    }
    return [poolInfo, poolKeys];
  }

  async getClmmPoolInfo(poolAddress: string): Promise<ClmmPoolInfo | null> {
    let rawPool: ClmmParsedRpcData;
    let vaultABalance: number | null;
    let vaultBBalance: number | null;
    try {
      // PancakeSwap's Solana CLMM is a fork with Raydium's account layout, so a
      // pool decodes here whichever program owns it; only Raydium's are Raydium's.
      const account = await this.solana.connection.getAccountInfo(new PublicKey(poolAddress));
      if (!account || !isValidClmm(account.owner.toBase58())) return null;
      rawPool = await this.getClmmPoolfromRPC(poolAddress);
      vaultABalance = (await this.solana.connection.getTokenAccountBalance(rawPool.vaultA)).value.uiAmount;
      vaultBBalance = (await this.solana.connection.getTokenAccountBalance(rawPool.vaultB)).value.uiAmount;
    } catch (error) {
      logger.debug(`Could not decode ${poolAddress} as Raydium CLMM pool: ${error}`);
      return null;
    }

    // The pool is Raydium's; a fee it cannot read is an error, not a missing field.
    const feePct = await this.readClmmTradeFeePct(rawPool.configId, poolAddress);

    return {
      address: poolAddress,
      baseTokenAddress: rawPool.mintA.toString(),
      quoteTokenAddress: rawPool.mintB.toString(),
      binStep: Number(rawPool.tickSpacing),
      feePct,
      price: Number(rawPool.currentPrice),
      baseTokenAmount: Number(vaultABalance),
      quoteTokenAmount: Number(vaultBBalance),
      activeBinId: Number(rawPool.tickCurrent),
    };
  }

  /** The trade fee, as a percent, from a CLMM AMM config account (millionths at offset 47). */
  private async readClmmTradeFeePct(ammConfig: PublicKey, poolAddress: string): Promise<number> {
    let configAccount;
    try {
      configAccount = await this.solana.connection.getAccountInfo(ammConfig);
    } catch (e) {
      throw new Error(`could not read Raydium CLMM config ${ammConfig} for pool ${poolAddress}: ${e?.message ?? e}`);
    }
    if (!configAccount) {
      throw new Error(`could not read Raydium CLMM config ${ammConfig} for pool ${poolAddress}: account not found`);
    }
    return configAccount.data.readUInt32LE(47) / 10000;
  }

  /**
   * The CLMM program that owns this network's positions.
   *
   * Personal-position PDAs are derived from it, so using the mainnet id on devnet
   * derives addresses that do not exist and silently reports no positions.
   */
  private get clmmProgramId(): PublicKey {
    return this.solana.network === 'mainnet-beta' ? CLMM_PROGRAM_ID : DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID;
  }

  async getClmmPosition(positionAddress: string): Promise<any> {
    const positionNftMint = new PublicKey(positionAddress);
    const positionPubKey = getPdaPersonalPositionAddress(this.clmmProgramId, positionNftMint).publicKey;
    const positionAccount = await this.solana.connection.getAccountInfo(new PublicKey(positionPubKey));

    if (!positionAccount) {
      logger.warn(`Position account not found: ${positionAddress}`);
      return null;
    }

    const position = PersonalPositionLayout.decode(positionAccount.data);
    return position;
  }

  async getPositionInfo(positionAddress: string): Promise<PositionInfo | null> {
    // Validate position address
    try {
      new PublicKey(positionAddress);
    } catch {
      throw httpErrors.badRequest(`Invalid position address: ${positionAddress}`);
    }

    try {
      const position = await this.getClmmPosition(positionAddress);

      // Handle closed/burned positions - return null instead of throwing
      if (!position) {
        logger.debug(`Position not found or closed: ${positionAddress}`);
        return null;
      }

      const poolIdString = position.poolId.toBase58();
      const [poolInfo] = await this.getClmmPoolfromAPI(poolIdString);

      const epochInfo = await this.solana.connection.getEpochInfo();

      const priceLower = tickToPrice(position.tickLower, poolInfo.mintA.decimals, poolInfo.mintB.decimals);
      const priceUpper = tickToPrice(position.tickUpper, poolInfo.mintA.decimals, poolInfo.mintB.decimals);

      const amounts = await PoolUtils.getAmountsFromLiquidity({
        poolInfo,
        tickLower: position.tickLower,
        tickUpper: position.tickUpper,
        liquidity: position.liquidity,
        slippage: 0,
        add: false,
        epochInfo,
      });
      const { amountA, amountB } = amounts;

      return {
        address: positionAddress,
        poolAddress: poolIdString,
        baseTokenAddress: poolInfo.mintA.address,
        quoteTokenAddress: poolInfo.mintB.address,
        lowerPrice: priceLower.toNumber(),
        upperPrice: priceUpper.toNumber(),
        price: Number(poolInfo.price),
        baseTokenAmount: Number(amountA.amount) / 10 ** Number(poolInfo.mintA.decimals),
        quoteTokenAmount: Number(amountB.amount) / 10 ** Number(poolInfo.mintB.decimals),
        // the position account stores fees owed in raw units, like the amounts above (#754)
        baseFeeAmount: Number(position.tokenFeesOwedA.toString()) / 10 ** Number(poolInfo.mintA.decimals),
        quoteFeeAmount: Number(position.tokenFeesOwedB.toString()) / 10 ** Number(poolInfo.mintB.decimals),
        lowerBinId: position.tickLower,
        upperBinId: position.tickUpper,
      };
    } catch (error) {
      logger.error('Error in getPositionInfo:', error);
      return null;
    }
  }

  /**
   * Lists the CLMM positions held by an arbitrary wallet address.
   *
   * Read-only: it enumerates the owner's position NFTs on-chain rather than going
   * through the SDK's `owner`, so the address does not have to be a wallet that
   * Gateway has stored.
   */
  async getPositionsForWalletAddress(walletAddress: string): Promise<PositionInfo[]> {
    // Validates the address and normalises it to the canonical base58 the memcmp wants.
    const owner = new PublicKey(walletAddress).toBase58();

    // Raydium position NFTs are minted under either the SPL Token or Token-2022 program.
    //
    // The filtering happens on the node, not here. Asking for the owner's token accounts
    // and sifting them locally means the node ships every account the address holds:
    // `getParsedTokenAccountsByOwner` renders each as verbose JSON and an exchange-scale
    // address produces ~200MB, which times out; the unparsed form is about a tenth of that
    // and still overflowed V8's maximum string length on the same address. A memcmp on the
    // balance asks the node for only the NFT-shaped accounts, and dataSlice trims each
    // reply to the mint — 1011 accounts in ~3s for that same address. The filters are what
    // keep this affordable, and both the default public endpoint and the paid providers
    // serve it; it is an unfiltered getProgramAccounts on the token program that they
    // refuse.
    const [splTokenAccounts, token2022Accounts] = await Promise.all([
      this.solana.connection.getProgramAccounts(TOKEN_PROGRAM_ID, {
        dataSlice: MINT_SLICE,
        // Classic token accounts are always exactly 165 bytes.
        filters: [{ dataSize: 165 }, ...nftHoldingFilters(owner)],
      }),
      this.solana.connection.getProgramAccounts(TOKEN_2022_PROGRAM_ID, {
        dataSlice: MINT_SLICE,
        // No dataSize here: Token-2022 accounts grow past 165 bytes with each extension,
        // so pinning the size would silently skip every position NFT that carries one.
        filters: nftHoldingFilters(owner),
      }),
    ]);

    // dataSlice left exactly the mint in each account's data.
    const nftMints = [...splTokenAccounts, ...token2022Accounts].map(({ account }) =>
      new PublicKey(account.data).toBase58(),
    );

    logger.debug(`Found ${nftMints.length} NFT(s) for wallet ${walletAddress}, checking for Raydium CLMM positions`);

    // Keep only the NFTs whose personal-position PDA actually exists on this
    // network's CLMM program
    const positionMints: string[] = [];
    const chunkSize = 100; // getMultipleAccountsInfo limit
    for (let i = 0; i < nftMints.length; i += chunkSize) {
      const chunk = nftMints.slice(i, i + chunkSize);
      const positionAddresses = chunk.map(
        (mint) => getPdaPersonalPositionAddress(this.clmmProgramId, new PublicKey(mint)).publicKey,
      );
      const accounts = await this.solana.connection.getMultipleAccountsInfo(positionAddresses);
      accounts.forEach((account, index) => {
        if (account) {
          positionMints.push(chunk[index]);
        }
      });
    }

    // Read the positions a few at a time. Each getPositionInfo is several round trips, so
    // one after another a wallet with many positions spends minutes here; unbounded
    // Promise.all instead rate-limits the node. Order follows positionMints so the
    // response does not reshuffle between calls.
    const positions: PositionInfo[] = [];
    const readConcurrency = 8;
    for (let i = 0; i < positionMints.length; i += readConcurrency) {
      const batch = positionMints.slice(i, i + readConcurrency);
      const read = await Promise.all(batch.map((mint) => this.getPositionInfo(mint)));
      positions.push(...read.filter((position): position is PositionInfo => Boolean(position)));
    }

    return positions;
  }

  /**
   * Which Raydium program owns an AMM pool, read from the pool account's owner on-chain.
   * Throws for a missing account or one owned by any program other than AMM v4 / CPMM.
   */
  async getAmmPoolType(poolAddress: string): Promise<'amm' | 'cpmm'> {
    const account = await this.solana.connection.getAccountInfo(new PublicKey(poolAddress));
    if (!account) {
      throw httpErrors.notFound(`Pool account not found: ${poolAddress}`);
    }
    const owner = account.owner.toBase58();
    if (isValidAmm(owner)) return 'amm';
    if (isValidCpmm(owner)) return 'cpmm';
    throw httpErrors.badRequest(
      `Pool ${poolAddress} is owned by program ${owner}, which is neither Raydium AMM v4 nor Raydium CPMM`,
    );
  }

  /**
   * Pool state for quoting and building, read from the chain — never Raydium's HTTP API,
   * which lags the chain and knows nothing of a forked cluster's state.
   */
  async getAmmPoolFromRpc(poolAddress: string): Promise<RaydiumAmmPool> {
    const poolType = await this.getAmmPoolType(poolAddress);
    if (poolType === 'amm') {
      const { poolInfo, poolKeys, poolRpcData } = await this.raydiumSDK.liquidity.getPoolInfoFromRpc({
        poolId: poolAddress,
      });
      return { poolType, poolInfo, poolKeys, rpcData: poolRpcData };
    }
    const { poolInfo, poolKeys, rpcData } = await this.raydiumSDK.cpmm.getPoolInfoFromRpc(poolAddress);
    return { poolType, poolInfo, poolKeys, rpcData };
  }

  // AMM Pool Methods
  async getAmmPoolInfo(poolAddress: string): Promise<InternalAmmPoolInfo> {
    const poolType = await this.getAmmPoolType(poolAddress);
    if (poolType === 'amm') {
      const rawPool = (await this.raydiumSDK.liquidity.getRpcPoolInfos([poolAddress]))[poolAddress];
      return {
        address: poolAddress,
        baseTokenAddress: rawPool.baseMint.toString(),
        quoteTokenAddress: rawPool.quoteMint.toString(),
        // feePct is a PERCENT on every other surface (getClmmPoolInfo above, Meteora,
        // Orca), so the numerator/denominator ratio — a fraction — is scaled to match.
        // Unscaled this reported 0.0025 for a pool charging 0.25%, and consumers render
        // the field literally.
        feePct: (Number(rawPool.tradeFeeNumerator) / Number(rawPool.tradeFeeDenominator)) * 100,
        price: Number(rawPool.poolPrice),
        baseTokenAmount: Number(rawPool.mintAAmount) / 10 ** Number(rawPool.baseDecimal),
        quoteTokenAmount: Number(rawPool.mintBAmount) / 10 ** Number(rawPool.quoteDecimal),
        poolType,
      };
    }

    const rawPool = (await this.raydiumSDK.cpmm.getRpcPoolInfos([poolAddress], true))[poolAddress];
    return {
      address: poolAddress,
      baseTokenAddress: rawPool.mintA.toString(),
      quoteTokenAddress: rawPool.mintB.toString(),
      // CPMM's tradeFeeRate is in millionths (2500 = 0.25%); /10000 yields the percent,
      // the same conversion getClmmPoolInfo applies to the CLMM config's rate.
      feePct: Number(rawPool.configInfo.tradeFeeRate) / 10000,
      price: Number(rawPool.poolPrice),
      baseTokenAmount: Number(rawPool.baseReserve) / 10 ** Number(rawPool.mintDecimalA),
      quoteTokenAmount: Number(rawPool.quoteReserve) / 10 ** Number(rawPool.mintDecimalB),
      poolType,
    };
  }
}
