import { getAvailableEthereumNetworks } from '../../chains/ethereum/ethereum.utils';
import { getAvailableSolanaNetworks } from '../../chains/solana/solana.utils';
import { ConfigManagerV2 } from '../../services/config-manager-v2';

/**
 * SPARTA is a provider adapter, not a DEX. Keep EVM and Solana network
 * declarations separate because Gateway binds each connector instance to one chain.
 */
export namespace SpartaConfig {
  export const evmChain = 'ethereum';
  export const solanaChain = 'solana';

  export const evmNetworks = getAvailableEthereumNetworks().filter((network) =>
    ['mainnet', 'optimism', 'bsc', 'polygon', 'sonic', 'base', 'arbitrum', 'avalanche'].includes(network),
  );
  export const solanaNetworks = getAvailableSolanaNetworks().filter((network) => network === 'mainnet-beta');
  export const tradingTypes = ['router'] as const;

  export interface RootConfig {
    apiUrl: string;
    apiKey: string;
    slippagePct: number;
    requestTimeout: number;
    evmProviders: string[];
    solanaProvider: string;
  }

  export const config: RootConfig = {
    apiUrl: (ConfigManagerV2.getInstance().get('sparta.apiUrl') || 'https://spartann.world').replace(/\\/$/, ''),
    apiKey: ConfigManagerV2.getInstance().get('sparta.apiKey') || '',
    slippagePct: ConfigManagerV2.getInstance().get('sparta.slippagePct') ?? 0.5,
    requestTimeout: ConfigManagerV2.getInstance().get('sparta.requestTimeout') || 30000,
    evmProviders: ConfigManagerV2.getInstance().get('sparta.evmProviders') || ['0x', 'lifi'],
    solanaProvider: ConfigManagerV2.getInstance().get('sparta.solanaProvider') || 'jupiter',
  };
}
