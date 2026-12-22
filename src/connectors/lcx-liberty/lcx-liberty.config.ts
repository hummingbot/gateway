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

  // Liberty's router contract on each network, pinned from https://dex.lcx.com/docs/introduction
  // and checked on-chain. The API names a spender and a transaction destination; Gateway only
  // approves to, and sends to, the address pinned here, so a compromised or faulty API cannot
  // point a wallet's funds anywhere else.
  const ROUTER_A = '0x0000000000b1ae06c96aB73FF4360d7AeAaB56F0';
  const ROUTER_B = '0x0000000000654902B6Ed6cC240cc81CB4c4a3dff';
  export const routers: Record<string, string> = {
    mainnet: ROUTER_A,
    arbitrum: ROUTER_A,
    base: ROUTER_A,
    optimism: ROUTER_A,
    avalanche: ROUTER_B,
    bsc: ROUTER_B,
    polygon: ROUTER_B,
    robinhoodchain: ROUTER_B,
    unichain: ROUTER_B,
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
