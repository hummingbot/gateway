import { AvailableNetworks } from '../../services/base';
import { ConfigManagerV2 } from '../../services/config-manager-v2';

export namespace BloxrouteConfig {
  // The aggregator routes Solana mainnet liquidity only
  export const chain = 'solana';
  export const networks = ['mainnet-beta'];
  export type Network = string;

  // Supported trading types
  export const tradingTypes = ['router'] as const;

  export interface RootConfig {
    apiUrl: string;
    slippagePct: number;
    priorityFeeLamports: number;

    // Available networks
    availableNetworks: Array<AvailableNetworks>;
  }

  export const config: RootConfig = {
    apiUrl: ConfigManagerV2.getInstance().get('bloxroute.apiUrl'),
    slippagePct: ConfigManagerV2.getInstance().get('bloxroute.slippagePct'),
    priorityFeeLamports: ConfigManagerV2.getInstance().get('bloxroute.priorityFeeLamports'),

    availableNetworks: [
      {
        chain,
        networks: networks,
      },
    ],
  };
}
