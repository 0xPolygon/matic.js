/**
 * `POSClient` — top-level orchestrator for the Polygon PoS bridge SDK.
 *
 * # Why a dedicated class instead of a free factory
 *
 * Bridge flows compose: a single deposit needs the parent-chain
 * `RootChainManager`, the child-chain ERC-20, the predicate registry,
 * gas estimation across two chains, and (for the fast-exit path) a
 * proof-API client. Returning each of these from a separate factory
 * function would force every consumer to wire them together, with the
 * matching-network checks duplicated at every call site.
 *
 * `POSClient` owns that wiring: one async `init(config)` builds every
 * dependency once, validates that the address index can be fetched
 * (so configuration errors surface at construction time, not on first
 * use), and exposes the bridge surface through three named handles:
 * `parent.{erc20,erc721,erc1155}(addr)` and `child.{erc20,...}(addr)`
 * for token-specific work, plus `rootChainManager` for raw deposit /
 * exit calls.
 *
 * # Token handle lazy construction
 *
 * `parent.erc20(addr)` returns a fresh `ERC20` per call; we don't
 * cache. The `ContractCaller` inside is cheap to build (no I/O) and
 * caching by address would require a `WeakRef`-keyed map plus
 * lifetime semantics most consumers don't expect. Repeated calls with
 * the same address get equivalent behaviour at zero correctness cost.
 *
 * # Construction is async
 *
 * `init` performs one foreground fetch against the address index to
 * validate configuration. After that, the {@link AddressFetcher}'s
 * stale-while-revalidate cache means subsequent contract calls reuse
 * the cached value with no per-call cost; TTL refreshes happen in the
 * background.
 */

import type { Adapter, BlockTag, Hex, PreparedTx, TxResult } from './adapter.js';
import type { ContractCallerOptions } from './internal/contract-caller.js';
import type { Logger } from './logger.js';
import type { Network, NetworkAddresses } from './networks.js';
import type { CheckpointStatus, DepositStatus } from './pos/bridge-status.js';
import type { WithdrawStatus } from './pos/withdraw-status.js';
import type { AddressFetcher } from './services/address-service.js';

import { RootChainABI } from './abi/RootChain.js';
import { RootChainManagerABI } from './abi/RootChainManager.js';
import {
  AddressLookupError,
  ContractNotAvailableOnNetworkError,
  DepositError,
  BridgeStatusError,
  InitError,
  InvalidNumericValueError,
  OnlyAllowedOnMainnetError,
  ProofBuildError,
  withOperation
} from './errors.js';
import { encodeAbiParameters } from './internal/abi-encode.js';
import { createBridgeChildClient } from './internal/bridge-child-client.js';
import { ContractCaller } from './internal/contract-caller.js';
import { POSBridgeHelpers } from './internal/pos-bridge-helpers.js';
import { ProofApiClient } from './internal/proof-api-client.js';
import { noopLogger } from './logger.js';
import { L1_CHAIN_ID, L2_CHAIN_ID } from './networks.js';
import { ERC20 } from './pos/erc20.js';
import { ERC721 } from './pos/erc721.js';
import { ERC1155 } from './pos/erc1155.js';
import { GasSwapper } from './pos/gas_swapper.js';
import { RootChain } from './pos/root_chain.js';
import { RootChainManager } from './pos/root_chain_manager.js';
import { createAddressFetcher, trustedPredicates } from './services/address-service.js';

const DEFAULT_PROOF_CONCURRENCY = 4;
/** address(0xEeee...EEeE) — the bridge's sentinel for native ETH. */
const ETHER_ADDRESS = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const;

/**
 * Public configuration accepted by {@link POSClient.init}.
 *
 * No `version` field — the legacy `version: 'pos' | 'mintable'`
 * concept is gone; mintable variants are addressed via dedicated helpers
 * (e.g. `ERC1155.approveAllForMintable`).
 *
 * No `isParent` field — every public method is unambiguous via the
 * `parent.*` / `child.*` token handle factories.
 *
 * No `log: boolean` field — pass a real {@link Logger} to enable
 * logging; omit for the no-op default.
 *
 * No `resolution` field — the legacy SDK accepted an
 * UnstoppableDomains resolver here. Address-resolution is a consumer
 * concern; the SDK takes raw `0x`-addresses.
 */
export interface POSClientConfig {
  /** Polygon network — `'mainnet'` or `'amoy'`. */
  network: Network;
  /**
   * Parent-chain (Ethereum) adapter. Construct it with the factory for
   * the web3 library you use — `viemAdapter(...)` from
   * `@polygonlabs/maticjs/viem`, `ethersV5Adapter(...)` from
   * `.../ethers-v5`, or `ethersV6Adapter(...)` from `.../ethers-v6`. The
   * SDK never imports viem or ethers itself; the adapter you pass in is
   * the only place the chosen library is loaded.
   */
  parent: Adapter;
  /** Child-chain (Polygon) adapter; built the same way as `parent`. */
  child: Adapter;
  /**
   * Optional structural logger. Defaults to {@link noopLogger}; pass a
   * pino-shaped logger to surface SDK debug / warn / error events.
   */
  logger?: Logger;
  /**
   * Maximum concurrent receipt-fetch RPCs during proof construction.
   * Polygon mainnet blocks routinely contain 280+ transactions; firing
   * all of them at once trips RPC rate limits. Default: 4.
   */
  proofConcurrency?: number;
  /**
   * Base URL of a Polygon proof-generation API (e.g.
   * 'https://proof-generator.polygon.technology'). Optional — when
   * omitted, fast-exit methods throw ProofApiNotSetError
   * and all exit payloads are built locally from RPC. No default: the
   * fast path is opt-in, matching the 0.x setProofApi() behaviour.
   */
  proofGenerationApiUrl?: string;
  /**
   * L1 block tag the root-chain checkpoint reads pin to. Defaults to
   * `'safe'` to avoid reorg races: reading the checkpoint at `'latest'`
   * can observe an un-finalised header that is reorged out before the
   * exit payload reaches L1. Set to `'latest'` to trade safety for
   * lower latency, or `'finalized'` for maximum safety. Matches the 0.x
   * `rootChainDefaultBlock` knob.
   */
  rootChainDefaultBlock?: BlockTag;
  /**
   * Pre-resolved address index. When provided, the SDK never reaches
   * the CDN; the consumer is fully responsible for keeping these
   * addresses fresh across protocol redeployments.
   */
  addresses?: NetworkAddresses;
  /**
   * Chain ids for forks and devnets whose ids differ from the `network`
   * preset. When given it is used instead of the network pin: bridge writes
   * on `parent` are checked against `parent` and signed for it, writes on
   * `child` likewise. Declared by your own code, like {@link addresses};
   * the SDK never takes it from the RPC, so an RPC reporting any other
   * chain is still refused with `UnsupportedNetworkError` before signing.
   * Each must be a positive safe integer.
   */
  chainIds?: { parent: number; child: number };
  /**
   * Override the CDN base URL. Defaults to the value baked into the
   * SDK (`networks.ts`'s `ADDRESS_INDEX_URL`). Use for staging
   * mirrors or air-gapped deployments where the URL is reachable but
   * different.
   */
  addressIndexUrl?: string;
  /**
   * TTL for cached addresses, in milliseconds. Default 1 hour. Inside
   * the TTL window the cache is served synchronously; outside the
   * window the cache is still served immediately while a single
   * background refresh repopulates it. Ignored when {@link addresses}
   * is provided.
   */
  addressTTLMs?: number;
  /**
   * Hook invoked when a *background* address-cache refresh fails. The
   * cached value continues to be served and never propagates the
   * error to the caller (a stale value is better than a 500). Use
   * this to forward the error to your own logger / alerting.
   */
  onAddressRefreshError?: (err: Error) => void;
}

/**
 * The type of `pos.parent` and `pos.child`: lazy factories for token
 * handles on one chain. Constructing a fresh handle per call is cheap; the
 * handle holds a `ContractCaller` pinned to the address you pass in.
 */
export interface TokenHandleFactory {
  /** ERC-20 wrapper for the supplied token address on this chain. */
  erc20(addr: Hex): ERC20;
  /** ERC-721 wrapper for the supplied token address on this chain. */
  erc721(addr: Hex): ERC721;
  /** ERC-1155 wrapper for the supplied token address on this chain. */
  erc1155(addr: Hex): ERC1155;
}

/**
 * @deprecated Use {@link TokenHandleFactory}.
 * @hidden
 */
export type TokenNamespace = TokenHandleFactory;

/**
 * Top-level orchestrator. Construct via {@link POSClient.init}; the
 * constructor is private so misuse (skipping the address-index
 * validation, forgetting to inject the bridge helpers) cannot
 * happen.
 */
export class POSClient {
  /** Parent-chain (Ethereum) `RootChainManager` handle. */
  readonly rootChainManager: RootChainManager;
  /** Parent-chain (Ethereum) `RootChain` handle. */
  readonly rootChain: RootChain;
  /** Parent-chain (Ethereum) token factories. */
  readonly parent: TokenHandleFactory;
  /** Child-chain (Polygon) token factories. */
  readonly child: TokenHandleFactory;

  private readonly parentAdapter: Adapter;
  private readonly fetcher: AddressFetcher;
  private readonly logger: Logger;
  private readonly bridge: POSBridgeHelpers;
  private readonly rootChainManagerCaller: ContractCaller<typeof RootChainManagerABI>;
  private readonly proofGenerationApiUrl: string | undefined;

  private constructor(args: {
    rootChainManager: RootChainManager;
    rootChain: RootChain;
    parent: TokenHandleFactory;
    child: TokenHandleFactory;
    parentAdapter: Adapter;
    fetcher: AddressFetcher;
    logger: Logger;
    bridge: POSBridgeHelpers;
    rootChainManagerCaller: ContractCaller<typeof RootChainManagerABI>;
    proofGenerationApiUrl: string | undefined;
  }) {
    this.rootChainManager = args.rootChainManager;
    this.rootChain = args.rootChain;
    this.parent = args.parent;
    this.child = args.child;
    this.parentAdapter = args.parentAdapter;
    this.fetcher = args.fetcher;
    this.logger = args.logger;
    this.bridge = args.bridge;
    this.rootChainManagerCaller = args.rootChainManagerCaller;
    this.proofGenerationApiUrl = args.proofGenerationApiUrl;
  }

  /**
   * The configured proof-generation API base URL, or `undefined` when the
   * fast-exit path is disabled. Mirrors the 0.x `getProofApi()` accessor.
   */
  getProofApi(): string | undefined {
    return this.proofGenerationApiUrl;
  }

  /**
   * The resolved bridge contract addresses for the configured network.
   *
   * Surfaced so consumers can call contract methods the SDK doesn't wrap
   * directly — the escape hatch that replaces the 0.x `.method(...)`
   * accessor. Pair these addresses with the vendored ABIs exported from
   * `@polygonlabs/maticjs/abi` and your own viem / ethers client:
   *
   * ```ts
   * import { RootChainManagerABI } from '@polygonlabs/maticjs/abi';
   * const { RootChainManager } = await pos.getAddresses();
   * const value = await parentPublicClient.readContract({
   *   address: RootChainManager,
   *   abi: RootChainManagerABI,
   *   functionName: 'someUnwrappedMethod',
   *   args: [...]
   * });
   * ```
   *
   * Reads through the same {@link AddressFetcher} the bridge flows use,
   * so the value is served from the stale-while-revalidate cache (no
   * extra network round-trip in the common case) and reflects index
   * redeployments within the TTL window. When the client was constructed
   * with a `config.addresses` override, this returns that override
   * verbatim.
   */
  async getAddresses(): Promise<NetworkAddresses> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getAddresses', mode: 'read' },
      run: () => this.fetcher.get()
    });
  }

  /**
   * Build a fully-wired `POSClient`. Performs one foreground fetch
   * against the address index to surface configuration errors at
   * construction time; subsequent contract calls reuse the cached
   * fetcher.
   */
  static async init(config: POSClientConfig): Promise<POSClient> {
    return withOperation({
      error: InitError,
      info: { operation: 'init', mode: 'init' },
      run: () => POSClient.build(config)
    });
  }

  private static async build(config: POSClientConfig): Promise<POSClient> {
    const logger = config.logger ?? noopLogger;
    const proofConcurrency = config.proofConcurrency ?? DEFAULT_PROOF_CONCURRENCY;
    if (!Number.isInteger(proofConcurrency) || proofConcurrency < 1) {
      // Validated here rather than letting p-limit throw a bare
      // TypeError deep inside the first proof build — a config error
      // should fail at init, typed.
      throw new InvalidNumericValueError(
        `proofConcurrency must be a positive integer; got ${String(config.proofConcurrency)}`,
        { info: { proofConcurrency: config.proofConcurrency } }
      );
    }

    const declared = config.chainIds;
    if (declared !== undefined) {
      for (const side of ['parent', 'child'] as const) {
        const id = declared[side];
        if (!Number.isSafeInteger(id) || id < 1) {
          throw new InvalidNumericValueError(
            `chainIds.${side} must be a positive safe integer; got ${String(id)}`,
            { info: { value: id } }
          );
        }
      }
    }

    // Adapters arrive already constructed via their per-library
    // factories (viemAdapter / ethersV5Adapter / ethersV6Adapter) — no
    // selection step. This is what lets the SDK avoid a static import of
    // any web3 library: the factory the consumer imported is the only
    // place viem or ethers loads.
    const parentAdapter = config.parent;
    const childAdapter = config.child;

    const fetcher = createAddressFetcher({
      network: config.network,
      baseUrl: config.addressIndexUrl,
      ttlMs: config.addressTTLMs,
      initial: config.addresses,
      // A consumer hook wins; otherwise background refresh failures go
      // to the injected logger instead of vanishing — a silently-failing
      // refresh loop looks exactly like a healthy one otherwise.
      onRefreshError:
        config.onAddressRefreshError ??
        ((err): void => {
          logger.warn({ err }, 'background address-index refresh failed; serving cached addresses');
        })
    });

    // Foreground validation — surfaces network / parsing failures at
    // init time rather than on the first contract call. Subsequent
    // resolutions inside contract callers go through the same fetcher
    // and reuse the cache.
    const addresses = await fetcher.get();

    // Pinned from the network or declared by the caller in `chainIds`, never
    // read back from an RPC: every bridge write is checked against these
    // before anything is signed.
    const l1ChainId = declared?.parent ?? L1_CHAIN_ID[config.network];
    const l2ChainId = declared?.child ?? L2_CHAIN_ID[config.network];

    // Each caller is built once. The handle, the bridge helpers and (for the
    // ETH deposit) this client all use the same object, so they resolve the
    // contract's address through the one fetcher and share its cache.
    const rootChainManagerCaller = new ContractCaller({
      adapter: parentAdapter,
      getAddress: () => fetcher.get().then((a) => a.RootChainManager),
      abi: RootChainManagerABI,
      isParent: true,
      logger,
      chainId: l1ChainId
    });
    const rootChainCaller = new ContractCaller({
      adapter: parentAdapter,
      getAddress: () => fetcher.get().then((a) => a.RootChain),
      abi: RootChainABI,
      isParent: true,
      logger,
      chainId: l1ChainId
    });

    const rootChainManager = new RootChainManager({ caller: rootChainManagerCaller });

    const rootChain = new RootChain({
      caller: rootChainCaller,
      ...(config.rootChainDefaultBlock !== undefined
        ? { defaultBlock: config.rootChainDefaultBlock }
        : {})
    });

    // Build the proof-API client only when a URL is configured. Absence
    // means the fast path is disabled (opt-in), matching 0.x setProofApi.
    const proofApiClient =
      config.proofGenerationApiUrl !== undefined
        ? new ProofApiClient({ baseUrl: config.proofGenerationApiUrl, network: config.network })
        : undefined;

    // GasSwapper is only deployed on some networks. Construct only
    // when the address index actually carries one; absence is normal
    // on Amoy and any network where the swap helper isn't deployed.
    const gasSwapper =
      addresses.GasSwapper !== undefined
        ? new GasSwapper({
            adapter: parentAdapter,
            chainId: l1ChainId,
            // The fetcher's `get()` returns a fresh object every
            // refresh; re-read so a redeployment is picked up.
            getAddress: () =>
              fetcher.get().then((a) => {
                if (a.GasSwapper === undefined) {
                  throw new ContractNotAvailableOnNetworkError(
                    'GasSwapper address disappeared from the address index after init',
                    { info: { contract: 'GasSwapper' } }
                  );
                }
                return a.GasSwapper;
              }),
            logger
          })
        : undefined;

    const childBridgeClient = createBridgeChildClient(childAdapter);

    const bridge = new POSBridgeHelpers({
      rootChainManagerCaller,
      rootChainCaller,
      childClient: childBridgeClient,
      childAdapter,
      parentAdapter,
      childChainId: l2ChainId,
      getTrustedPredicates: async () => trustedPredicates(await fetcher.get()),
      ...(proofApiClient !== undefined ? { proofApiClient } : {}),
      ...(config.rootChainDefaultBlock !== undefined
        ? { rootChainDefaultBlock: config.rootChainDefaultBlock }
        : {}),
      logger,
      proofConcurrency
    });

    const parent: TokenHandleFactory = {
      erc20: (addr) =>
        new ERC20({
          tokenAddress: addr,
          isParent: true,
          chainId: l1ChainId,
          adapter: parentAdapter,
          bridge,
          rootChainManager,
          gasSwapper,
          parentAdapter,
          encodeParameters: encodeAbiParameters,
          logger
        }),
      erc721: (addr) =>
        new ERC721({
          tokenAddress: addr,
          isParent: true,
          chainId: l1ChainId,
          adapter: parentAdapter,
          bridge,
          rootChainManager,
          parentAdapter,
          encodeParameters: encodeAbiParameters,
          logger
        }),
      erc1155: (addr) =>
        new ERC1155({
          tokenAddress: addr,
          isParent: true,
          chainId: l1ChainId,
          adapter: parentAdapter,
          bridge,
          rootChainManager,
          parentAdapter,
          encodeParameters: encodeAbiParameters,
          mintablePredicateAddress: addresses.MintableERC1155Predicate,
          logger
        })
    };

    const child: TokenHandleFactory = {
      erc20: (addr) =>
        new ERC20({
          tokenAddress: addr,
          isParent: false,
          chainId: l2ChainId,
          adapter: childAdapter,
          bridge,
          rootChainManager,
          gasSwapper,
          parentAdapter,
          encodeParameters: encodeAbiParameters,
          logger
        }),
      erc721: (addr) =>
        new ERC721({
          tokenAddress: addr,
          isParent: false,
          chainId: l2ChainId,
          adapter: childAdapter,
          bridge,
          rootChainManager,
          parentAdapter,
          encodeParameters: encodeAbiParameters,
          logger
        }),
      erc1155: (addr) =>
        new ERC1155({
          tokenAddress: addr,
          isParent: false,
          chainId: l2ChainId,
          adapter: childAdapter,
          bridge,
          rootChainManager,
          parentAdapter,
          encodeParameters: encodeAbiParameters,
          mintablePredicateAddress: addresses.MintableERC1155Predicate,
          logger
        })
    };

    return new POSClient({
      rootChainManager,
      rootChain,
      parent,
      child,
      parentAdapter,
      fetcher,
      logger,
      bridge,
      rootChainManagerCaller,
      proofGenerationApiUrl: config.proofGenerationApiUrl
    });
  }

  // -------------------------------------------------------------------
  // Bridge helpers — exposed flat on POSClient for symmetry with the
  // legacy `pos.client.exitUtil.<method>` access shape consumers like
  // proof-generation-api relied on. The internal `POSBridgeHelpers`
  // class stays internal; only its public methods surface here.
  // -------------------------------------------------------------------

  /** Predicate contract for `tokenAddress`, looked up via RootChainManager. */
  async getPredicateAddress(tokenAddress: string): Promise<string> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getPredicateAddress', mode: 'read', tokenAddress },
      run: () => this.bridge.getPredicateAddress(tokenAddress)
    });
  }

  /**
   * Where a burn-tx with the given event signature stands on the exit path:
   * `{ exited: true }`, or `{ exited: false, reason }` with `'pending'` while the tx is in no block, `'not-checkpointed'`
   * while it waits for its checkpoint and `'not-exited'` once it is
   * checkpointed and ready to exit.
   */
  async getWithdrawStatus(burnTxHash: string, eventSignature: string): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getWithdrawStatus', mode: 'read', burnTxHash },
      run: () => this.bridge.getWithdrawStatus(burnTxHash, eventSignature)
    });
  }

  /** Same as {@link getWithdrawStatus} but for the n-th matching log. */
  async getWithdrawStatusOnIndex(
    burnTxHash: string,
    eventSignature: string,
    index: number
  ): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getWithdrawStatusOnIndex', mode: 'read', burnTxHash, index },
      run: () => this.bridge.getWithdrawStatusOnIndex(burnTxHash, index, eventSignature)
    });
  }

  /**
   * Whether the block containing `burnTxHash` has been checkpointed on the
   * parent chain: `{ checkpointed: true }`, or `{ checkpointed: false,
   * reason }` with `'pending'` while the tx is in no block and
   * `'not-checkpointed'` once it is mined and waiting. Consumers building
   * exit payloads outside the standard token flows (sync block
   * transactions, custom bridge events) poll this first; the builders still
   * throw `BurnTxNotCheckpointedError` because they require it.
   */
  async getCheckpointStatus(burnTxHash: string): Promise<CheckpointStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getCheckpointStatus', mode: 'read', burnTxHash },
      run: () => this.bridge.getCheckpointStatus(burnTxHash)
    });
  }

  /**
   * Build the bytes that go to `RootChainManager.exit(payload)`.
   * Exposed for consumers (e.g. the proof-generation-api service)
   * that need exit payloads for arbitrary event signatures, not just
   * the ERC-20/721/1155 transfer events the token classes hard-wire.
   *
   * Pass `isFast: true` to use the proof-API path (requires
   * `proofGenerationApiUrl` in the client config).
   */
  async buildExitPayload(
    burnTxHash: string,
    eventSignature: string,
    isFast = false
  ): Promise<string> {
    return withOperation({
      error: ProofBuildError,
      info: { operation: 'buildExitPayload', mode: 'read', burnTxHash, isFast },
      run: () => this.bridge.buildExitPayload(burnTxHash, eventSignature, isFast)
    });
  }

  /**
   * Same as {@link buildExitPayload} but builds the payload for the
   * n-th matching log under the burn tx — used by NFT transfers that
   * emit multiple `Transfer` events under a single tx hash.
   */
  async buildExitPayloadOnIndex(
    burnTxHash: string,
    eventSignature: string,
    index: number,
    isFast = false
  ): Promise<string> {
    return withOperation({
      error: ProofBuildError,
      info: { operation: 'buildExitPayloadOnIndex', mode: 'read', burnTxHash, index, isFast },
      run: () => this.bridge.buildExitPayloadOnIndex(burnTxHash, eventSignature, index, isFast)
    });
  }

  /**
   * Build an exit payload for EVERY matching log under the burn tx —
   * used when a single burn transaction transferred multiple tokens
   * (the legacy `buildMultiplePayloadsForExit`). Each returned hex goes
   * to its own `RootChainManager.exit(payload)` call.
   *
   * Pass `isFast: true` to fetch the pre-built array from the proof API
   * (requires `proofGenerationApiUrl` in the client config).
   */
  async buildExitPayloads(
    burnTxHash: string,
    eventSignature: string,
    isFast = false
  ): Promise<string[]> {
    return withOperation({
      error: ProofBuildError,
      info: { operation: 'buildExitPayloads', mode: 'read', burnTxHash, isFast },
      run: () => this.bridge.buildExitPayloads(burnTxHash, eventSignature, isFast)
    });
  }

  /**
   * Whether a deposit's state-sync has been applied on the child chain:
   * `{ deposited: true }`, or `{ deposited: false, reason }` with
   * `'pending'` while the deposit tx is in no block, `'not-synced'` once
   * it is mined and the child `StateReceiver` has not caught up, and
   * `'delivery-failed'` (with `stateId`, `receiver`, `record` and `replayable`) once
   * the `StateReceiver` reached it but holds a failed record for it. Reads
   * the deposit's `StateSynced` event from the parent-chain receipt and
   * compares its state id against `StateReceiver.lastStateId()`; a
   * transaction with several such events is reported by the first.
   *
   * Failed records are read from both stores the `StateReceiver` keeps:
   * `record: 'payload'` for a delivery that failed before the Uburu fork,
   * `'hash'` for one since. Failures from before PIP-36 are kept in neither
   * and read as delivered. Both reads need a `StateReceiver` with the Uburu
   * fork's code, as Polygon mainnet and Amoy have; on an older child chain
   * the call reverts and the read rejects with your client library's own
   * call error rather than answering.
   *
   * On `'delivery-failed'` the next step is {@link replayDeposit} with the same
   * `depositTxHash` (or {@link prepareReplayDeposit} for an unsigned
   * transaction); nothing in the answer needs to be re-derived or passed
   * back. `'pending'` and `'not-synced'` resolve on their own: keep polling.
   */
  async getDepositStatus(depositTxHash: string): Promise<DepositStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getDepositStatus', mode: 'read', transactionHash: depositTxHash },
      run: () => this.bridge.getDepositStatus(depositTxHash)
    });
  }

  /**
   * Resend a deposit whose child-chain delivery failed, from the child-chain
   * signer, paying the gas. Call it after {@link getDepositStatus} answered
   * `{ deposited: false, reason: 'delivery-failed', replayable: true }`, with
   * the same `depositTxHash`; the SDK re-reads the deposit and refuses, with
   * `DepositNotReplayableError` (carrying the status it read in
   * `info.status`) under `DepositError` and nothing sent, for any other
   * status: not mined yet, not yet reached by the state receiver, already
   * delivered or replayed, or a failed record that is not this deposit's
   * (`replayable: false`). The call is chosen from the status's `record`:
   * `replayFailedStateSyncWithData(stateId, receiver, data)` for `'hash'`,
   * `replayFailedStateSync(stateId)` for `'payload'`, both on the child
   * chain's `StateReceiver`.
   *
   * The state receiver forwards this transaction's gas to the receiving
   * contract, so the per-record limit that failed the delivery does not
   * apply. The receiving contract may still reject the replay (it already
   * processed the message, a token hook reverts, …): without
   * `options.gasLimit` that is your client library's own `eth_estimateGas`
   * error, before anything is broadcast; with it, the transaction is sent
   * and reverts on chain. Anyone may replay a record; it is cleared only by
   * a replay the receiver accepts, after which the deposit reads
   * `{ deposited: true }`. If someone else's replay clears it between the
   * SDK's read and your send, the state receiver itself reverts `!found`;
   * that is also your client library's error, and `getDepositStatus` then
   * reads `{ deposited: true }`. Use {@link prepareReplayDeposit} to sign through
   * a Safe, a bundler or a batch.
   */
  // Positional `(depositTxHash, options)` like every public write on this
  // client, although the repo rule prefers a params object for two or more
  // parameters: one public method in a different shape would be the odd one
  // out. The internal helpers take params objects.
  async replayDeposit(
    depositTxHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'replayDeposit', mode: 'write', transactionHash: depositTxHash },
      run: () => this.bridge.replayDeposit({ depositTxHash, options })
    });
  }

  /**
   * Same as {@link replayDeposit} but returns the unsigned `{ to, data }`.
   * Call it under the same conditions as {@link replayDeposit}; it refuses
   * with the same `DepositNotReplayableError`. Unlike the other `prepareXxx`
   * methods this one reads the chain: the deposit's parent-chain receipt and
   * the state receiver's failed record are what the calldata is built from.
   * It still estimates no gas and checks no chain id.
   */
  async prepareReplayDeposit(
    depositTxHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareReplayDeposit', mode: 'prepare', transactionHash: depositTxHash },
      run: () => this.bridge.prepareReplayDeposit({ depositTxHash, options })
    });
  }

  /**
   * Build a Merkle inclusion proof for `blockNumber` against the header
   * range `[start, end]`. Generic block-proof builder for non-token
   * use cases — sync block transactions, custom bridge events, plasma
   * exit proofs, anything that needs the same proof shape outside the
   * standard token-class flows.
   */
  async getBlockProof(blockNumber: number, range: { start: number; end: number }): Promise<string> {
    return withOperation({
      error: ProofBuildError,
      info: { operation: 'getBlockProof', mode: 'read' },
      run: () => this.bridge.getBlockProof(blockNumber, range)
    });
  }

  /**
   * Bridge-deposit native ETH for `userAddress`. Hoisted to the
   * top-level client because ETH has no token contract, so this
   * doesn't fit naturally on `parent.erc20(...)`.
   */
  async depositEther(
    amount: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'depositEther', mode: 'write', method: 'depositEtherFor' },
      run: () =>
        this.rootChainManagerCaller.write('depositEtherFor', [userAddress], {
          ...options,
          value: amount
        })
    });
  }

  /** Same as {@link depositEther} but returns the unsigned `{ to, data, value? }`. */
  async prepareDepositEther(
    amount: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDepositEther', mode: 'prepare', method: 'depositEtherFor' },
      run: () =>
        this.rootChainManagerCaller.prepareWrite('depositEtherFor', [userAddress], {
          ...options,
          value: amount
        })
    });
  }

  /**
   * Bridge-deposit ETH plus an ETH→token swap via the GasSwapper
   * helper. Mainnet-only; the GasSwapper contract is not deployed on
   * Amoy or any future testnet.
   */
  async depositEtherWithGas(
    amount: bigint,
    userAddress: string,
    swapEthAmount: bigint,
    swapCallData: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'depositEtherWithGas', mode: 'write', method: 'swapAndBridge' },
      run: async () => {
        const swapper = await this.requireGasSwapper();
        const chainId = await this.parentAdapter.getChainId();
        if (chainId !== 1) {
          throw new OnlyAllowedOnMainnetError(
            'depositEtherWithGas is only allowed on Ethereum mainnet',
            { info: { chainId } }
          );
        }
        const amountInABI = encodeAbiParameters([amount], ['uint256']);
        return swapper.depositWithGas(ETHER_ADDRESS, amountInABI, userAddress, swapCallData, {
          ...options,
          value: amount + swapEthAmount
        });
      }
    });
  }

  /** Same as {@link depositEtherWithGas} but returns the unsigned `{ to, data, value? }`. */
  async prepareDepositEtherWithGas(
    amount: bigint,
    userAddress: string,
    swapEthAmount: bigint,
    swapCallData: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDepositEtherWithGas', mode: 'prepare', method: 'swapAndBridge' },
      run: async () => {
        const swapper = await this.requireGasSwapper();
        const chainId = await this.parentAdapter.getChainId();
        if (chainId !== 1) {
          throw new OnlyAllowedOnMainnetError(
            'depositEtherWithGas is only allowed on Ethereum mainnet',
            { info: { chainId } }
          );
        }
        const amountInABI = encodeAbiParameters([amount], ['uint256']);
        return swapper.prepareDepositWithGas(
          ETHER_ADDRESS,
          amountInABI,
          userAddress,
          swapCallData,
          {
            ...options,
            value: amount + swapEthAmount
          }
        );
      }
    });
  }

  // -------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------

  /**
   * Build a fresh `GasSwapper` handle on demand. We don't pre-build
   * one in `init()` because the swapper is mainnet-only — most
   * consumers never call into it, and synthesising the handle here
   * keeps the success-path I/O during `init()` minimal.
   */
  private async requireGasSwapper(): Promise<GasSwapper> {
    const addresses = await this.fetcher.get();
    if (addresses.GasSwapper === undefined) {
      throw new ContractNotAvailableOnNetworkError(
        'GasSwapper is not deployed/configured on this network'
      );
    }
    return new GasSwapper({
      adapter: this.parentAdapter,
      getAddress: () =>
        this.fetcher.get().then((a) => {
          if (a.GasSwapper === undefined) {
            throw new ContractNotAvailableOnNetworkError(
              'GasSwapper address disappeared from the address index',
              { info: { contract: 'GasSwapper' } }
            );
          }
          return a.GasSwapper;
        }),
      logger: this.logger
    });
  }
}
