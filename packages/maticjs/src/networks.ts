// The CDN at `ADDRESS_INDEX_URL` exposes one address index per network at
// `<baseUrl>/<segment>/index.json`, where the segment comes from
// `ADDRESS_INDEX_PATH`. New networks are added here once the
// Polygon ops team publishes a corresponding index.
/**
 * The name of a Polygon PoS bridge network the SDK can connect to.
 *
 * `'mainnet'` is Ethereum with Polygon PoS; `'amoy'` is Sepolia with the
 * Amoy testnet. You pass it as `network` in `POSClient.init`. The SDK uses
 * it to pick the bridge contract address list it downloads from Polygon's
 * hosted address index, and the chain ids it checks every write against.
 * @group Client
 * @inline
 * @category Expanded in place
 */
export type Network = 'mainnet' | 'amoy';

/**
 * Per-network path segment under the CDN base URL. These are the SAME
 * files `@maticnetwork/maticjs` 3.9.x consumers fetch — the legacy SDK
 * took separate `network`/`version` config values (`mainnet`+`v1`,
 * `testnet`+`amoy`) and joined them into the path, so the segments are
 * deliberately irregular: there is no `amoy/v1` on the CDN (that path
 * returns the origin's HTML fallback page), and inventing a new layout
 * would fork the source of truth ops actually maintains.
 */
export const ADDRESS_INDEX_PATH: Record<Network, string> = {
  mainnet: 'mainnet/v1',
  amoy: 'testnet/amoy'
};

// Addresses are typed as `0x${string}` (viem's `Address` shape) so they
// compose with viem's typed contract calls without an extra cast.
/**
 * The bridge contract addresses for one network, as 0x-prefixed hex.
 *
 * You get it from `pos.getAddresses()`, or you pass your own as
 * `addresses` in `POSClient.init` so the SDK does not download the list.
 * Use it to call a bridge contract the SDK does not wrap, with the ABIs
 * from `@polygonlabs/maticjs/abi`. The fields marked optional are not
 * deployed or listed on every network; all others are required to use
 * the bridge.
 *
 * Example, the whole of `examples/addresses-override.ts`:
 *
 * {@includeCode ../examples/addresses-override.ts}
 * @group Advanced
 */
export interface NetworkAddresses {
  /**
   * The PoS bridge's own entry point for deposits and exits. The Plasma
   * bridge does not use it. It is not `RootChain`, despite the name.
   */
  RootChainManager: `0x${string}`;
  /** The ERC-20 predicate on Ethereum: the spender you approve before an ERC-20 deposit. */
  ERC20Predicate: `0x${string}`;
  /** The dedicated USDC predicate proxy, once the PoS USDC reserve cutover is active. */
  USDCBridgePredicate?: `0x${string}`;
  /** The ERC-721 predicate on Ethereum: the contract you approve to move tokens for an ERC-721 deposit. */
  ERC721Predicate: `0x${string}`;
  /** The ERC-1155 predicate on Ethereum: the contract you approve to move tokens for an ERC-1155 deposit. */
  ERC1155Predicate: `0x${string}`;
  /** The Ether predicate on Ethereum, the bridge contract for ETH deposits and exits. */
  EtherPredicate: `0x${string}`;
  /**
   * The checkpoint contract. It stores the checkpoint headers that every exit
   * proof is checked against, for the PoS bridge and the Plasma bridge alike.
   * It is not `RootChainManager`.
   */
  RootChain: `0x${string}`;
  /**
   * The GasSwapper contract on Ethereum, used by the deposit-with-gas methods.
   *
   * `ERC20.depositWithGas` and `pos.depositEtherWithGas` call it. It is
   * absent where it is not deployed, and those methods then reject.
   */
  GasSwapper?: `0x${string}`;
  /**
   * The predicate for mintable ERC-1155 tokens, which are minted on Ethereum
   * when they exit. It is the operator `ERC1155.approveAllForMintable`
   * approves. Only some networks list it; where it is absent that method
   * rejects with an `ApproveError` whose cause is
   * `ContractNotAvailableOnNetworkError`.
   */
  MintableERC1155Predicate?: `0x${string}`;
  // Optional like the ERC-1155 one; they widen the set of predicates
  // `typeToPredicate` may legitimately return for mint-on-exit tokens.
  /**
   * The predicate for mintable ERC-20 tokens, which are minted on Ethereum
   * when they exit. Only some networks list it.
   */
  MintableERC20Predicate?: `0x${string}`;
  /**
   * The predicate for mintable ERC-721 tokens, which are minted on Ethereum
   * when they exit. Only some networks list it.
   */
  MintableERC721Predicate?: `0x${string}`;
  /**
   * The StakeManager contract on Ethereum, used by the
   * staking client. Optional, so a bridge-only `addresses` object can leave
   * it out; `StakingClient.init` rejects with an
   * `InitError` whose cause is `ContractNotAvailableOnNetworkError` when it is
   * missing.
   */
  StakeManager?: `0x${string}`;
  /** The MATIC token on Ethereum, used by the staking client. Optional for the same reason as `StakeManager`. */
  MaticToken?: `0x${string}`;
  /** The POL token on Ethereum, used by the staking client. Optional for the same reason as `StakeManager`. */
  PolToken?: `0x${string}`;
}

/**
 * Parent chain id per network — the value of `Main.ChainId` in each
 * network's address index (Ethereum mainnet `1`, Sepolia `11155111`).
 * Every parent-chain write is pinned to it, so a wallet or RPC that
 * reports another chain is refused before anything is signed.
 */
export const L1_CHAIN_ID: Record<Network, number> = {
  mainnet: 1,
  amoy: 11155111
};

/**
 * Child chain id per network — the value of `Matic.ChainId` in each
 * network's address index (Polygon PoS `137`, Amoy `80002`). Pinned for
 * the same reason as {@link L1_CHAIN_ID}: the chain id an RPC reports
 * is never the authority for where a signed write goes.
 */
export const L2_CHAIN_ID: Record<Network, number> = {
  mainnet: 137,
  amoy: 80002
};

/**
 * Default base URL for the CDN-hosted address index. Override per
 * `POSClient.init` for staging, mirrors, or air-gapped deployments —
 * a mirror must either replicate the CDN's layout and nested JSON
 * shape (see {@link ADDRESS_INDEX_PATH}) or serve a pre-flattened
 * `NetworkAddresses` object; the parser accepts both.
 *
 * Concrete URLs resolve as
 * `${ADDRESS_INDEX_URL}/${ADDRESS_INDEX_PATH[network]}/index.json`.
 */
export const ADDRESS_INDEX_URL = 'https://static.polygon.technology/network';

/**
 * Child-chain `StateReceiver` system contract.
 *
 * This is a Polygon genesis (predeployed) contract that lives at a fixed,
 * deterministic address baked into the bor genesis block — `0x…1001` on
 * BOTH mainnet and Amoy. Genesis system contracts never redeploy, so the
 * address is a compile-time constant rather than something fetched from
 * the CDN address index (which is why it is NOT part of
 * {@link NetworkAddresses}). `getDepositStatus` reads `lastStateId()` here to
 * confirm a deposit's state-sync has landed on the child chain.
 */
export const STATE_RECEIVER_ADDRESS = '0x0000000000000000000000000000000000001001' as const;
