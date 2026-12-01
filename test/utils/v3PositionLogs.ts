import { BigNumber, BigNumberish, utils } from 'ethers';

// The Uniswap/PancakeSwap V3 position-manager events and `collect` return, built the way a
// node returns them, so route tests read amounts from a receipt and a simulated collect
// rather than from a stubbed tokensOwed.
const POSITION_MANAGER = new utils.Interface([
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
  'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);

const log = (address: string, event: string, tokenId: BigNumberish, args: BigNumberish[] | any[]) => {
  const encoded = POSITION_MANAGER.encodeEventLog(POSITION_MANAGER.getEvent(event), [tokenId, ...args]);
  return { address, topics: encoded.topics, data: encoded.data };
};

export const decreaseLiquidityLog = (
  positionManager: string,
  tokenId: BigNumberish,
  amount0: BigNumberish,
  amount1: BigNumberish,
) => log(positionManager, 'DecreaseLiquidity', tokenId, [BigNumber.from(1), amount0, amount1]);

export const collectLog = (
  positionManager: string,
  tokenId: BigNumberish,
  recipient: string,
  amount0: BigNumberish,
  amount1: BigNumberish,
) => log(positionManager, 'Collect', tokenId, [recipient, amount0, amount1]);

/** What `eth_call` returns for a simulated `collect` paying these amounts. */
export const collectCallResult = (amount0: BigNumberish, amount1: BigNumberish) =>
  POSITION_MANAGER.encodeFunctionResult('collect', [amount0, amount1]);

/**
 * A provider whose `eth_call` answers the position manager's `ownerOf` and a simulated
 * `collect` paying `fees0`/`fees1` — what routes read a position's fees earned so far from.
 */
export const positionManagerProvider = (
  fees0: BigNumberish,
  fees1: BigNumberish,
  owner = '0x0000000000000000000000000000000000000001',
) => ({
  call: jest.fn(async ({ data }: { data: string }) =>
    data.startsWith(POSITION_MANAGER.getSighash('ownerOf'))
      ? utils.defaultAbiCoder.encode(['address'], [owner])
      : collectCallResult(fees0, fees1),
  ),
});
