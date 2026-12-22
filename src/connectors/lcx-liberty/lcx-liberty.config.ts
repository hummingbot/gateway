import { getAvailableEthereumNetworks } from '../../chains/ethereum/ethereum.utils';
import { ConfigManagerV2 } from '../../services/config-manager-v2';

export namespace LcxLibertyConfig {
  // LCX Liberty DEX is a DEX aggregator on EVM chains (https://dex.lcx.com/docs/introduction).
  export const chain = 'ethereum';

  // Gateway network name -> chain ID, for the networks Liberty DEX routes on that
  // Gateway also configures. Liberty serves more chains than this (Monad, HyperEVM,
  // Linea, ...); they can be added here as Gateway gains a network config for them.
  export const chainIds: Record<string, number> = {
    mainnet: 1,
    arbitrum: 42161,
    avalanche: 43114,
    base: 8453,
    bsc: 56,
    optimism: 10,
    polygon: 137,
    robinhoodchain: 4663,
    unichain: 130,
  };

  export const networks = getAvailableEthereumNetworks().filter((network) => network in chainIds);
  export type Network = string;

  // Supported trading types
  export const tradingTypes = ['router'] as const;

  export interface RootConfig {
    apiKey: string;
    slippagePct: number;
    deadlineSecs: number;
    requestTimeout?: number;
  }

  export const config: RootConfig = {
    apiKey: ConfigManagerV2.getInstance().get('lcx-liberty.apiKey'),
    slippagePct: ConfigManagerV2.getInstance().get('lcx-liberty.slippagePct'),
    deadlineSecs: ConfigManagerV2.getInstance().get('lcx-liberty.deadlineSecs'),
    requestTimeout: ConfigManagerV2.getInstance().get('lcx-liberty.requestTimeout'),
  };
}
