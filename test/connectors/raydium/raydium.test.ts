import { Keypair, Connection, PublicKey } from '@solana/web3.js';

// Mock Raydium SDK constants before importing modules that use them
jest.mock('@raydium-io/raydium-sdk-v2', () => {
  const { PublicKey } = require('@solana/web3.js');
  return {
    Raydium: {
      load: jest.fn(),
    },
    TxVersion: {
      V0: 'V0',
    },
    AMM_V4: new PublicKey('675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'),
    AMM_STABLE: new PublicKey('5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h'),
    CLMM_PROGRAM_ID: new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'),
    CREATE_CPMM_POOL_PROGRAM: new PublicKey('CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW'),
    DEV_CREATE_CPMM_POOL_PROGRAM: new PublicKey('CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW'),
    DEVNET_PROGRAM_ID: {
      AMM_V4: new PublicKey('675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'),
      AMM_STABLE: new PublicKey('5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h'),
      // The real devnet CLMM program, not a copy of mainnet's — position PDAs are
      // derived from it, so a test that mocked both to the same value could not
      // catch the network being ignored.
      CLMM_PROGRAM_ID: new PublicKey('devi51mZmdwUJGU9hjN27vEz64Gps7uUefqxg27EAtH'),
    },
    PositionInfoLayout: {
      decode: jest.fn(),
    },
    TickUtils: {
      getTickPrice: jest.fn(),
    },
    PositionUtils: {
      getAmountsFromLiquidity: jest.fn(),
    },
    getPdaPersonalPositionAddress: jest.fn(),
  };
});

// Mock all dependencies
jest.mock('../../../src/chains/solana/solana');
jest.mock('../../../src/connectors/raydium/raydium.config');
jest.mock('../../../src/services/logger');
jest.mock('../../../src/connectors/raydium/raydium.utils', () => ({
  isValidClmm: jest.fn().mockReturnValue(true),
  isValidAmm: jest.fn().mockReturnValue(true),
  isValidCpmm: jest.fn().mockReturnValue(true),
}));

// Import after mocks
import {
  CLMM_PROGRAM_ID,
  Raydium as RaydiumSDK,
  TxVersion,
  getPdaPersonalPositionAddress,
} from '@raydium-io/raydium-sdk-v2';

import { Solana } from '../../../src/chains/solana/solana';
import { Raydium } from '../../../src/connectors/raydium/raydium';
import { RaydiumConfig } from '../../../src/connectors/raydium/raydium.config';
import { isValidClmm } from '../../../src/connectors/raydium/raydium.utils';
import { logger } from '../../../src/services/logger';

describe('Raydium', () => {
  let mockSolanaInstance: any;
  let mockConnection: any;
  let mockRaydiumSDK: any;
  let mockOwner: Keypair;

  beforeEach(() => {
    jest.clearAllMocks();

    // Mock Solana instance
    mockConnection = {
      getEpochInfo: jest.fn().mockResolvedValue({ epoch: 100, slotIndex: 0 }),
      getAccountInfo: jest.fn().mockResolvedValue(null),
      getTokenAccountBalance: jest.fn().mockResolvedValue({
        value: { uiAmount: 100, amount: '100000000', decimals: 9 },
      }),
    };

    mockSolanaInstance = {
      connection: mockConnection,
      network: 'mainnet-beta',
      getWallet: jest.fn().mockResolvedValue(mockOwner),
    };

    (Solana.getInstance as jest.Mock).mockResolvedValue(mockSolanaInstance);

    // Mock RaydiumConfig
    (RaydiumConfig.config as any) = {
      slippagePct: 1,
    };

    // Mock owner keypair
    mockOwner = Keypair.generate();

    // Mock Raydium SDK
    mockRaydiumSDK = {
      clmm: {
        getRpcClmmPoolInfo: jest.fn(),
        getPoolInfoFromRpc: jest.fn(),
      },
      api: {
        fetchPoolById: jest.fn(),
      },
      liquidity: {
        getPoolInfoFromRpc: jest.fn(),
        getRpcPoolInfos: jest.fn(),
        computeAmountOut: jest.fn(),
        computeAmountIn: jest.fn(),
      },
      cpmm: {
        getRpcPoolInfos: jest.fn(),
      },
    };

    (RaydiumSDK.load as jest.Mock).mockResolvedValue(mockRaydiumSDK);

    // Clear singleton instances
    (Raydium as any)._instances = {};

    // Mock logger
    (logger.info as jest.Mock).mockImplementation(() => {});
    (logger.error as jest.Mock).mockImplementation(() => {});
    (logger.warn as jest.Mock).mockImplementation(() => {});
  });

  describe('getInstance', () => {
    it('should create and return a singleton instance for a network', async () => {
      const instance1 = await Raydium.getInstance('mainnet-beta');
      const instance2 = await Raydium.getInstance('mainnet-beta');

      expect(instance1).toBe(instance2);
      expect(Solana.getInstance).toHaveBeenCalledWith('mainnet-beta');
      expect(RaydiumSDK.load).toHaveBeenCalledTimes(1);
    });

    it('should create different instances for different networks', async () => {
      const mainnetInstance = await Raydium.getInstance('mainnet-beta');

      // Update mock for devnet
      mockSolanaInstance.network = 'devnet';

      const devnetInstance = await Raydium.getInstance('devnet');

      expect(mainnetInstance).not.toBe(devnetInstance);
      expect(RaydiumSDK.load).toHaveBeenCalledTimes(2);
    });

    it('should initialize SDK without owner by default', async () => {
      await Raydium.getInstance('mainnet-beta');

      expect(RaydiumSDK.load).toHaveBeenCalledWith({
        connection: mockConnection,
        cluster: 'mainnet',
        owner: undefined,
        disableFeatureCheck: true,
        blockhashCommitment: 'confirmed',
      });
      expect(logger.info).toHaveBeenCalledWith('Raydium initialized with no default wallet');
    });

    it('should use devnet cluster for devnet network', async () => {
      mockSolanaInstance.network = 'devnet';
      await Raydium.getInstance('devnet');

      expect(RaydiumSDK.load).toHaveBeenCalledWith({
        connection: mockConnection,
        cluster: 'devnet',
        owner: undefined,
        disableFeatureCheck: true,
        blockhashCommitment: 'confirmed',
      });
    });

    it('should handle initialization errors', async () => {
      const mockError = new Error('Failed to connect');
      (RaydiumSDK.load as jest.Mock).mockRejectedValueOnce(mockError);

      await expect(Raydium.getInstance('mainnet-beta')).rejects.toThrow('Failed to connect');
      expect(logger.error).toHaveBeenCalledWith('Raydium initialization failed:', mockError);
    });
  });

  describe('setOwner', () => {
    let raydiumInstance: Raydium;

    beforeEach(async () => {
      raydiumInstance = await Raydium.getInstance('mainnet-beta');
      // Clear the mock calls from initialization
      jest.clearAllMocks();
    });

    it('should reinitialize SDK with owner', async () => {
      await raydiumInstance.setOwner(mockOwner);

      expect(RaydiumSDK.load).toHaveBeenCalledWith({
        connection: mockConnection,
        cluster: 'mainnet',
        owner: mockOwner,
        disableFeatureCheck: true,
        blockhashCommitment: 'confirmed',
      });
      expect(logger.info).toHaveBeenCalledWith('Raydium SDK reinitialized with owner');
    });

    it('should handle setOwner errors', async () => {
      const mockError = new Error('Failed to reinitialize');
      (RaydiumSDK.load as jest.Mock).mockRejectedValueOnce(mockError);

      await expect(raydiumInstance.setOwner(mockOwner)).rejects.toThrow('Failed to reinitialize');
    });

    it('should use correct cluster for devnet', async () => {
      mockSolanaInstance.network = 'devnet';
      const devnetInstance = await Raydium.getInstance('devnet');
      jest.clearAllMocks();

      await devnetInstance.setOwner(mockOwner);

      expect(RaydiumSDK.load).toHaveBeenCalledWith({
        connection: mockConnection,
        cluster: 'devnet',
        owner: mockOwner,
        disableFeatureCheck: true,
        blockhashCommitment: 'confirmed',
      });
    });
  });

  describe('pool methods', () => {
    let raydiumInstance: Raydium;

    beforeEach(async () => {
      raydiumInstance = await Raydium.getInstance('mainnet-beta');
    });

    describe('getClmmPoolInfo', () => {
      it('should return CLMM pool info', async () => {
        const mockPoolAddress = '2QdhepnKRTLjjSqPL1PtKNwqrUkoLee5Gqs8bvZhRdMv';
        const mockRpcData = {
          mintA: { toString: () => 'token-a' },
          mintB: { toString: () => 'token-b' },
          tickSpacing: 64,
          tickCurrent: 100,
          currentPrice: '150.5',
          vaultA: 'vault-a',
          vaultB: 'vault-b',
          ammConfig: 'config-address',
        };

        // The AMM config account carries the trade fee rate, in millionths, at offset 47.
        const configData = Buffer.alloc(100);
        configData.writeUInt32LE(2500, 47);

        mockRaydiumSDK.clmm.getRpcClmmPoolInfo.mockResolvedValue(mockRpcData);
        mockConnection.getAccountInfo
          .mockResolvedValueOnce({ owner: CLMM_PROGRAM_ID, data: Buffer.alloc(0) })
          .mockResolvedValueOnce({ owner: CLMM_PROGRAM_ID, data: configData });
        mockConnection.getTokenAccountBalance
          .mockResolvedValueOnce({ value: { uiAmount: 1000 } })
          .mockResolvedValueOnce({ value: { uiAmount: 150500 } });

        const result = await raydiumInstance.getClmmPoolInfo(mockPoolAddress);

        expect(mockConnection.getAccountInfo).toHaveBeenLastCalledWith('config-address');
        expect(result).toEqual({
          address: mockPoolAddress,
          baseTokenAddress: 'token-a',
          quoteTokenAddress: 'token-b',
          binStep: 64,
          feePct: 0.25,
          price: 150.5,
          baseTokenAmount: 1000,
          quoteTokenAmount: 150500,
          activeBinId: 100,
        });
      });

      it('should not read a pool another program owns, though it decodes as one', async () => {
        // PancakeSwap's Solana CLMM shares Raydium's account layout.
        mockRaydiumSDK.clmm.getRpcClmmPoolInfo.mockClear();
        (isValidClmm as jest.Mock).mockReturnValueOnce(false);
        mockConnection.getAccountInfo.mockResolvedValue({
          owner: new PublicKey('HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq'),
          data: Buffer.alloc(1544),
        });

        const result = await raydiumInstance.getClmmPoolInfo('4QU2NpRaqmKMvPSwVKQDeW4V6JFEKJdkzbzdauumD9qN');

        expect(result).toBeNull();
        expect(isValidClmm).toHaveBeenCalledWith('HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq');
        expect(mockRaydiumSDK.clmm.getRpcClmmPoolInfo).not.toHaveBeenCalled();
      });

      it('throws, naming the config and the pool, when the AMM config read fails', async () => {
        const poolAddress = '2QdhepnKRTLjjSqPL1PtKNwqrUkoLee5Gqs8bvZhRdMv';
        mockRaydiumSDK.clmm.getRpcClmmPoolInfo.mockResolvedValue({ ammConfig: 'config-address' });
        mockConnection.getAccountInfo
          .mockResolvedValueOnce({ owner: CLMM_PROGRAM_ID, data: Buffer.alloc(0) })
          .mockRejectedValueOnce(new Error('429 Too Many Requests'));

        await expect(raydiumInstance.getClmmPoolInfo(poolAddress)).rejects.toThrow(
          `could not read Raydium CLMM config config-address for pool ${poolAddress}: 429 Too Many Requests`,
        );
      });

      it('throws when the AMM config account does not exist', async () => {
        const poolAddress = '2QdhepnKRTLjjSqPL1PtKNwqrUkoLee5Gqs8bvZhRdMv';
        mockRaydiumSDK.clmm.getRpcClmmPoolInfo.mockResolvedValue({ ammConfig: 'config-address' });
        mockConnection.getAccountInfo
          .mockResolvedValueOnce({ owner: CLMM_PROGRAM_ID, data: Buffer.alloc(0) })
          .mockResolvedValueOnce(null);

        await expect(raydiumInstance.getClmmPoolInfo(poolAddress)).rejects.toThrow(
          `could not read Raydium CLMM config config-address for pool ${poolAddress}: account not found`,
        );
      });

      it('should handle pool not found', async () => {
        mockRaydiumSDK.clmm.getRpcClmmPoolInfo.mockRejectedValue(new Error('Pool not found'));

        const result = await raydiumInstance.getClmmPoolInfo('invalid-pool');

        expect(result).toBeNull();
        expect(logger.debug).toHaveBeenCalled();
      });
    });

    describe('getAmmPoolInfo', () => {
      const AMM_V4 = new PublicKey('675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8');
      const CPMM = new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');

      it('should return AMM pool info', async () => {
        const { isValidAmm, isValidCpmm } = require('../../../src/connectors/raydium/raydium.utils');
        isValidAmm.mockReturnValue(true);
        isValidCpmm.mockReturnValue(false);

        const mockPoolAddress = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
        mockConnection.getAccountInfo.mockResolvedValue({ owner: AMM_V4, data: Buffer.alloc(0) });
        mockRaydiumSDK.liquidity.getRpcPoolInfos.mockResolvedValue({
          [mockPoolAddress]: {
            baseMint: { toString: () => 'base-token' },
            quoteMint: { toString: () => 'quote-token' },
            tradeFeeNumerator: 25,
            tradeFeeDenominator: 10000,
            poolPrice: '100',
            mintAAmount: '1000000000',
            mintBAmount: '100000000',
            baseDecimal: 9,
            quoteDecimal: 6,
          },
        });

        const result = await raydiumInstance.getAmmPoolInfo(mockPoolAddress);

        expect(isValidAmm).toHaveBeenCalledWith(AMM_V4.toBase58());
        expect(result).toEqual({
          address: mockPoolAddress,
          baseTokenAddress: 'base-token',
          quoteTokenAddress: 'quote-token',
          // 25/10000 is the fraction; feePct is a percent, so 0.25% (GW-2).
          feePct: 0.25,
          price: 100,
          baseTokenAmount: 1,
          quoteTokenAmount: 100,
          poolType: 'amm',
        });
      });

      it('should return CPMM pool info', async () => {
        const { isValidAmm, isValidCpmm } = require('../../../src/connectors/raydium/raydium.utils');
        isValidAmm.mockReturnValue(false);
        isValidCpmm.mockReturnValue(true);

        const mockPoolAddress = '47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4';
        mockConnection.getAccountInfo.mockResolvedValue({ owner: CPMM, data: Buffer.alloc(0) });
        mockRaydiumSDK.cpmm.getRpcPoolInfos.mockResolvedValue({
          [mockPoolAddress]: {
            mintA: { toString: () => 'base-token' },
            mintB: { toString: () => 'quote-token' },
            configInfo: { tradeFeeRate: 30 },
            poolPrice: '200',
            baseReserve: '2000000000',
            quoteReserve: '400000000',
            mintDecimalA: 9,
            mintDecimalB: 6,
          },
        });

        const result = await raydiumInstance.getAmmPoolInfo(mockPoolAddress);

        // The fee lives on the config account, so the read asks for it.
        expect(mockRaydiumSDK.cpmm.getRpcPoolInfos).toHaveBeenCalledWith([mockPoolAddress], true);
        expect(result).toEqual({
          address: mockPoolAddress,
          baseTokenAddress: 'base-token',
          quoteTokenAddress: 'quote-token',
          // CPMM tradeFeeRate is in millionths, so the mock's 30 is 0.003% (GW-2).
          feePct: 0.003,
          price: 200,
          baseTokenAmount: 2,
          quoteTokenAmount: 400,
          poolType: 'cpmm',
        });
      });
    });

    describe('getAmmPoolFromRpc', () => {
      const poolAddress = '47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4';

      it('reads a CPMM pool with cpmm.getPoolInfoFromRpc, chosen by the account owner', async () => {
        const { isValidAmm, isValidCpmm } = require('../../../src/connectors/raydium/raydium.utils');
        isValidAmm.mockReturnValue(false);
        isValidCpmm.mockReturnValue(true);
        const owner = new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
        mockConnection.getAccountInfo.mockResolvedValue({ owner, data: Buffer.alloc(0) });
        const fromRpc = { poolInfo: { id: poolAddress }, poolKeys: { id: poolAddress }, rpcData: { lpAmount: 1 } };
        mockRaydiumSDK.cpmm.getPoolInfoFromRpc = jest.fn().mockResolvedValue(fromRpc);

        const pool = await raydiumInstance.getAmmPoolFromRpc(poolAddress);

        expect(isValidCpmm).toHaveBeenCalledWith(owner.toBase58());
        expect(mockRaydiumSDK.cpmm.getPoolInfoFromRpc).toHaveBeenCalledWith(poolAddress);
        expect(mockRaydiumSDK.liquidity.getPoolInfoFromRpc).not.toHaveBeenCalled();
        expect(mockRaydiumSDK.api.fetchPoolById).not.toHaveBeenCalled();
        expect(pool).toEqual({ poolType: 'cpmm', ...fromRpc });
      });

      it('reads an AMM v4 pool with liquidity.getPoolInfoFromRpc, chosen by the account owner', async () => {
        const { isValidAmm, isValidCpmm } = require('../../../src/connectors/raydium/raydium.utils');
        isValidAmm.mockReturnValue(true);
        isValidCpmm.mockReturnValue(false);
        mockConnection.getAccountInfo.mockResolvedValue({
          owner: new PublicKey('675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'),
          data: Buffer.alloc(0),
        });
        mockRaydiumSDK.liquidity.getPoolInfoFromRpc.mockResolvedValue({
          poolInfo: { id: poolAddress },
          poolKeys: { id: poolAddress },
          poolRpcData: { lpReserve: 1 },
        });

        const pool = await raydiumInstance.getAmmPoolFromRpc(poolAddress);

        expect(mockRaydiumSDK.liquidity.getPoolInfoFromRpc).toHaveBeenCalledWith({ poolId: poolAddress });
        expect(mockRaydiumSDK.api.fetchPoolById).not.toHaveBeenCalled();
        expect(pool).toEqual({
          poolType: 'amm',
          poolInfo: { id: poolAddress },
          poolKeys: { id: poolAddress },
          rpcData: { lpReserve: 1 },
        });
      });

      it('refuses a pool owned by neither AMM v4 nor CPMM', async () => {
        const { isValidAmm, isValidCpmm } = require('../../../src/connectors/raydium/raydium.utils');
        isValidAmm.mockReturnValue(false);
        isValidCpmm.mockReturnValue(false);
        mockConnection.getAccountInfo.mockResolvedValue({
          owner: new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'),
          data: Buffer.alloc(0),
        });

        await expect(raydiumInstance.getAmmPoolFromRpc(poolAddress)).rejects.toThrow(
          'owned by program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK, which is neither Raydium AMM v4 nor Raydium CPMM',
        );
      });

      it('refuses a pool account that does not exist', async () => {
        mockConnection.getAccountInfo.mockResolvedValue(null);

        await expect(raydiumInstance.getAmmPoolFromRpc(poolAddress)).rejects.toThrow(
          `Pool account not found: ${poolAddress}`,
        );
      });
    });
  });

  describe('getPositionInfo', () => {
    // #754: the position account stores fees owed in raw units; position-info passed them on
    // as-is beside token amounts in token units. Figures from position B43WXj… on SOL/USDC:
    // 393,110 lamports and 363,263 micro-USDC owed.
    it('reports fees owed in token units, like the token amounts', async () => {
      const { PositionInfoLayout, TickUtils, PositionUtils } = jest.requireMock('@raydium-io/raydium-sdk-v2');
      const BN = require('bn.js');
      const poolId = new PublicKey('3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv');
      const raydiumInstance = await Raydium.getInstance('mainnet-beta');
      jest.spyOn(raydiumInstance, 'getClmmPosition').mockResolvedValue({
        poolId,
        tickLower: -10,
        tickUpper: 10,
        liquidity: new BN(1),
        tokenFeesOwedA: new BN(393110),
        tokenFeesOwedB: new BN(363263),
      } as any);
      jest.spyOn(raydiumInstance, 'getClmmPoolfromAPI').mockResolvedValue([
        {
          mintA: { address: 'So11111111111111111111111111111111111111112', decimals: 9 },
          mintB: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
          price: 72.67,
        },
      ] as any);
      (TickUtils.getTickPrice as jest.Mock).mockReturnValue({ price: 72 });
      (PositionUtils.getAmountsFromLiquidity as jest.Mock).mockReturnValue({
        amountA: { amount: new BN(658419051116) },
        amountB: { amount: new BN(49271529674) },
      });
      (PositionInfoLayout.decode as jest.Mock).mockReturnValue({});

      const info = await raydiumInstance.getPositionInfo('B43WXjY9P1g6qoS8QAnZCH4gNDNhHYywrQw8Y6USRV5a');

      expect(info.baseTokenAmount).toBe(658.419051116);
      expect(info.baseFeeAmount).toBe(0.00039311);
      expect(info.quoteFeeAmount).toBe(0.363263);
    });
  });

  describe('getPositionsForWalletAddress', () => {
    const walletAddress = 'BPgNwGDBiRuaAKuRQLpXC9rCiw5FfJDDdTunDEmtN6VF';
    const positionNft = '7YttLkHDoNj9wyDur5pM1ejNaAvT9X4eqaYcHQqtj2G5';
    const plainNft = '8YttLkHDoNj9wyDur5pM1ejNaAvT9X4eqaYcHQqtj2G6';

    // The connector asks the node for owner-and-balance-filtered accounts and slices the
    // reply down to the mint, so each account's `data` is exactly the 32-byte mint. The
    // node does the filtering; a fungible balance never reaches the connector at all.
    const slicedToMint = (mint: string) => ({ account: { data: Buffer.from(new PublicKey(mint).toBytes()) } });

    beforeEach(() => {
      mockConnection.getProgramAccounts = jest.fn().mockImplementation(async (programId: PublicKey) => {
        // Only the SPL Token program holds NFTs in this fixture
        const isSplToken = programId.toBase58() === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
        return isSplToken ? [slicedToMint(positionNft), slicedToMint(plainNft)] : [];
      });

      (getPdaPersonalPositionAddress as jest.Mock).mockImplementation((_programId, nftMint) => ({
        publicKey: nftMint,
      }));

      // Only the first NFT has a personal-position account on the CLMM program
      mockConnection.getMultipleAccountsInfo = jest
        .fn()
        .mockImplementation(async (addresses: PublicKey[]) =>
          addresses.map((address) => (address.toBase58() === positionNft ? { data: Buffer.alloc(0) } : null)),
        );
    });

    it('should list positions without requiring a wallet stored in Gateway', async () => {
      const raydiumInstance = await Raydium.getInstance('mainnet-beta');
      const getPositionInfo = jest
        .spyOn(raydiumInstance, 'getPositionInfo')
        .mockResolvedValue({ address: positionNft } as any);

      const positions = await raydiumInstance.getPositionsForWalletAddress(walletAddress);

      expect(positions).toEqual([{ address: positionNft }]);
      expect(getPositionInfo).toHaveBeenCalledTimes(1);
      expect(getPositionInfo).toHaveBeenCalledWith(positionNft);
      // The address is never looked up in the wallet store
      expect(mockSolanaInstance.getWallet).not.toHaveBeenCalled();
    });

    it('should return an empty array when the wallet holds no positions', async () => {
      mockConnection.getMultipleAccountsInfo = jest
        .fn()
        .mockImplementation(async (addresses: PublicKey[]) => addresses.map(() => null));

      const raydiumInstance = await Raydium.getInstance('mainnet-beta');
      const getPositionInfo = jest.spyOn(raydiumInstance, 'getPositionInfo');

      await expect(raydiumInstance.getPositionsForWalletAddress(walletAddress)).resolves.toEqual([]);
      expect(getPositionInfo).not.toHaveBeenCalled();
    });

    it('should skip positions that resolve to null (closed positions)', async () => {
      const raydiumInstance = await Raydium.getInstance('mainnet-beta');
      jest.spyOn(raydiumInstance, 'getPositionInfo').mockResolvedValue(null);

      await expect(raydiumInstance.getPositionsForWalletAddress(walletAddress)).resolves.toEqual([]);
    });

    it('should reject an invalid wallet address', async () => {
      const raydiumInstance = await Raydium.getInstance('mainnet-beta');

      await expect(raydiumInstance.getPositionsForWalletAddress('not-a-wallet')).rejects.toThrow();
    });

    // Personal-position PDAs are derived from the CLMM program id, so deriving with
    // mainnet's on devnet produces addresses that do not exist and the wallet looks
    // empty. The enumeration this replaced tried both program ids explicitly.
    it.each([
      ['mainnet-beta', 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'],
      ['devnet', 'devi51mZmdwUJGU9hjN27vEz64Gps7uUefqxg27EAtH'],
    ])('should derive position PDAs with the %s CLMM program', async (network, expectedProgramId) => {
      mockSolanaInstance.network = network;
      const raydiumInstance = await Raydium.getInstance(network);
      jest.spyOn(raydiumInstance, 'getPositionInfo').mockResolvedValue({ address: positionNft } as any);

      await raydiumInstance.getPositionsForWalletAddress(walletAddress);

      expect(getPdaPersonalPositionAddress).toHaveBeenCalled();
      for (const [programId] of (getPdaPersonalPositionAddress as jest.Mock).mock.calls) {
        expect(programId.toBase58()).toBe(expectedProgramId);
      }
    });
  });
});
