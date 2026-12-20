import { Provider, TransactionResponse } from '@ethersproject/abstract-provider';
import { BigNumber, BigNumberish, Contract, ContractTransaction, providers, utils, Wallet, ethers } from 'ethers';
import { getAddress } from 'ethers/lib/utils';
import fse from 'fs-extra';

import { ChainstackService } from '../../rpc/chainstack-service';
import { InfuraService } from '../../rpc/infura-service';
import {
  createRateLimitAwareEthereumProvider,
  isReadTimeoutError,
  rateLimitAwareConnection,
} from '../../rpc/rpc-connection-interceptor';
import { RPCProvider } from '../../rpc/rpc-provider-base';
import { TokenValue, tokenValueToString } from '../../services/base';
import { ConfigManagerCertPassphrase } from '../../services/config-manager-cert-passphrase';
import { ConfigManagerV2 } from '../../services/config-manager-v2';
import { badRequest, serviceUnavailable, transactionFailed } from '../../services/error-handler';
import { logger, redactUrl } from '../../services/logger';
import { TokenService } from '../../services/token-service';
import { walletPath, isHardwareWallet as checkIsHardwareWallet } from '../../wallet/utils';
import { ReportBalance, WalletTokenBalance, balancesByKey } from '../wallet-balances';

import { EthereumLedger } from './ethereum-ledger';
import { getEthereumNetworkConfig, getEthereumChainConfig } from './ethereum.config';
import { EtherscanService } from './etherscan-service';

// information about an Ethereum token
export interface TokenInfo {
  chainId: number;
  address: string;
  name: string;
  symbol: string;
  decimals: number;
}

export type NewBlockHandler = (bn: number) => void;
export type NewDebugMsgHandler = (msg: any) => void;

/**
 * Outcome of an EVM liquidity/pool transaction as a route is allowed to report it.
 * A revert is not one of the cases: it throws, so it can never be mistaken for PENDING.
 * See {@link Ethereum.handleTransactionConfirmation}.
 */
export type EthereumTransactionOutcome =
  | { confirmed: false; signature: string }
  | { confirmed: true; signature: string; receipt: providers.TransactionReceipt; fee: number };

/**
 * Floor under the estimated gas limit of an ERC-20 or Permit2 approve. A first approval writes
 * a new allowance slot: about 56k gas today, about 138k under EIP-8037 storage pricing.
 */
export const APPROVE_GAS_LIMIT_FLOOR = 150000;

/** The call an operation makes. `Ethereum.sendTransactionForWallet` fills in everything else. */
export interface EvmCall {
  to: string;
  data: string;
  /** Native value in wei, as anything BigNumber.from accepts. */
  value?: BigNumberish;
  /** Floor under the estimated gas limit: the figure that worked before estimates. */
  gasLimit: number;
  /** What the transaction does, for logs and gas-estimate errors. */
  description: string;
}

/**
 * The node's estimate with a margin, never below the floor; the error mapping behind
 * {@link Ethereum.txGasLimitWithMargin}.
 */
const marginOverEstimate = async (
  method: string,
  estimateGas: () => Promise<BigNumber>,
  floor: number,
  marginPct: number,
): Promise<number> => {
  try {
    const estimate: BigNumber = await estimateGas();
    const withMargin = estimate
      .mul(100 + marginPct)
      .div(100)
      .toNumber();
    if (withMargin > floor) {
      logger.info(`Gas limit for ${method}: ${withMargin} (estimate ${estimate.toString()} +${marginPct}%)`);
      return withMargin;
    }
    return floor;
  } catch (error: any) {
    // A throttled RPC is already classified by the provider's interceptor (429 RATE_LIMITED);
    // it goes up as it is, retry-after and all.
    if (error?.statusCode === 429 || error?.code === 'RATE_LIMITED') {
      throw error;
    }
    // The node answered: the wallet cannot pay the value and the fee.
    if (error?.code === 'INSUFFICIENT_FUNDS') {
      throw badRequest(
        `Could not estimate gas for ${method}: insufficient funds for the transaction value and gas. ` +
          `The transaction was not sent.`,
      );
    }
    // A revert reason is the contract's and safe to pass on. A transport error's message
    // can carry the RPC URL, and an Infura or Chainstack URL carries the credential, so
    // the caller gets the error code only and the log gets the redacted text.
    logger.warn(`Gas estimate for ${method} failed: ${redactUrl(error?.message ?? String(error))}`);
    // ethers puts a `reason` on every error it makes, transport errors included ("timeout",
    // "missing response"), so the code decides which this is, not the presence of a reason.
    // The contract's reason sits at whichever level ethers found it: on the error itself
    // when the node returned revert data, with the wrapped transport error underneath
    // saying only "processing response error".
    const reasons = [error?.reason, error?.error?.reason, error?.error?.error?.reason].filter(
      (reason): reason is string => typeof reason === 'string',
    );
    const revertReason = reasons.find((reason) => reason.startsWith('execution reverted')) ?? reasons[0];
    const reverted = error?.code === 'UNPREDICTABLE_GAS_LIMIT' || error?.code === 'CALL_EXCEPTION';
    if (reverted && typeof revertReason === 'string') {
      // the contract refused the call: a 400, the request itself is wrong. A custom error
      // has no reason string, only its data, which sits two levels down; the selector
      // names the error, and callers that know the contract's errors read `revertData`.
      const revertData = [error?.error?.error?.data, error?.error?.data, error?.data].find(
        (data): data is string => typeof data === 'string' && data.length >= 10 && data.startsWith('0x'),
      );
      const refused = badRequest(
        `Could not estimate gas for ${method}: ${revertReason}${revertData ? ` (${revertData.slice(0, 10)})` : ''}. ` +
          `The transaction was not sent.`,
      );
      throw Object.assign(refused, { revertData });
    }
    // the node did not answer: a 503, the same request may go through on a retry
    throw serviceUnavailable(
      `Could not estimate gas for ${method}: the node did not answer${error?.code ? ` (${error.code})` : ''}. ` +
        `The transaction was not sent; retry.`,
    );
  }
};

// Networks that support EIP-1559 (type 2) transactions
export const EIP1559_NETWORKS = [
  'mainnet',
  'polygon',
  'arbitrum',
  'optimism',
  'base',
  'robinhoodchain',
  'robinhoodchain-testnet',
  'unichain',
];

export class Ethereum {
  private static _instances: { [name: string]: Ethereum };
  public provider: providers.StaticJsonRpcProvider;
  public network: string;
  public nativeTokenSymbol: string;
  public chainId: number;
  /** Tokens read from the chain because the configured list did not have them. */
  private readonly chainReadTokens = new Map<string, TokenInfo>();
  public rpcUrl: string;
  public swapProvider: string;
  public gasPrice?: number | null;
  public baseFee?: number | null;
  public priorityFee?: number | null;
  public baseFeeMultiplier: number;
  private _initialized: boolean = false;
  private infuraService?: InfuraService;
  private chainstackService?: ChainstackService;
  private etherscanService?: EtherscanService;

  private static lastGasPriceEstimate: {
    [network: string]: {
      timestamp: number;
      gasPrice: number;
      maxFeePerGas?: number;
      maxPriorityFeePerGas?: number;
      isEIP1559?: boolean;
    };
  } = {};
  private static GAS_PRICE_CACHE_MS = 10000; // 10 second cache
  private _transactionExecutionTimeoutMs: number;

  /**
   * Returns the cached gas price estimate for this instance's network,
   * populated by estimateGasPrice(). Undefined if no estimate has been made.
   */
  public getCachedGasPriceEstimate() {
    return Ethereum.lastGasPriceEstimate[this.network];
  }

  private constructor(network: string) {
    const config = getEthereumNetworkConfig(network);
    this.chainId = config.chainID;
    this.rpcUrl = config.nodeURL;
    this.network = network;
    this.nativeTokenSymbol = config.nativeCurrencySymbol;
    this.swapProvider = config.swapProvider || '';
    this.gasPrice = config.gasPrice;
    this.baseFee = config.baseFee;
    this.priorityFee = config.priorityFee;
    this.baseFeeMultiplier = config.baseFeeMultiplier || 1.2; // Default to 1.2
    this._transactionExecutionTimeoutMs = config.transactionExecutionTimeoutMs ?? 30000; // Default to 30 seconds

    // Get chain config for etherscanAPIKey
    const chainConfig = getEthereumChainConfig();

    // Initialize Etherscan service if API key is provided and chain is supported
    if (chainConfig.etherscanAPIKey && EtherscanService.isSupported(this.chainId)) {
      try {
        this.etherscanService = new EtherscanService(this.chainId, network, chainConfig.etherscanAPIKey);
        logger.info(
          `✅ Etherscan V2 API configured for ${network} (chainId: ${this.chainId}, key length: ${chainConfig.etherscanAPIKey.length} chars)`,
        );
      } catch (error: any) {
        logger.warn(`Failed to initialize Etherscan service: ${error.message}`);
      }
    }

    // Get rpcProvider from chain config
    const rpcProvider = chainConfig.rpcProvider || 'url';

    // Initialize RPC connection based on provider
    if (rpcProvider === 'infura') {
      this.initializeInfuraProvider();
    } else if (rpcProvider === 'chainstack') {
      this.initializeChainstackProvider();
    } else {
      // Default: use nodeURL with rate limit detection. The connection keeps ethers
      // from retrying 429s so the interceptor is the single retry layer.
      this.provider = createRateLimitAwareEthereumProvider(
        new providers.StaticJsonRpcProvider(rateLimitAwareConnection(this.rpcUrl)),
        this.rpcUrl,
      );
    }
  }

  public static async getInstance(network: string): Promise<Ethereum> {
    if (!Ethereum._instances) {
      Ethereum._instances = {};
    }
    if (!Ethereum._instances[network]) {
      const instance = new Ethereum(network);
      await instance.init();
      Ethereum._instances[network] = instance;
    }
    return Ethereum._instances[network];
  }

  public static getConnectedInstances(): { [name: string]: Ethereum } {
    return Ethereum._instances;
  }

  public onNewBlock(func: NewBlockHandler) {
    this.provider.on('block', func);
  }

  public onDebugMessage(func: NewDebugMsgHandler) {
    this.provider.on('debug', func);
  }

  /**
   * Check if the Ethereum instance is ready
   */
  public ready(): boolean {
    return this._initialized;
  }

  /**
   * Estimates the current gas price
   * Returns the gas price in GWEI
   */
  public async estimateGasPrice(): Promise<number> {
    // Check cache first (per-network)
    const cachedEstimate = Ethereum.lastGasPriceEstimate[this.network];
    if (cachedEstimate && Date.now() - cachedEstimate.timestamp < Ethereum.GAS_PRICE_CACHE_MS) {
      logger.debug(`Using cached gas price for ${this.network}: ${cachedEstimate.gasPrice} GWEI`);
      return cachedEstimate.gasPrice;
    }

    // Check if the network supports EIP-1559
    const supportsEIP1559 = EIP1559_NETWORKS.includes(this.network);

    if (supportsEIP1559) {
      try {
        let baseFeeGwei: number;
        let priorityFeeGwei: number;
        let networkBaseFeeGwei: number | undefined;
        let networkPriorityFeeGwei: number | undefined;

        // Try to fetch from Etherscan API first if available
        if (this.etherscanService) {
          try {
            const gasPrices = await this.etherscanService.getRecommendedGasPrices('propose');
            // Round to 4 decimal places to avoid floating-point precision issues
            const networkMaxFeeGwei = Math.round(gasPrices.maxFeePerGas * 10000) / 10000;
            networkPriorityFeeGwei = Math.round(gasPrices.maxPriorityFeePerGas * 10000) / 10000;
            // Estimate baseFee from the formula: baseFee ≈ (maxFee - priority) / 2
            networkBaseFeeGwei = Math.round(((networkMaxFeeGwei - networkPriorityFeeGwei) / 2) * 10000) / 10000;
            logger.info(
              `Etherscan API EIP-1559 fees: baseFee≈${networkBaseFeeGwei.toFixed(4)} GWEI, priority=${networkPriorityFeeGwei.toFixed(4)} GWEI`,
            );
          } catch (scanError: any) {
            logger.warn(`Failed to fetch from Etherscan API: ${scanError.message}`);
            logger.info('Using RPC provider for gas price estimation');
          }
        }

        // Fallback to RPC provider if Etherscan not available or failed
        if (networkBaseFeeGwei === undefined || networkPriorityFeeGwei === undefined) {
          try {
            const feeData = await this.provider.getFeeData();
            if (feeData.maxPriorityFeePerGas) {
              const block = await this.provider.getBlock('latest');
              const baseFee = block.baseFeePerGas || BigNumber.from('0');

              // Round to 4 decimal places to avoid floating-point precision issues
              networkBaseFeeGwei = Math.round(parseFloat(utils.formatUnits(baseFee, 'gwei')) * 10000) / 10000;
              networkPriorityFeeGwei =
                Math.round(parseFloat(utils.formatUnits(feeData.maxPriorityFeePerGas, 'gwei')) * 10000) / 10000;

              logger.info(
                `Network RPC EIP-1559 fees: baseFee=${networkBaseFeeGwei.toFixed(4)} GWEI, priority=${networkPriorityFeeGwei.toFixed(4)} GWEI`,
              );
            }
          } catch (networkError: any) {
            logger.warn(`Failed to fetch network EIP-1559 data: ${networkError.message}`);
          }
        }

        // Support partial configuration: use configured values if available, otherwise use network values
        const hasConfiguredBaseFee = typeof this.baseFee === 'number';
        const hasConfiguredPriority = typeof this.priorityFee === 'number';
        const hasNetworkFees = networkBaseFeeGwei !== undefined && networkPriorityFeeGwei !== undefined;

        if (!hasConfiguredBaseFee && !hasConfiguredPriority && !hasNetworkFees) {
          throw new Error('EIP-1559 fee data not available from network or config');
        }

        // Start with network values as defaults (if available)
        baseFeeGwei = networkBaseFeeGwei ?? 0;
        priorityFeeGwei = networkPriorityFeeGwei ?? 0;

        // Override with configured values if present
        if (hasConfiguredBaseFee) {
          baseFeeGwei = this.baseFee!;
        }
        if (hasConfiguredPriority) {
          priorityFeeGwei = this.priorityFee!;
        }

        // Log what was used
        if (hasConfiguredBaseFee && hasConfiguredPriority) {
          logger.info(`Using configured EIP-1559 fees: baseFee=${baseFeeGwei} GWEI, priority=${priorityFeeGwei} GWEI`);
        } else if (hasConfiguredBaseFee) {
          logger.info(
            `Using mixed EIP-1559 fees: baseFee=${baseFeeGwei} GWEI (configured), priority=${priorityFeeGwei.toFixed(4)} GWEI (network)`,
          );
        } else if (hasConfiguredPriority) {
          logger.info(
            `Using mixed EIP-1559 fees: baseFee=${baseFeeGwei.toFixed(4)} GWEI (network), priority=${priorityFeeGwei} GWEI (configured)`,
          );
        } else {
          logger.info(
            `Using network EIP-1559 fees: baseFee=${baseFeeGwei.toFixed(4)} GWEI, priority=${priorityFeeGwei.toFixed(4)} GWEI`,
          );
        }

        // Construct maxFeePerGas and maxPriorityFeePerGas from baseFee and priorityFee
        // Formula: maxFeePerGas = (baseFee * baseFeeMultiplier) + priorityFee
        const maxFeePerGasGwei = Math.round((baseFeeGwei * this.baseFeeMultiplier + priorityFeeGwei) * 10000) / 10000;
        const maxPriorityFeePerGasGwei = priorityFeeGwei;

        logger.info(
          `Constructed tx fees (multiplier=${this.baseFeeMultiplier}): maxFeePerGas=${maxFeePerGasGwei.toFixed(4)} GWEI, maxPriorityFeePerGas=${maxPriorityFeePerGasGwei.toFixed(4)} GWEI`,
        );

        // Cache the result (per-network)
        Ethereum.lastGasPriceEstimate[this.network] = {
          timestamp: Date.now(),
          gasPrice: maxFeePerGasGwei,
          maxFeePerGas: maxFeePerGasGwei,
          maxPriorityFeePerGas: maxPriorityFeePerGasGwei,
          isEIP1559: true,
        };

        logger.info(`Estimated: ${maxFeePerGasGwei} GWEI for network ${this.network}`);
        return maxFeePerGasGwei;
      } catch (error: any) {
        logger.warn(`Failed to get EIP-1559 fee data, falling back to legacy pricing: ${error.message}`);
      }
    }

    // Legacy gas price estimation
    try {
      let gasPriceGwei: number;

      // Check if configured gas price is available
      if (typeof this.gasPrice === 'number') {
        gasPriceGwei = this.gasPrice;
        logger.info(`Using configured gas price: ${gasPriceGwei} GWEI`);
      } else {
        // Fetch from network
        const networkGasPrice: BigNumber = await this.provider.getGasPrice();
        gasPriceGwei = Math.round(parseFloat(utils.formatUnits(networkGasPrice, 'gwei')) * 10000) / 10000;
        logger.info(`Using network gas price: ${gasPriceGwei.toFixed(4)} GWEI`);
      }

      logger.info(`Estimated: ${gasPriceGwei} GWEI for network ${this.network}`);

      // Cache the result (per-network)
      Ethereum.lastGasPriceEstimate[this.network] = {
        timestamp: Date.now(),
        gasPrice: gasPriceGwei,
        isEIP1559: false,
      };

      return gasPriceGwei;
    } catch (error: any) {
      logger.error(`Failed to estimate gas price: ${error.message}`);
      throw error; // Throw error instead of returning fallback
    }
  }

  /**
   * A gas limit for one contract call: the node's estimate with a margin, never below the
   * route's fixed figure.
   *
   * The fixed figures were chosen for the common case, and a call that needs more reverts
   * out of gas after paying for every unit up to the limit - a Uniswap CLMM close on mainnet
   * used 394k of its 400k and failed (#629). What a call needs also moves with the chain's
   * gas schedule: a fork that reprices storage (EIP-8037/8038 make a new storage slot cost
   * about 110k instead of 22k) lifts a first approval past 100k and an LP mint well past
   * 600k, and only the node's estimate follows that. The margin covers the state moving between the
   * estimate and the block; the floor keeps a low estimate from tightening what worked.
   * When the node cannot estimate - the call would revert, or the RPC did not answer - the
   * call is refused with that reason and nothing is sent: a transaction sent blind at the
   * fixed figure either reverts on-chain with the fee paid, or runs out of gas the same way.
   *
   * `tx.from` must be the sender, or the node estimates the call for the zero address and its
   * storage, not the wallet's.
   */
  public async txGasLimitWithMargin(
    label: string,
    tx: providers.TransactionRequest & { from: string },
    floor: number,
    marginPct: number = 25,
  ): Promise<number> {
    return marginOverEstimate(label, () => this.provider.estimateGas(tx), floor, marginPct);
  }
  /**
   * The one place an EVM operation sends its transaction.
   *
   * Builds the complete transaction - nonce, gas limit from eth_estimateGas plus a margin
   * (never below `call.gasLimit`), fee fields - signs it with the wallet's key or its
   * Ledger, and broadcasts it. A call the node cannot estimate is refused before anything
   * is signed (see `txGasLimitWithMargin`).
   */
  public async sendTransactionForWallet(walletAddress: string, call: EvmCall): Promise<TransactionResponse> {
    const from = Ethereum.validateAddress(walletAddress);
    const value = BigNumber.from(call.value ?? 0);
    const gasLimit = await this.txGasLimitWithMargin(
      call.description,
      { from, to: call.to, data: call.data, value },
      call.gasLimit,
    );
    const gasOptions = await this.prepareGasOptions(undefined, gasLimit);
    const tx = {
      ...gasOptions,
      to: call.to,
      data: call.data,
      value,
      nonce: await this.provider.getTransactionCount(from, 'pending'),
      chainId: this.chainId,
    };

    const signed = (await this.isHardwareWallet(from))
      ? await new EthereumLedger().signTransaction(from, tx as any)
      : await (await this.getWallet(from)).signTransaction(tx);
    const response = await this.broadcastSignedTransaction(signed);
    logger.info(`Sent ${call.description}: ${response.hash} (nonce ${tx.nonce}, gas limit ${gasLimit})`);
    return response;
  }

  /** Broadcast a signed raw transaction, mapping node rejections to clear 400s. */
  public async broadcastSignedTransaction(signed: string): Promise<TransactionResponse> {
    try {
      return await this.provider.sendTransaction(signed);
    } catch (e: any) {
      const reason = e.error?.message ?? e.reason ?? e.message;
      if (e.code === 'INSUFFICIENT_FUNDS' || /insufficient funds/i.test(reason)) {
        throw badRequest(
          `Insufficient ${this.nativeTokenSymbol} to pay for the transaction's gas and value: ${reason}`,
        );
      }
      if (e.code === 'NONCE_EXPIRED' || /nonce too low|already known|replacement/i.test(reason)) {
        throw badRequest(
          `The node refused the transaction's nonce (${reason}). Another transaction from this wallet used it; retry.`,
        );
      }
      throw e;
    }
  }

  /**
   * Prepare gas options for a transaction
   * @param gasPrice Gas price in Gwei (optional, uses cached estimate if not provided)
   * @param gasLimit Gas limit (optional, defaults to 300000)
   * @returns Gas options object for ethers.js transaction
   */
  public async prepareGasOptions(gasPrice?: number, gasLimit?: number): Promise<any> {
    const gasOptions: any = {};

    // Set default gas limit if not provided
    const DEFAULT_GAS_LIMIT = 300000;
    gasOptions.gasLimit = gasLimit ?? DEFAULT_GAS_LIMIT;

    // Check if the network supports EIP-1559
    const supportsEIP1559 = EIP1559_NETWORKS.includes(this.network);

    if (supportsEIP1559) {
      // Use cached EIP-1559 values from estimateGasPrice if available, not stale, and gasPrice not explicitly provided
      const cachedEstimate = Ethereum.lastGasPriceEstimate[this.network];
      if (
        !gasPrice &&
        cachedEstimate?.isEIP1559 &&
        cachedEstimate?.maxFeePerGas !== undefined &&
        cachedEstimate?.maxPriorityFeePerGas !== undefined &&
        Date.now() - cachedEstimate.timestamp < Ethereum.GAS_PRICE_CACHE_MS
      ) {
        gasOptions.type = 2;
        gasOptions.maxFeePerGas = utils.parseUnits(cachedEstimate.maxFeePerGas.toString(), 'gwei');
        gasOptions.maxPriorityFeePerGas = utils.parseUnits(cachedEstimate.maxPriorityFeePerGas.toString(), 'gwei');

        logger.info(
          `Using cached EIP-1559 pricing for ${this.network}: maxFee=${cachedEstimate.maxFeePerGas} GWEI, priority=${cachedEstimate.maxPriorityFeePerGas} GWEI`,
        );
        return gasOptions;
      }

      // If gasPrice is provided, use it as maxFeePerGas with configured or default priority fee
      if (gasPrice) {
        const priorityFee = (typeof this.priorityFee === 'number' ? this.priorityFee : null) || 0.001; // Default 0.001 GWEI priority fee
        gasOptions.type = 2;
        gasOptions.maxFeePerGas = utils.parseUnits(gasPrice.toString(), 'gwei');
        gasOptions.maxPriorityFeePerGas = utils.parseUnits(priorityFee.toString(), 'gwei');

        logger.info(
          `Using EIP-1559 pricing with provided gasPrice: maxFee=${gasPrice} GWEI, priority=${priorityFee} GWEI`,
        );
        return gasOptions;
      }

      // If no cached values and no gasPrice provided, call estimateGasPrice to fetch/cache values
      logger.warn('No cached EIP-1559 data available, calling estimateGasPrice()');
      await this.estimateGasPrice();

      // Try again with newly cached values (per-network)
      const newCache = Ethereum.lastGasPriceEstimate[this.network];
      if (newCache?.isEIP1559 && newCache?.maxFeePerGas !== undefined && newCache?.maxPriorityFeePerGas !== undefined) {
        gasOptions.type = 2;
        gasOptions.maxFeePerGas = utils.parseUnits(newCache.maxFeePerGas.toString(), 'gwei');
        gasOptions.maxPriorityFeePerGas = utils.parseUnits(newCache.maxPriorityFeePerGas.toString(), 'gwei');

        logger.info(
          `Using newly fetched EIP-1559 pricing for ${this.network}: maxFee=${newCache.maxFeePerGas} GWEI, priority=${newCache.maxPriorityFeePerGas} GWEI`,
        );
        return gasOptions;
      }
    }

    // Fallback to legacy gas pricing (type 0)
    const gasPriceInGwei = gasPrice ?? (await this.estimateGasPrice());
    gasOptions.type = 0;
    gasOptions.gasPrice = utils.parseUnits(gasPriceInGwei.toString(), 'gwei');
    logger.info(`Using legacy gas pricing: ${gasPriceInGwei} GWEI with gasLimit: ${gasOptions.gasLimit}`);

    return gasOptions;
  }

  /**
   * Get a contract instance for a token using standard ERC20 interface
   */
  public getContract(tokenAddress: string, signerOrProvider?: Wallet | Provider): Contract {
    // Standard ERC20 interface ABI - the minimum needed for our operations
    const erc20Interface = [
      'function name() view returns (string)',
      'function symbol() view returns (string)',
      'function decimals() view returns (uint8)',
      'function totalSupply() view returns (uint256)',
      'function balanceOf(address owner) view returns (uint256)',
      'function transfer(address to, uint256 amount) returns (bool)',
      'function allowance(address owner, address spender) view returns (uint256)',
      'function approve(address spender, uint256 amount) returns (bool)',
      'function transferFrom(address from, address to, uint256 amount) returns (bool)',
      'event Transfer(address indexed from, address indexed to, uint256 amount)',
      'event Approval(address indexed owner, address indexed spender, uint256 amount)',
    ];

    return new Contract(tokenAddress, erc20Interface, signerOrProvider || this.provider);
  }

  /**
   * Initialize Infura provider with configuration
   */
  private initializeInfuraProvider(): void {
    try {
      const configManager = ConfigManagerV2.getInstance();
      const providerConfig = {
        apiKey: configManager.get('apiKeys.infura') || '',
      };

      // Validate API key
      if (!providerConfig.apiKey || providerConfig.apiKey.trim() === '' || providerConfig.apiKey.includes('YOUR_')) {
        logger.warn(`⚠️ Infura provider selected but no valid API key configured`);
        logger.info(`Using standard RPC from nodeURL: ${redactUrl(this.rpcUrl)}`);
        this.provider = createRateLimitAwareEthereumProvider(
          new providers.StaticJsonRpcProvider(rateLimitAwareConnection(this.rpcUrl)),
          this.rpcUrl,
        );
        return;
      }

      // Create InfuraService instance
      this.infuraService = new InfuraService(providerConfig, {
        chain: 'ethereum',
        network: this.network,
        chainId: this.chainId,
      });

      logger.info(`✅ Infura API key configured (length: ${providerConfig.apiKey.length} chars)`);

      // Use Infura provider
      this.provider = this.infuraService.getProvider() as providers.StaticJsonRpcProvider;
    } catch (error: any) {
      logger.warn(`Failed to initialize Infura provider: ${error.message}`);
      logger.info(`Using standard RPC from nodeURL: ${redactUrl(this.rpcUrl)}`);
      this.provider = createRateLimitAwareEthereumProvider(
        new providers.StaticJsonRpcProvider(rateLimitAwareConnection(this.rpcUrl)),
        this.rpcUrl,
      );
    }
  }

  /**
   * Initialize Chainstack provider with configuration
   *
   * Discovery runs during async init(); this sync setup only validates the
   * API key and seeds `this.provider` with nodeURL. Once init() resolves, the
   * provider is swapped to the Chainstack-discovered endpoint.
   */
  private initializeChainstackProvider(): void {
    // Placeholder provider — swapped to the Chainstack URL in init() after discovery.
    this.provider = createRateLimitAwareEthereumProvider(
      new providers.StaticJsonRpcProvider(rateLimitAwareConnection(this.rpcUrl)),
      this.rpcUrl,
    );

    try {
      const configManager = ConfigManagerV2.getInstance();
      const apiKey = configManager.get('apiKeys.chainstack') || '';

      if (!apiKey || apiKey.trim() === '' || apiKey.includes('YOUR_')) {
        logger.warn(`⚠️ Chainstack provider selected but no valid API key configured`);
        logger.info(`Using standard RPC from nodeURL: ${redactUrl(this.rpcUrl)}`);
        return;
      }

      this.chainstackService = new ChainstackService(
        { apiKey },
        { chain: 'ethereum', network: this.network, chainId: this.chainId },
      );

      logger.info(`✅ Chainstack API key configured (length: ${apiKey.length} chars)`);
    } catch (error: any) {
      logger.warn(`Failed to initialize Chainstack provider: ${error.message}, falling back to standard RPC`);
    }
  }

  /**
   * Initialize the Ethereum connector
   */
  public async init(): Promise<void> {
    try {
      if (this.chainstackService) {
        try {
          await this.chainstackService.initialize();
          this.provider = this.chainstackService.getProvider();
          logger.info(`Using Chainstack RPC URL: ${redactUrl(this.chainstackService.getHttpUrl())}`);
        } catch (providerError: any) {
          logger.warn(`Chainstack initialize failed: ${providerError.message}, using nodeURL fallback`);
          this.chainstackService = undefined;
        }
      }

      this._initialized = true;
    } catch (e) {
      logger.error(`Failed to initialize Ethereum chain: ${e}`);
      throw e;
    }
  }

  /**
   * Get all tokens from the token list (reads from disk each time)
   */
  public async getTokenList(): Promise<TokenInfo[]> {
    const tokens = await TokenService.getInstance().loadTokenList('ethereum', this.network);
    return tokens.map((token) => ({
      ...token,
      address: getAddress(token.address), // Normalize to checksummed address
      chainId: this.chainId,
    }));
  }

  /**
   * Get token info by symbol or address, from the configured list or the chain.
   *
   * A symbol can only come from the list — there is nothing to ask the chain about a
   * name it does not hold — so an unknown one is still undefined. An address is
   * different: it identifies a contract that can be asked what it is, and until it was,
   * every route describing a pool by its token addresses failed on any token the list
   * happened to omit. Uniswap's pool-info answered `Token information not found for
   * pool` for a real pool on real tokens, which is what Solana's getToken has always
   * avoided by reading the mint.
   *
   * @param tokenSymbol Token symbol or contract address
   * @returns TokenInfo, or undefined for a symbol that is not listed and an address
   *          that is not an ERC-20
   */
  public async getToken(tokenSymbol: string): Promise<TokenInfo | undefined> {
    const tokenList = await this.getTokenList();

    // First try to find token by symbol
    const tokenBySymbol = tokenList.find(
      (token: TokenInfo) => token.symbol.toUpperCase() === tokenSymbol.toUpperCase() && token.chainId === this.chainId,
    );

    if (tokenBySymbol) {
      return tokenBySymbol;
    }

    // If not found by symbol, check if it's a valid address
    let normalizedAddress: string;
    try {
      normalizedAddress = utils.getAddress(tokenSymbol);
    } catch {
      // Not an address, so the list was the only place it could have been.
      return undefined;
    }

    const tokenByAddress = tokenList.find(
      (token: TokenInfo) =>
        token.address.toLowerCase() === normalizedAddress.toLowerCase() && token.chainId === this.chainId,
    );

    return tokenByAddress ?? (await this.tokenFromChainCached(normalizedAddress));
  }

  /**
   * A chain-read token, remembered for the life of the process.
   *
   * getToken runs in loops — over the tokens of a balance request, over every position a
   * wallet owns — so an address the list omits would otherwise cost three eth_calls on
   * every pass, forever, for a name, symbol and decimals that cannot change. Only
   * successes are remembered: an address with no contract today may have one tomorrow.
   */
  private async tokenFromChainCached(address: string): Promise<TokenInfo | undefined> {
    const cached = this.chainReadTokens.get(address);
    if (cached) {
      return cached;
    }

    const token = await this.fetchTokenFromChain(address);
    if (!token) {
      return undefined;
    }

    this.chainReadTokens.set(address, token);
    return token;
  }

  /**
   * Read a token's name, symbol and decimals from the chain.
   *
   * getToken above only searches the configured list, so an unlisted token is simply
   * absent there. These three are standard ERC-20 view calls and the ABI for them is
   * already in getContract, so nothing outside the chain is consulted.
   *
   * Returns null when the address is not a contract that answers them — a wallet
   * address, or a token predating the metadata methods — rather than inventing a name.
   */
  public async fetchTokenFromChain(address: string): Promise<TokenInfo | null> {
    let normalizedAddress: string;
    try {
      normalizedAddress = getAddress(address);
    } catch {
      return null;
    }

    try {
      const contract = this.getContract(normalizedAddress);
      const [name, symbol, decimals] = await Promise.all([contract.name(), contract.symbol(), contract.decimals()]);

      if (!symbol) {
        return null;
      }

      return {
        address: normalizedAddress,
        chainId: this.chainId,
        decimals: Number(decimals),
        name: name || symbol,
        symbol,
      };
    } catch (e: any) {
      logger.debug(`No ERC-20 metadata at ${normalizedAddress}: ${e.message}`);
      return null;
    }
  }

  /**
   * Get multiple tokens and return a map with symbols as keys
   * This helper function is used by routes like allowances and balances
   * @param tokens Array of token symbols or addresses
   * @returns Map of token symbol to TokenInfo for found tokens
   */
  public async getTokensAsMap(tokens: string[]): Promise<Record<string, TokenInfo>> {
    const tokenMap: Record<string, TokenInfo> = {};

    for (const symbolOrAddress of tokens) {
      const tokenInfo = await this.getToken(symbolOrAddress);
      if (tokenInfo) {
        // Use the actual token symbol as the key, not the input which might be an address
        tokenMap[tokenInfo.symbol] = tokenInfo;
      }
    }

    return tokenMap;
  }

  /**
   * Create a wallet from a private key
   */
  public getWalletFromPrivateKey(privateKey: string): Wallet {
    return new Wallet(privateKey, this.provider);
  }

  /**
   * Validate Ethereum address format
   * @param address The address to validate
   * @returns The checksummed address if valid
   * @throws Error if the address is invalid
   */
  public static validateAddress(address: string): string {
    try {
      // getAddress will both validate the address format and return a checksummed version
      return getAddress(address);
    } catch (error) {
      throw new Error(`Invalid Ethereum address format: ${address}`);
    }
  }

  public async getWallet(address: string): Promise<Wallet> {
    try {
      // Validate the address format first
      const validatedAddress = Ethereum.validateAddress(address);

      const path = `${walletPath}/ethereum`;
      const encryptedPrivateKey = await fse.readFile(`${path}/${validatedAddress}.json`, 'utf8');

      const walletKey = ConfigManagerCertPassphrase.readWalletKey();
      if (!walletKey) {
        throw new Error('Missing wallet encryption key');
      }
      return await this.decrypt(encryptedPrivateKey, walletKey);
    } catch (error) {
      if (error.message.includes('Invalid Ethereum address')) {
        throw error; // Re-throw validation errors
      }
      if (error.code === 'ENOENT') {
        throw new Error(`Wallet not found for address: ${address}`);
      }
      throw error;
    }
  }

  /**
   * Get the first available Ethereum wallet address
   */
  public static async getFirstWalletAddress(): Promise<string | null> {
    const path = `${walletPath}/ethereum`;
    try {
      // Create directory if it doesn't exist
      await fse.ensureDir(path);

      // Get all .json files in the directory
      const files = await fse.readdir(path);
      const walletFiles = files.filter((f) => f.endsWith('.json'));

      if (walletFiles.length === 0) {
        return null;
      }

      // Get the first wallet address (without .json extension)
      const walletAddress = walletFiles[0].slice(0, -5);

      try {
        // Attempt to validate the address
        return Ethereum.validateAddress(walletAddress);
      } catch (e) {
        logger.warn(`Invalid Ethereum address found in wallet directory: ${walletAddress}`);
        return null;
      }
    } catch (err) {
      return null;
    }
  }

  /**
   * Get the active RPC provider service (Infura, Chainstack, etc.) if one
   * is configured. Returns the polymorphic base type so callers don't need
   * to special-case providers — mirrors Solana.getRpcProviderService().
   */
  public getRpcProviderService(): RPCProvider | null {
    return this.chainstackService || this.infuraService || null;
  }

  /**
   * Check if an address is a hardware wallet
   */
  public async isHardwareWallet(address: string): Promise<boolean> {
    try {
      return await checkIsHardwareWallet('ethereum', address);
    } catch (error) {
      logger.error(`Error checking hardware wallet status: ${error.message}`);
      return false;
    }
  }

  /**
   * Encrypt a private key
   */
  public encrypt(privateKey: string, password: string): Promise<string> {
    const wallet = this.getWalletFromPrivateKey(privateKey);
    return wallet.encrypt(password);
  }

  /**
   * Decrypt an encrypted private key
   */
  public async decrypt(encryptedPrivateKey: string, password: string): Promise<Wallet> {
    const wallet = await Wallet.fromEncryptedJson(encryptedPrivateKey, password);
    return wallet.connect(this.provider);
  }

  /**
   * Get native token balance
   */
  public async getNativeBalance(wallet: Wallet): Promise<TokenValue> {
    const balance = await wallet.getBalance();
    return { value: balance, decimals: 18 };
  }

  /**
   * Get native token balance by address
   */
  public async getNativeBalanceByAddress(address: string): Promise<TokenValue> {
    const balance = await this.provider.getBalance(address);
    return { value: balance, decimals: 18 };
  }

  /**
   * Get ERC-20 token balance
   */
  public async getERC20Balance(
    contract: Contract,
    wallet: Wallet,
    decimals: number,
    timeoutMs: number = 5000, // Default 5 second timeout
    tokenSymbol?: string, // Optional token symbol for logging
  ): Promise<TokenValue> {
    // Add timeout to prevent hanging on problematic tokens
    const balancePromise = contract.balanceOf(wallet.address);

    // Create a timeout promise that rejects after specified timeout
    const timeoutPromise = new Promise<BigNumber>((_, reject) => {
      setTimeout(() => {
        reject(new Error('Token balance request timed out'));
      }, timeoutMs);
    });

    // Race the balance request against the timeout
    const balance: BigNumber = await Promise.race([balancePromise, timeoutPromise]);

    if (tokenSymbol) {
      logger.debug(`Token balance for ${tokenSymbol}: ${balance.toString()}`);
    }
    return { value: balance, decimals: decimals };
  }

  /**
   * Get ERC-20 token balance by address
   */
  public async getERC20BalanceByAddress(
    contract: Contract,
    address: string,
    decimals: number,
    timeoutMs: number = 5000, // Default 5 second timeout
    tokenSymbol?: string, // Optional token symbol for logging
  ): Promise<TokenValue> {
    // Add timeout to prevent hanging on problematic tokens
    const balancePromise = contract.balanceOf(address);

    // Create a timeout promise that rejects after specified timeout
    const timeoutPromise = new Promise<BigNumber>((_, reject) => {
      setTimeout(() => {
        reject(new Error('Token balance request timed out'));
      }, timeoutMs);
    });

    // Race the balance request against the timeout
    const balance: BigNumber = await Promise.race([balancePromise, timeoutPromise]);

    if (tokenSymbol) {
      logger.debug(`Token balance for ${tokenSymbol}: ${balance.toString()}`);
    }
    return { value: balance, decimals: decimals };
  }

  /**
   * Get ERC-20 token allowance
   */
  public async getERC20Allowance(
    contract: Contract,
    wallet: Wallet,
    spender: string,
    decimals: number,
  ): Promise<TokenValue> {
    const allowance = await contract.allowance(wallet.address, spender);
    return { value: allowance, decimals: decimals };
  }

  /**
   * Get ERC-20 token allowance by address
   */
  public async getERC20AllowanceByAddress(
    contract: Contract,
    ownerAddress: string,
    spender: string,
    decimals: number,
  ): Promise<TokenValue> {
    const allowance = await contract.allowance(ownerAddress, spender);
    return { value: allowance, decimals: decimals };
  }

  /**
   * Get transaction details
   */
  public async getTransaction(txHash: string): Promise<providers.TransactionResponse> {
    return this.provider.getTransaction(txHash);
  }

  /**
   * Get transaction receipt directly
   */
  public async getTransactionReceipt(txHash: string): Promise<providers.TransactionReceipt | null> {
    return this.provider.getTransactionReceipt(txHash);
  }

  /**
   * Get current block number
   */
  public async getCurrentBlockNumber(): Promise<number> {
    return this.provider.getBlockNumber();
  }

  /**
   * Close the Ethereum connector and clean up resources
   */
  public async close() {
    if (this.network in Ethereum._instances) {
      delete Ethereum._instances[this.network];
    }
  }

  // WETH ABI for wrap/unwrap operations
  private static WETH9ABI = [
    // Standard ERC20 functions
    'function name() view returns (string)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
    'function balanceOf(address owner) view returns (uint256)',
    'function transfer(address to, uint256 amount) returns (bool)',

    // WETH-specific functions
    'function deposit() public payable',
    'function withdraw(uint256 amount) public',
  ];

  // Define wrapped native token addresses for different networks
  private static WRAPPED_ADDRESSES: {
    [key: string]: { address: string; symbol: string; nativeSymbol: string };
  } = {
    mainnet: {
      address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
    arbitrum: {
      address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
    optimism: {
      address: '0x4200000000000000000000000000000000000006',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
    base: {
      address: '0x4200000000000000000000000000000000000006',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
    sepolia: {
      address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
    polygon: {
      address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',
      symbol: 'WETH',
      nativeSymbol: 'MATIC',
    },
    bsc: {
      address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
      symbol: 'WBNB',
      nativeSymbol: 'BNB',
    },
    avalanche: {
      address: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
      symbol: 'WAVAX',
      nativeSymbol: 'AVAX',
    },
    celo: {
      address: '0x471EcE3750Da237f93B8E339c536989b8978a438',
      symbol: 'WCELO',
      nativeSymbol: 'CELO',
    },
    robinhoodchain: {
      address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
    unichain: {
      address: '0x4200000000000000000000000000000000000006',
      symbol: 'WETH',
      nativeSymbol: 'ETH',
    },
  };

  /**
   * Get the wrapped token (WETH, WBNB, etc.) address for the current network
   * @returns The address of the wrapped token
   */
  public getWrappedNativeTokenAddress(): string {
    const wrappedInfo = Ethereum.WRAPPED_ADDRESSES[this.network];
    if (!wrappedInfo) {
      throw new Error(`Wrapped token address not found for network: ${this.network}`);
    }
    return wrappedInfo.address;
  }

  /**
   * Check if a token is the wrapped native token (WETH, WBNB, etc.)
   * @param tokenAddress The token address to check
   * @returns True if the token is the wrapped native token
   */
  public isWrappedNativeToken(tokenAddress: string): boolean {
    const wrappedAddress = this.getWrappedNativeTokenAddress();
    return tokenAddress.toLowerCase() === wrappedAddress.toLowerCase();
  }

  /**
   * Wraps native ETH to WETH (or equivalent on other chains)
   * @param wallet The wallet to use for wrapping
   * @param amountInWei The amount of ETH to wrap in wei (as a BigNumber)
   * @returns The transaction receipt
   */
  public async wrapNativeToken(wallet: Wallet, amountInWei: BigNumber): Promise<ContractTransaction> {
    const wrappedAddress = this.getWrappedNativeTokenAddress();

    // Create wrapped token contract instance
    const wrappedContract = new Contract(wrappedAddress, Ethereum.WETH9ABI, wallet);

    // Prepare gas options for wrap transaction
    const gasOptions = await this.prepareGasOptions();
    const params: any = {
      ...gasOptions,
      nonce: await this.provider.getTransactionCount(wallet.address),
      value: amountInWei, // Send native token with the transaction
    };

    // Don't add gasPrice when using EIP-1559 parameters
    // Create transaction to call deposit() function
    logger.info(`Wrapping ${utils.formatEther(amountInWei)} ETH to WETH`);
    return await wrappedContract.deposit(params);
  }

  /**
   * Get a wallet address example for schema documentation
   */
  public static async getWalletAddressExample(): Promise<string> {
    const chainConfig = getEthereumChainConfig();
    return chainConfig.defaultWallet;
  }

  // Check if the address is a valid EVM address
  public static isAddress(address: string): boolean {
    return ethers.utils.isAddress(address);
  }

  public async handleTransactionExecution(tx: TransactionResponse): Promise<providers.TransactionReceipt | null> {
    // Race the standard confirmation wait against the configured timeout.
    const raced = await Promise.race([
      tx
        .wait(1)
        .then((receipt) => {
          // Transaction confirmed (status: 1) or failed/reverted (status: 0)
          logger.info(
            `Transaction ${tx.hash} ${receipt.status === 1 ? 'confirmed' : 'failed'} in block ${receipt.blockNumber}`,
          );
          return receipt;
        })
        .catch((error: unknown) => {
          // A receipt read that hit the transport deadline says nothing about the
          // transaction. Fall through to the extended poll instead of throwing: this
          // is the difference between "slow node" and "unknown transaction".
          if (!isReadTimeoutError(error)) {
            throw error;
          }
          logger.warn(`Receipt read for ${tx.hash} timed out during confirmation — polling for it`);
          return null;
        }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), this._transactionExecutionTimeoutMs)),
    ]);
    if (raced) {
      return raced;
    }

    // Timed out — the transaction is broadcast but not yet confirmed. Ethereum
    // blocks are ~12s, so a healthy tx can still need a few more blocks. Poll
    // the receipt over an extended window before concluding it is genuinely
    // pending; this avoids reporting a confirmed tx as a failure.
    // Note: Do NOT return a fake receipt with status: 0 — in Ethereum
    // receipt.status === 0 means "reverted/failed", not "pending".
    const extraWindowMs = 90_000;
    const pollIntervalMs = 5_000;
    logger.warn(
      `Transaction ${tx.hash} not confirmed within ${this._transactionExecutionTimeoutMs}ms — ` +
        `polling for receipt up to a further ${extraWindowMs}ms`,
    );
    const deadline = Date.now() + extraWindowMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      let receipt: providers.TransactionReceipt | null;
      try {
        receipt = await this.getTransactionReceipt(tx.hash);
      } catch (error: unknown) {
        // Same reasoning as above, now inside the poll: no answer is not an answer.
        if (!isReadTimeoutError(error)) {
          throw error;
        }
        logger.warn(`Receipt read for ${tx.hash} timed out during the extended poll — trying again`);
        continue;
      }
      if (receipt) {
        logger.info(
          `Transaction ${tx.hash} ${receipt.status === 1 ? 'confirmed' : 'failed'} ` +
            `in block ${receipt.blockNumber} (after extended poll)`,
        );
        return receipt;
      }
    }

    // Genuinely still pending — caller must handle null.
    logger.warn(`Transaction ${tx.hash} still pending after extended poll`);
    return null;
  }

  /**
   * Single confirmation gate for EVM liquidity and pool transactions (open/close position,
   * add/remove liquidity, collect fees, create pool, execute swap).
   *
   * `handleTransactionExecution` has three outcomes but only two of them are a valid response
   * body, so every caller used to have to remember two separate checks — and almost none did:
   *
   * - no receipt (still pending after the extended poll) — dereferencing it throws a TypeError
   *   that the route catch turns into a generic 500, losing the transaction hash and with it
   *   any chance of reconciling a transaction that lands a minute later.
   * - `receipt.status === 0` (reverted on-chain) — forwarding it verbatim as the response
   *   `status` reports the revert as {@link TransactionStatus.PENDING}, which is also 0, so a
   *   poller waits on it forever while the route's pre-send amounts are booked as if the
   *   tokens had moved.
   *
   * This helper resolves both:
   *
   * - still pending -> `{ confirmed: false, signature: tx.hash }`. The caller returns
   *   `{ signature, status: TransactionStatus.PENDING }` with NO `data` — the amounts it
   *   computed before sending have not moved and must not be reported as if they had.
   * - reverted -> throws the shared 400 TRANSACTION_FAILED, the same terminal, non-retryable
   *   error the Solana routes throw for a landed-but-failed transaction.
   * - confirmed -> `{ confirmed: true, signature, receipt, fee }`, fee already converted from
   *   gas units to the chain's native currency.
   */
  public async handleTransactionConfirmation(tx: TransactionResponse): Promise<EthereumTransactionOutcome> {
    let receipt: providers.TransactionReceipt | null;
    try {
      receipt = await this.handleTransactionExecution(tx);
    } catch (error: unknown) {
      // Last line of defence: a receipt read that times out must not destroy the
      // one thing the caller needs to reconcile a broadcast transaction — its hash.
      if (!isReadTimeoutError(error)) {
        throw error;
      }
      logger.warn(
        `Transaction ${tx.hash} confirmation hit a read timeout — reporting PENDING so the caller keeps the hash`,
      );
      return { confirmed: false, signature: tx.hash };
    }

    if (!receipt) {
      logger.warn(`Transaction ${tx.hash} still pending — reporting PENDING so the caller can reconcile it later`);
      return { confirmed: false, signature: tx.hash };
    }

    if (receipt.status === 0) {
      throw transactionFailed(
        `Transaction ${receipt.transactionHash} reverted on-chain. Gas was spent; no tokens moved.`,
      );
    }

    if (receipt.status !== 1) {
      // No status on the receipt (pre-Byzantium chain or a provider quirk): neither a
      // confirmation nor a revert, so report it as pending rather than guessing.
      logger.warn(`Transaction ${receipt.transactionHash} has no receipt status — reporting PENDING`);
      return { confirmed: false, signature: receipt.transactionHash };
    }

    return {
      confirmed: true,
      signature: receipt.transactionHash,
      receipt,
      fee: parseFloat(utils.formatUnits(receipt.gasUsed.mul(receipt.effectiveGasPrice), 18)),
    };
  }

  /**
   * Handle transaction confirmation status and return appropriate response
   * Similar to Solana's handleConfirmation helper
   * @param txReceipt Transaction receipt
   * @param inputToken Input token address
   * @param outputToken Output token address
   * @param expectedAmountIn Expected input amount
   * @param expectedAmountOut Expected output amount
   * @param side Trade side (optional)
   * @returns Response object with status and data
   */
  public handleExecuteQuoteTransactionConfirmation(
    txReceipt: providers.TransactionReceipt | null,
    inputToken: string,
    outputToken: string,
    expectedAmountIn: number,
    expectedAmountOut: number,
    side?: 'BUY' | 'SELL',
    txHash?: string, // Optional tx hash for pending transactions
    slippagePct?: number, // Slippage tolerance actually applied to the swap (echoed in data)
  ): {
    signature: string;
    status: number;
    data?: {
      tokenIn: string;
      tokenOut: string;
      amountIn: number;
      amountOut: number;
      fee: number;
      baseTokenBalanceChange: number;
      quoteTokenBalanceChange: number;
      slippagePct?: number;
    };
  } {
    if (!txReceipt) {
      // Transaction receipt not available - still pending
      logger.warn('Transaction pending, no receipt available yet');
      return {
        signature: txHash || '', // Use provided txHash for pending transactions
        status: 0, // PENDING (TransactionStatus.PENDING = 0)
        data: undefined,
      };
    }

    const signature = txReceipt.transactionHash;

    if (txReceipt.status === 0) {
      // Transaction failed on-chain
      logger.error(`Transaction ${signature} failed on-chain`);
      return {
        signature,
        status: -1, // FAILED (TransactionStatus.FAILED = -1)
        data: {
          tokenIn: inputToken,
          tokenOut: outputToken,
          amountIn: 0,
          amountOut: 0,
          fee: 0,
          baseTokenBalanceChange: 0,
          quoteTokenBalanceChange: 0,
        },
      };
    }

    if (txReceipt.status === 1) {
      // Transaction confirmed successfully
      // Calculate fee from gas used
      const fee = parseFloat(txReceipt.gasUsed.mul(txReceipt.effectiveGasPrice).toString()) / 1e18;

      // Calculate balance changes based on side
      let baseTokenBalanceChange: number;
      let quoteTokenBalanceChange: number;

      if (side) {
        // For AMM/CLMM swaps with side information
        baseTokenBalanceChange = side === 'SELL' ? -expectedAmountIn : expectedAmountOut;
        quoteTokenBalanceChange = side === 'SELL' ? expectedAmountOut : -expectedAmountIn;
      } else {
        // For router swaps without side information
        baseTokenBalanceChange = -expectedAmountIn;
        quoteTokenBalanceChange = expectedAmountOut;
      }

      return {
        signature,
        status: 1, // CONFIRMED
        data: {
          tokenIn: inputToken,
          tokenOut: outputToken,
          amountIn: expectedAmountIn,
          amountOut: expectedAmountOut,
          fee,
          baseTokenBalanceChange,
          quoteTokenBalanceChange,
          slippagePct,
        },
      };
    }

    // Transaction is still pending (ethers returns status as undefined in some cases)
    logger.warn(`Transaction ${signature} status unclear, treating as pending`);
    return {
      signature,
      status: 0, // PENDING
      data: {
        tokenIn: inputToken,
        tokenOut: outputToken,
        amountIn: 0,
        amountOut: 0,
        fee: 0,
        baseTokenBalanceChange: 0,
        quoteTokenBalanceChange: 0,
      },
    };
  }

  /**
   * Get all token balances for an address
   * @param address Wallet address
   * @param tokens Optional array of token symbols/addresses to fetch. If not provided, fetches all tokens in token list
   * @returns Map of token symbol to balance
   */
  public async getBalances(address: string, tokens?: string[]): Promise<Record<string, number>> {
    return balancesByKey(await this.getTokenBalances(address, tokens));
  }

  /**
   * A wallet's balances, each with the name it is reported under and the token it is.
   *
   * The name follows the request: a token asked for by its address is reported under that
   * address, exactly as sent, and one asked for by symbol under the token list's symbol.
   * With no tokens named, every listed token the wallet holds is reported under its symbol.
   * The native currency is always included.
   */
  public async getTokenBalances(address: string, tokens?: string[]): Promise<WalletTokenBalance[]> {
    try {
      Ethereum.validateAddress(address);
    } catch {
      throw badRequest(`Invalid Ethereum address: ${address}`);
    }
    const found = new Map<string, WalletTokenBalance>();
    const report: ReportBalance = (key, symbol, address, balance) => found.set(key, { key, symbol, address, balance });

    // Treat empty array as if no tokens were specified
    const effectiveTokens = tokens && tokens.length === 0 ? undefined : tokens;

    // Check if this is a hardware wallet
    const isHardware = await this.isHardwareWallet(address);
    let wallet: Wallet | null = null;

    if (!isHardware) {
      wallet = await this.getWallet(address);
    }

    // Always get native token balance
    const nativeBalance = isHardware
      ? await this.getNativeBalanceByAddress(address)
      : await this.getNativeBalance(wallet!);
    report(this.nativeTokenSymbol, this.nativeTokenSymbol, null, parseFloat(tokenValueToString(nativeBalance)));

    if (!effectiveTokens) {
      // No tokens specified, check all tokens in token list
      await this.getAllTokenBalances(address, wallet, isHardware, report);
    } else {
      // Get specific token balances
      await this.getSpecificTokenBalances(effectiveTokens, address, wallet, isHardware, report);
    }

    return [...found.values()];
  }

  /**
   * Get balances for all tokens in the token list
   * Processes tokens sequentially to prevent RPC timeouts
   */
  private async getAllTokenBalances(
    address: string,
    wallet: Wallet | null,
    isHardware: boolean,
    report: ReportBalance,
  ): Promise<void> {
    const tokenList = await this.getTokenList();
    logger.info(`Checking balances for all ${tokenList.length} tokens in the token list`);

    for (const token of tokenList) {
      try {
        const contract = this.getContract(token.address, this.provider);
        const balance = isHardware
          ? await this.getERC20BalanceByAddress(contract, address, token.decimals, 5000, token.symbol)
          : await this.getERC20Balance(contract, wallet!, token.decimals, 5000, token.symbol);

        const balanceNum = parseFloat(tokenValueToString(balance));

        // Only add tokens with non-zero balances
        if (balanceNum > 0) {
          report(token.symbol, token.symbol, token.address, balanceNum);
          logger.debug(`Found non-zero balance for ${token.symbol}: ${balanceNum}`);
        }
      } catch (err) {
        if ((err as any).statusCode === 429) {
          throw err;
        }
        logger.warn(`Error getting balance for ${token.symbol}: ${err.message}`);
      }
    }
  }

  /**
   * Get balances for specific tokens
   */
  private async getSpecificTokenBalances(
    tokens: string[],
    address: string,
    wallet: Wallet | null,
    isHardware: boolean,
    report: ReportBalance,
  ): Promise<void> {
    await Promise.all(
      tokens.map(async (symbolOrAddress) => {
        // Don't process native token again
        if (symbolOrAddress.toUpperCase() === this.nativeTokenSymbol.toUpperCase()) {
          return;
        }

        const token = await this.getToken(symbolOrAddress);
        if (token) {
          // The balance goes under what the caller asked with: a client stores it under the
          // key in the answer and looks it up under the name it sent.
          const askedBySymbol = token.symbol.toUpperCase() === symbolOrAddress.toUpperCase();
          const key = askedBySymbol ? token.symbol : symbolOrAddress;
          try {
            const contract = this.getContract(token.address, this.provider);
            const balance = isHardware
              ? await this.getERC20BalanceByAddress(contract, address, token.decimals, 5000, token.symbol)
              : await this.getERC20Balance(contract, wallet!, token.decimals, 5000, token.symbol);

            report(key, token.symbol, token.address, parseFloat(tokenValueToString(balance)));
          } catch (err) {
            if ((err as any).statusCode === 429) {
              throw err;
            }
            logger.warn(`Error getting balance for ${token.symbol}: ${err.message}`);
            report(key, token.symbol, token.address, 0);
          }
        } else {
          logger.warn(`Token not recognized: ${symbolOrAddress}`);
          report(symbolOrAddress, null, null, 0);
        }
      }),
    );
  }
}
