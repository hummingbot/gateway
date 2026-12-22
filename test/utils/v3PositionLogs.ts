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

/** One simulated `collect` as the provider received it: the call's envelope and its decoded calldata. */
export interface SimulatedCollectRequest {
  to: string;
  from: string | undefined;
  tokenId: BigNumber;
  recipient: string;
  amount0Max: BigNumber;
  amount1Max: BigNumber;
}

const min = (a: BigNumber, b: BigNumber) => (a.lt(b) ? a : b);

/**
 * A provider whose `eth_call` answers the way the position manager does, for a position held
 * by `owner` that has earned `fees0`/`fees1` — what routes read a position's fees earned so
 * far from.
 *
 * It decodes every request rather than answering blindly: `ownerOf` returns `owner`, and a
 * simulated `collect` reverts unless it is sent `from` the owner and asks for something, then
 * pays no more than `amount0Max`/`amount1Max`. A helper that dropped `from` or asked for zero
 * therefore fails here as it would against a node. The decoded requests are kept in
 * `ownerOfRequests` and `collectRequests` for tests to assert on.
 */
export const positionManagerProvider = (
  fees0: BigNumberish,
  fees1: BigNumberish,
  owner = '0x0000000000000000000000000000000000000001',
) => {
  const ownerOfRequests: BigNumber[] = [];
  const collectRequests: SimulatedCollectRequest[] = [];
  const call = jest.fn(async ({ to, from, data }: { to: string; from?: string; data: string }) => {
    // Throws on any selector the position manager fragment above does not know.
    const { name, args } = POSITION_MANAGER.parseTransaction({ data });
    if (name === 'ownerOf') {
      ownerOfRequests.push(args.tokenId);
      return POSITION_MANAGER.encodeFunctionResult('ownerOf', [owner]);
    }
    if (name !== 'collect') throw new Error(`positionManagerProvider: unexpected call to ${name}`);

    const { tokenId, recipient, amount0Max, amount1Max } = args.params;
    collectRequests.push({ to, from, tokenId, recipient, amount0Max, amount1Max });
    // NonfungiblePositionManager.collect: isAuthorizedForToken, then require(amount0Max > 0 || amount1Max > 0).
    if (!from || utils.getAddress(from) !== utils.getAddress(owner)) {
      throw new Error('call revert exception: Not approved');
    }
    if (amount0Max.isZero() && amount1Max.isZero()) {
      throw new Error('call revert exception');
    }
    return collectCallResult(min(BigNumber.from(fees0), amount0Max), min(BigNumber.from(fees1), amount1Max));
  });
  return { call, ownerOfRequests, collectRequests };
};
