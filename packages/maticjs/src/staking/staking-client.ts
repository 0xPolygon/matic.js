/**
 * `StakingClient` — entry point for Polygon PoS validator and delegator
 * staking, served from `@polygonlabs/maticjs/staking`.
 *
 * Staking lives on the parent chain only (StakeManager, the per-validator
 * ValidatorShare proxies and both staking tokens are Ethereum / Sepolia
 * contracts), so the client takes a single `parent` adapter rather than
 * the bridge's parent + child pair. Addresses come from the same CDN
 * address index the bridge reads, through the same stale-while-revalidate
 * fetcher, so a protocol redeploy is picked up within the TTL.
 */

import type { Adapter, Hex } from '../adapter.js';
import type { Logger } from '../logger.js';
import type { Network, NetworkAddresses } from '../networks.js';
import type { StakingAddresses } from './addresses.js';

import {
  AddressLookupError,
  ContractNotAvailableOnNetworkError,
  InitError,
  withOperation
} from '../errors.js';
import { noopLogger } from '../logger.js';
import { L1_CHAIN_ID } from '../networks.js';
import { createAddressFetcher, isIndexAddress } from '../services/address-service.js';
import { classifyStakingAddresses, STAKING_ADDRESS_KEYS } from './addresses.js';
import { StakeManager } from './stake-manager.js';
import { StakingToken } from './staking-token.js';
import { ValidatorShare } from './validator-share.js';

export type { StakingAddresses } from './addresses.js';

/**
 * What the client resolves addresses from: the full bridge index (CDN,
 * mirror or full override), or the three staking addresses alone.
 * @inline
 */
type StakingAddressIndex = NetworkAddresses | StakingAddresses;

/**
 * The contract addresses a staking client is currently using.
 *
 * Returned by {@link StakingClient.getAddresses}. `StakeManager`,
 * `MaticToken` and `PolToken` are always present, so you never need to
 * check them for `undefined`. When the client loaded the full network
 * address index (the default, or a full index passed as `addresses`), the
 * object also carries that index's other contract addresses; when it was
 * created from only the three staking addresses, it carries just those.
 * @inline
 * @category Expanded in place
 */
export type ResolvedStakingAddresses = StakingAddressIndex & StakingAddresses;

interface StakingAddressSource {
  get(): Promise<StakingAddressIndex>;
}

// Passing a full NetworkAddresses index as `addresses` is kept for
// compatibility only and will be removed in the next major version.
/**
 * Settings for creating a staking client.
 *
 * You pass it to {@link StakingClient.init}. Only `network` and `parent` are
 * required; by default the client loads the staking contract addresses from
 * the published network address index and refreshes them in the background.
 * @group Client
 */
export interface StakingClientConfig {
  /** Polygon network to stake on. Use `'mainnet'` (contracts on Ethereum) or `'amoy'` (contracts on Sepolia). */
  network: Network;
  /**
   * Adapter for Ethereum (Sepolia on amoy) that every staking read and
   * write goes through. Build it with `viemAdapter`, `ethersV5Adapter` or
   * `ethersV6Adapter` from your web3 library's adapter entry.
   */
  parent: Adapter;
  /** Logger for the client's debug and warning output; when omitted, nothing is logged. */
  logger?: Logger;
  /**
   * Contract addresses to use instead of loading them; when given, the
   * client never fetches the address index. Pass the three staking addresses
   * as a {@link StakingAddresses} object. Missing or malformed staking
   * addresses make `init` reject.
   */
  addresses?: NetworkAddresses | StakingAddresses;
  /** Base URL to load the address index from, for a staging mirror or an air-gapped deployment. Ignored when `addresses` is given. */
  addressIndexUrl?: string;
  /** How long loaded addresses are used before a background refresh, in milliseconds. Defaults to one hour. Ignored when `addresses` is given. */
  addressTTLMs?: number;
  /** Called with the error when a background address refresh fails; the client keeps using the cached addresses. Defaults to a warning through `logger`. */
  onAddressRefreshError?: (err: Error) => void;
}

type StakingAddressKey = (typeof STAKING_ADDRESS_KEYS)[number];

/**
 * Narrow an index to {@link ResolvedStakingAddresses}, or throw the
 * typed error naming every staking key it lacks. Returns a fresh object
 * so callers cannot mutate the source's view.
 */
function withStakingKeys({
  network,
  addresses
}: {
  network: Network;
  addresses: StakingAddressIndex;
}): ResolvedStakingAddresses {
  const { StakeManager, MaticToken, PolToken } = addresses;
  if (StakeManager === undefined || MaticToken === undefined || PolToken === undefined) {
    throw missingError(
      network,
      STAKING_ADDRESS_KEYS.filter((key) => addresses[key] === undefined)
    );
  }
  return { ...addresses, StakeManager, MaticToken, PolToken };
}

function missingError(
  network: Network,
  missing: readonly StakingAddressKey[]
): ContractNotAvailableOnNetworkError {
  return new ContractNotAvailableOnNetworkError(
    `Address index for ${network} lacks staking contracts: ${missing.join(', ')}`,
    { info: { network, missing: [...missing] } }
  );
}

/**
 * Fixed source for a staking-only override. Validated with the same
 * address shape check as the index parser: an absent or malformed key
 * fails init with `ContractNotAvailableOnNetworkError`, as it would for a
 * full index lacking it. The plain-JS consumers this override serves get
 * no help from the types.
 */
function stakingOnlySource(
  network: Network,
  override: Readonly<Partial<Record<StakingAddressKey, unknown>>>
): StakingAddressSource {
  const { StakeManager, MaticToken, PolToken } = override;
  if (!isIndexAddress(StakeManager) || !isIndexAddress(MaticToken) || !isIndexAddress(PolToken)) {
    throw missingError(
      network,
      STAKING_ADDRESS_KEYS.filter((key) => !isIndexAddress(override[key]))
    );
  }
  const fixed: StakingAddresses = { StakeManager, MaticToken, PolToken };
  // Fresh copy per call, as the bridge fetcher does: callers must not be
  // able to mutate the client's view.
  return { get: () => Promise.resolve({ ...fixed }) };
}

/**
 * The client for Polygon PoS staking: delegate POL to a validator, claim rewards, or run a validator.
 *
 * Before you create one you need one adapter, for Ethereum, made with
 * `viemAdapter`, `ethersV6Adapter` or `ethersV5Adapter`; the staking contracts
 * are all on Ethereum (Sepolia on the `amoy` test network). Then call
 * `StakingClient.init`. Example, the whole of `examples/staking-read.ts`:
 *
 * {@includeCode ../../examples/staking-read.ts}
 *
 * The client gives you a handle for each contract: `staking.pol` and
 * `staking.matic` for the tokens, `staking.stakeManager` for validators and
 * protocol reads, and `staking.validatorShare(address)` for delegating to one
 * validator. To send transactions, create the adapter with a wallet or signer.
 * @group Client
 */
export class StakingClient {
  /**
   * Handle for the StakeManager contract: validator staking actions and
   * protocol-wide reads such as a validator's details or the current epoch.
   * Created by `init`; use it directly.
   */
  readonly stakeManager: StakeManager;
  /**
   * Handle for the MATIC token: balance, allowance and approval for the
   * StakeManager. Created by `init`. MATIC has no permit support, so its
   * permit methods reject.
   */
  readonly matic: StakingToken;
  /**
   * Handle for the POL token: balance, allowance and approval for the
   * StakeManager, plus permit typed data for delegating without a separate
   * approval. Created by `init`.
   */
  readonly pol: StakingToken;

  private readonly fetcher: StakingAddressSource;
  private readonly parent: Adapter;
  private readonly logger: Logger;
  private readonly l1ChainId: number;
  private readonly network: Network;

  private constructor(args: {
    fetcher: StakingAddressSource;
    parent: Adapter;
    logger: Logger;
    l1ChainId: number;
    network: Network;
  }) {
    this.fetcher = args.fetcher;
    this.parent = args.parent;
    this.logger = args.logger;
    this.l1ChainId = args.l1ChainId;
    this.network = args.network;

    const { fetcher, network } = args;
    // Re-read on every call so TTL refreshes reach the callers; a refresh
    // that drops a key fails the call with the same typed error as init.
    const resolve = (key: StakingAddressKey) => async (): Promise<Hex> => {
      const value = (await fetcher.get())[key];
      if (value === undefined) throw missingError(network, [key]);
      return value;
    };
    const shared = { adapter: args.parent, logger: args.logger, l1ChainId: args.l1ChainId };
    const getStakeManagerAddress = resolve('StakeManager');

    this.stakeManager = new StakeManager({ ...shared, getAddress: getStakeManagerAddress });
    this.matic = new StakingToken({
      ...shared,
      getAddress: resolve('MaticToken'),
      getStakeManagerAddress,
      supportsPermit: false,
      tokenLabel: 'MaticToken'
    });
    this.pol = new StakingToken({
      ...shared,
      getAddress: resolve('PolToken'),
      getStakeManagerAddress,
      supportsPermit: true,
      tokenLabel: 'PolToken'
    });
  }

  /**
   * Creates a staking client and loads the staking contract addresses.
   *
   * Call it once and reuse the client. Before returning it fetches the
   * address index, or validates the `addresses` you passed, so a wrong
   * network, URL or address override fails here rather than on the first
   * transaction. Such a failure rejects with `InitError`, whose cause names
   * the problem (for example `ContractNotAvailableOnNetworkError` when a
   * staking address is missing, or `HttpRequestFailedError` when the address
   * index cannot be fetched); an error from your wallet, your node or your
   * web3 library is rethrown unchanged.
   *
   * The example at the top of this page shows a complete call, including the adapter.
   *
   * @param config - The network, the Ethereum adapter and optional address settings.
   * @returns A ready staking client.
   */
  static async init(config: StakingClientConfig): Promise<StakingClient> {
    return withOperation({
      error: InitError,
      info: { operation: 'init', mode: 'init' },
      run: async () => {
        const logger = config.logger ?? noopLogger;
        const override = config.addresses;
        const fetcher: StakingAddressSource =
          override !== undefined && classifyStakingAddresses(override) === 'staking-only'
            ? stakingOnlySource(config.network, override)
            : createAddressFetcher({
                network: config.network,
                baseUrl: config.addressIndexUrl,
                ttlMs: config.addressTTLMs,
                initial: override,
                // Same default as the bridge client: a silently failing refresh
                // loop is indistinguishable from a healthy one.
                onRefreshError:
                  config.onAddressRefreshError ??
                  ((err): void => {
                    logger.warn(
                      { err },
                      'background address-index refresh failed; serving cached addresses'
                    );
                  })
              });

        withStakingKeys({ network: config.network, addresses: await fetcher.get() });

        return new StakingClient({
          fetcher,
          parent: config.parent,
          logger,
          l1ChainId: L1_CHAIN_ID[config.network],
          network: config.network
        });
      }
    });
  }

  /**
   * Returns a handle for delegating to one validator through its ValidatorShare contract.
   *
   * Each validator has its own ValidatorShare contract; get its address with
   * `stakeManager.getValidatorContract({ validatorId })`. Creating the
   * handle makes no network call, so you can create one whenever you need it.
   * @param address - The 0x-prefixed address of the validator's ValidatorShare contract on Ethereum: what `staking.stakeManager.getValidatorContract({ validatorId })` returned.
   * @returns A {@link ValidatorShare} bound to that address.
   */
  validatorShare(address: Hex): ValidatorShare {
    return new ValidatorShare({
      adapter: this.parent,
      logger: this.logger,
      l1ChainId: this.l1ChainId,
      address
    });
  }

  /**
   * Returns the contract addresses the client is currently using.
   *
   * Use it to display or log which StakeManager and token contracts are in
   * use. With the published address index the result follows background
   * refreshes. Rejects with `AddressLookupError`, caused by
   * `ContractNotAvailableOnNetworkError`, if a refresh has dropped one of the
   * staking addresses.
   * @returns The three staking addresses, plus the index's other addresses when the full index was loaded.
   */
  async getAddresses(): Promise<ResolvedStakingAddresses> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getAddresses', mode: 'read' },
      run: async () => {
        return withStakingKeys({ network: this.network, addresses: await this.fetcher.get() });
      }
    });
  }
}
