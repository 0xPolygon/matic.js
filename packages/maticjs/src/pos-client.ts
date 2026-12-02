// `POSClient` — top-level orchestrator for the Polygon PoS bridge SDK.
//
// # Why a dedicated class instead of a free factory
//
// Bridge flows compose: a single deposit needs the parent-chain
// `RootChainManager`, the child-chain ERC-20, the predicate registry,
// gas estimation across two chains, and (for the fast-exit path) a
// proof-API client. Returning each of these from a separate factory
// function would force every consumer to wire them together, with the
// matching-network checks duplicated at every call site.
//
// `POSClient` owns that wiring: one async `init(config)` builds every
// dependency once, validates that the address index can be fetched
// (so configuration errors surface at construction time, not on first
// use), and exposes the bridge surface through three named handles:
// `parent.{erc20,erc721,erc1155}(addr)` and `child.{erc20,...}(addr)`
// for token-specific work, plus `rootChainManager` for raw deposit /
// exit calls.
//
// # Token handle lazy construction
//
// `parent.erc20(addr)` returns a fresh `ERC20` per call; we don't
// cache. The `ContractCaller` inside is cheap to build (no I/O) and
// caching by address would require a `WeakRef`-keyed map plus
// lifetime semantics most consumers don't expect. Repeated calls with
// the same address get equivalent behaviour at zero correctness cost.
//
// # Construction is async
//
// `init` performs one foreground fetch against the address index to
// validate configuration. After that, the {@link AddressFetcher}'s
// stale-while-revalidate cache means subsequent contract calls reuse
// the cached value with no per-call cost; TTL refreshes happen in the
// background.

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

// No `version` field — the legacy `version: 'pos' | 'mintable'` concept is
// gone; mintable variants are addressed via dedicated helpers (e.g.
// `ERC1155.approveAllForMintable`).
//
// No `isParent` field — every public method is unambiguous via the
// `parent.*` / `child.*` namespaces.
//
// No `log: boolean` field — pass a real Logger to enable logging; omit for
// the no-op default.
//
// No `resolution` field — the legacy SDK accepted an UnstoppableDomains
// resolver here. Address-resolution is a consumer concern; the SDK takes raw
// `0x`-addresses.
/**
 * The settings you pass to POSClient.init to create a client.
 *
 * Only `network`, `parent` and `child` are required: which network to use, and
 * a connection to Ethereum and to Polygon. The other fields tune logging,
 * withdrawal-proof building and how the bridge contract addresses are found.
 * @group Client
 */
export interface POSClientConfig {
  /** The network to bridge on: `'mainnet'` (Ethereum and Polygon) or `'amoy'` (Sepolia and the Amoy testnet). */
  network: Network;
  // The SDK never imports viem or ethers itself; the adapter you pass in is
  // the only place the chosen library is loaded.
  /**
   * Your connection to Ethereum (Sepolia on `'amoy'`). Create it with
   * `viemAdapter` from `@polygonlabs/maticjs/viem`, `ethersV6Adapter` from
   * `@polygonlabs/maticjs/ethers-v6` or `ethersV5Adapter` from
   * `@polygonlabs/maticjs/ethers-v5`. It needs a signer for deposits and for
   * completing withdrawals.
   */
  parent: Adapter;
  /**
   * Your connection to Polygon (Amoy on `'amoy'`), created with the same
   * adapter factory as `parent`. It needs a signer for starting withdrawals
   * and for replaying deposits.
   */
  child: Adapter;
  /**
   * A logger for the SDK's debug and warning messages. Any
   * pino-shaped logger works. When omitted, nothing is logged.
   */
  logger?: Logger;
  // Polygon mainnet blocks routinely contain 280+ transactions; firing all
  // of them at once trips RPC rate limits.
  /**
   * The most transaction receipts fetched from Polygon at the same time
   * while building a withdrawal proof. Lower it if your RPC provider rate
   * limits you. Must be a positive integer; defaults to 4.
   */
  proofConcurrency?: number;
  /**
   * Base URL of a proof-generation API. Polygon's is
   * `'https://proof-generator.polygon.technology'`; there is no default, so
   * set it to use one. Needed only for the fast
   * withdrawal methods (`completeWithdrawFast`, or `isFast: true`), which
   * fetch the withdrawal proof from this API and build it locally if the API
   * call fails. When omitted, `completeWithdrawFast` rejects with an
   * `ExitError` and `buildExitPayload` with `isFast: true` with a
   * `ProofBuildError`, each with `ProofApiNotSetError` as its cause, and so do
   * the other fast methods; the methods that are not fast build their proofs
   * locally from RPC.
   */
  proofGenerationApiUrl?: string;
  // Reading the checkpoint at 'latest' can observe an un-finalised header
  // that is reorged out before the exit payload reaches L1.
  /**
   * The Ethereum block that checkpoint reads are made at when checking
   * withdrawals and building proofs. Defaults to `'safe'`. Use `'latest'` for
   * a withdrawal to become exitable sooner at the risk of a proof against a
   * block that is later dropped, or `'finalized'` for the most safety.
   */
  rootChainDefaultBlock?: BlockTag;
  /**
   * The bridge contract addresses to use instead of downloading them. When
   * set, the client never fetches the address index, and you are
   * responsible for keeping the addresses current.
   */
  addresses?: NetworkAddresses;
  /**
   * Chain IDs to use instead of the ones for `network`, for forks and
   * devnets. Every bridge write on `parent` and `child` is checked against
   * these IDs, unless the call sets its own `chainId` in its options, which
   * is then checked instead: when the wallet (viem) or signer (ethers) that signs reports
   * any other chain, the write rejects, before signing, with its operation
   * error, whose cause is `UnsupportedNetworkError`. The chain of an RPC
   * that only reads (viem's `public`, or an ethers `provider` the signer is
   * not connected to) is not checked. The IDs that writes are checked
   * against are never read from the RPC; only the `depositWithGas` and
   * `depositEtherWithGas` methods and their `prepare...` forms ask the
   * Ethereum RPC for its chain id, to refuse any chain but 1. Each must be a
   * positive safe integer.
   */
  chainIds?: { parent: number; child: number };
  /**
   * Base URL the bridge contract address index is downloaded from. Defaults
   * to `https://static.polygon.technology/network`. Set it to use a mirror.
   */
  addressIndexUrl?: string;
  /**
   * How long downloaded addresses are reused before being refreshed, in
   * milliseconds. Defaults to one hour. After that the cached addresses are
   * still used immediately while one refresh runs in the background.
   * Ignored when `addresses` is set.
   */
  addressTTLMs?: number;
  /**
   * Called with the error when a background refresh of the address index
   * fails. The cached addresses keep being used and the error is not
   * thrown to your code. When omitted, the error is logged as a warning
   * through `logger`.
   */
  onAddressRefreshError?: (err: Error) => void;
}

// Constructing a fresh wrapper per call is cheap; the wrapper holds a
// `ContractCaller` pinned to the address you pass in.
/**
 * The type of pos.parent and pos.child, which create token handles for one chain.
 *
 * You never construct one: `POSClient` provides `parent` for Ethereum and
 * `child` for Polygon. Each method returns a new handle for one token
 * contract; creating a handle does no network I/O, so create one wherever you
 * need it.
 * @group Tokens
 * @inline
 * @hidden
 */
export interface TokenHandleFactory {
  /**
   * Creates a handle for an ERC-20 token on this chain.
   *
   * @param addr - The token's contract address on this chain, 0x-prefixed.
   * @returns An `ERC20` handle for balances, approvals, deposits, withdrawals and transfers.
   */
  erc20: (addr: Hex) => ERC20;
  /**
   * Creates a handle for an ERC-721 (NFT) collection on this chain.
   *
   * @param addr - The collection's contract address on this chain, 0x-prefixed.
   * @returns An `ERC721` handle for approvals, deposits, withdrawals and transfers.
   */
  erc721: (addr: Hex) => ERC721;
  /**
   * Creates a handle for an ERC-1155 multi-token contract on this chain.
   *
   * @param addr - The token's contract address on this chain, 0x-prefixed.
   * @returns An `ERC1155` handle for balances, approvals, deposits, withdrawals and transfers.
   */
  erc1155: (addr: Hex) => ERC1155;
}

/**
 * @deprecated Use {@link TokenHandleFactory}.
 * @hidden
 */
export type TokenNamespace = TokenHandleFactory;

// The constructor is private so misuse (skipping the address-index
// validation, forgetting to inject the bridge helpers) cannot happen.
/**
 * The client for the Polygon PoS bridge: deposit tokens from Ethereum to Polygon, withdraw them back, and check on both.
 *
 * Before you create one you need two adapters, one for Ethereum and one for
 * Polygon, made with `viemAdapter`, `ethersV6Adapter` or `ethersV5Adapter` from
 * your own viem or ethers clients. Then call `POSClient.init`; a client cannot
 * be created with `new`. Example, the whole of `examples/client-viem.ts`:
 *
 * {@includeCode ../examples/client-viem.ts}
 *
 * What most readers do next is get a token handle and call it:
 * `pos.parent.erc20(address)` is a token on Ethereum (approve, deposit,
 * complete a withdrawal) and `pos.child.erc20(address)` is the same token on
 * Polygon (start a withdrawal). The client itself deposits ETH and reports the
 * status of deposits and withdrawals.
 * @group Client
 */
export class POSClient {
  /**
   * The bridge's RootChainManager contract on Ethereum, provided by the client.
   *
   * Its methods deposit with data you encode yourself and submit a withdrawal
   * proof (`exit`). Use it when you built a proof yourself with
   * `buildExitPayload`; for ordinary token deposits and withdrawals use the
   * handles from `parent` and `child` instead.
   */
  readonly rootChainManager: RootChainManager;
  /**
   * The bridge's RootChain contract on Ethereum, provided by the client.
   *
   * It reports which Polygon blocks have been checkpointed to Ethereum:
   * `getLastChildBlock()` gives the latest checkpointed Polygon block, and
   * `findRootBlockFromChild(blockNumber)` the checkpoint that contains a
   * Polygon block. Use it when you track checkpoints yourself; the status
   * methods on this client cover the usual withdrawal checks.
   */
  readonly rootChain: RootChain;
  /**
   * Token handles on Ethereum, provided by the client.
   *
   * `pos.parent.erc20(address)` takes the token's address on Ethereum and
   * returns a handle that approves the bridge, deposits to Polygon, reads
   * balances and completes withdrawals. `erc721` and `erc1155` work the same
   * way. A handle is cheap; create one per use.
   *
   * Example, the whole of `examples/token-handles.ts`, with a handle on each chain:
   *
   * {@includeCode ../examples/token-handles.ts}
   *
   */
  readonly parent: TokenHandleFactory;
  /**
   * Token handles on Polygon, provided by the client.
   *
   * `pos.child.erc20(address)` takes the token's address on Polygon and
   * returns a handle that starts a withdrawal to Ethereum, reads balances
   * and transfers. `erc721` and `erc1155` work the same way. A handle is
   * cheap; create one per use.
   *
   * The example under `parent` gets a handle on each chain.
   *
   */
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
   * Returns the proof-generation API URL this client was created with.
   *
   * Use it to check whether the fast withdrawal methods are available before
   * calling them.
   *
   * @returns The `proofGenerationApiUrl` from the config, or `undefined` when none was set and fast withdrawals are unavailable.
   */
  getProofApi(): string | undefined {
    return this.proofGenerationApiUrl;
  }

  // Escape hatch replacing the 0.x `.method(...)` accessor. Reads through the
  // same AddressFetcher the bridge flows use, so the value is served from the
  // stale-while-revalidate cache and reflects index redeployments within the
  // TTL window.
  /**
   * Returns the addresses of the bridge contracts this client uses on the configured network.
   *
   * Use it to call a bridge contract function the SDK does not wrap: pair an
   * address with the matching ABI from `@polygonlabs/maticjs/abi` and your own
   * viem or ethers client. The addresses come from the client's cache, so this
   * usually makes no network request.
   *
   * @returns The contract addresses by contract name; exactly `config.addresses` when you supplied them.
   */
  async getAddresses(): Promise<NetworkAddresses> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getAddresses', mode: 'read' },
      run: () => this.fetcher.get()
    });
  }

  /**
   * Creates a client; this is the only way to get a POSClient.
   *
   * It downloads the bridge contract addresses once (unless you supplied
   * `addresses`), so a wrong network or unreachable address index fails here
   * rather than on your first call. Create one client and reuse it.
   *
   * The example at the top of this page shows a complete call, including the adapters.
   *
   * @param config - The network and your Ethereum and Polygon adapters, plus optional settings.
   * @returns A ready client.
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

  /**
   * Looks up the bridge contract on Ethereum that holds a token's deposits.
   *
   * This contract (the predicate) is the spender that `approve` on a
   * `pos.parent` token handle approves by default. Use this method when you
   * approve or check the allowance yourself. It fails if the token is not
   * registered with the bridge.
   *
   * @param tokenAddress - The token's contract address on Ethereum, 0x-prefixed.
   * @returns The predicate contract's address, 0x-prefixed.
   */
  async getPredicateAddress(tokenAddress: string): Promise<string> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getPredicateAddress', mode: 'read', tokenAddress },
      run: () => this.bridge.getPredicateAddress(tokenAddress)
    });
  }

  /**
   * Reports where a withdrawal stands, from its burn transaction on Polygon.
   *
   * Poll it after starting a withdrawal to know when it can be completed on
   * Ethereum. The token handles' `getWithdrawExitStatus` does the same for
   * their own tokens; use this method for any other burn event.
   *
   * A burn that was mined and reverted burned nothing, and this method does
   * not answer for it: it rejects with a `BridgeStatusError` whose cause is
   * `LogNotFoundInReceiptError`. Look at the transaction's status in a block
   * explorer, and send a new burn only if it reverted.
   *
   * @param burnTxHash - Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param eventSignature - Topic hash of the burn event to look for; use a value from `LogEventSignature`, such as `LogEventSignature.Erc20Transfer`.
   * @returns `{ exited: true }` once the withdrawal is complete; otherwise `{ exited: false, reason }`, where `reason` is `'pending'` (burn not yet in a block), `'not-checkpointed'` (waiting for its checkpoint) or `'not-exited'` (ready to complete).
   */
  async getWithdrawStatus(burnTxHash: string, eventSignature: string): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getWithdrawStatus', mode: 'read', burnTxHash },
      run: () => this.bridge.getWithdrawStatus(burnTxHash, eventSignature)
    });
  }

  /**
   * Reports where one withdrawal stands when a burn transaction emitted several matching events.
   *
   * Use it for a burn of several tokens in one transaction, such as a batch
   * NFT withdrawal; otherwise use `getWithdrawStatus`.
   *
   * @param burnTxHash - Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param eventSignature - Topic hash of the burn event to look for; use a value from `LogEventSignature`.
   * @param index - Zero-based position of the event among the matching events in the transaction.
   * @returns The status of that event's withdrawal, in the same form as `getWithdrawStatus`.
   */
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
   * Reports whether the Polygon block containing a transaction has been checkpointed to Ethereum.
   *
   * A burn can only be withdrawn after its block is checkpointed, and the
   * proof builders reject before then, with `BurnTxNotCheckpointedError` as the
   * cause of their error. Poll this
   * before building a proof for a custom bridge event.
   *
   * It reads only the block the transaction is in: a transaction that was
   * mined and reverted is reported like any other, so `{ checkpointed: true }`
   * does not say that the burn succeeded.
   *
   * @param burnTxHash - Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @returns `{ checkpointed: true }`, or `{ checkpointed: false, reason }` where `reason` is `'pending'` (not yet in a block) or `'not-checkpointed'` (mined and waiting).
   */
  async getCheckpointStatus(burnTxHash: string): Promise<CheckpointStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getCheckpointStatus', mode: 'read', burnTxHash },
      run: () => this.bridge.getCheckpointStatus(burnTxHash)
    });
  }

  /**
   * Builds the withdrawal proof that completes a withdrawal on Ethereum.
   *
   * You submit the result with `pos.rootChainManager.exit(payload)`. The token
   * handles' `completeWithdraw` builds and submits it for you; use this method
   * for a burn event the token handles do not cover. The burn must be
   * checkpointed first (see `getCheckpointStatus`).
   *
   * @param burnTxHash - Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param eventSignature - Topic hash of the burn event to prove; use a value from `LogEventSignature`. The first matching event is used.
   * @param isFast - `true` to fetch the proof from the proof-generation API (requires `proofGenerationApiUrl`), falling back to building it locally if the API call fails. Defaults to `false`.
   * @returns The proof as ABI-encoded 0x-prefixed hex.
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
   * Builds the withdrawal proof for one of several matching events in a burn transaction.
   *
   * Use it when one burn transaction emitted several events of the same
   * kind, such as a batch NFT withdrawal; submit the result with
   * `pos.rootChainManager.exit(payload)`.
   *
   * @param burnTxHash - Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param eventSignature - Topic hash of the burn event to prove; use a value from `LogEventSignature`.
   * @param index - Zero-based position of the event among the matching events in the transaction.
   * @param isFast - `true` to fetch the proof from the proof-generation API (requires `proofGenerationApiUrl`), falling back to building it locally if the API call fails. Defaults to `false`.
   * @returns The proof as ABI-encoded 0x-prefixed hex.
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
   * Builds a withdrawal proof for every matching event in a burn transaction.
   *
   * Use it when one burn transaction withdrew several tokens. Each proof is
   * submitted in its own `pos.rootChainManager.exit(payload)` call.
   *
   * @param burnTxHash - Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param eventSignature - Topic hash of the burn event to prove; use a value from `LogEventSignature`.
   * @param isFast - `true` to fetch the proofs from the proof-generation API (requires `proofGenerationApiUrl`), falling back to building them locally if the API call fails. Defaults to `false`.
   * @returns One proof per matching event, each as ABI-encoded 0x-prefixed hex.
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
   * Reports whether a deposit from Ethereum has arrived on Polygon.
   *
   * Poll it after a deposit. `'pending'` and `'not-synced'` resolve on their
   * own, so keep polling. On `'delivery-failed'` the deposit reached Polygon
   * but its delivery to the token contract failed; call `replayDeposit` (or
   * `prepareReplayDeposit`) with the same hash to retry it.
   *
   * A transaction that made several deposits is reported by its first one.
   *
   * A deposit that was mined and reverted deposited nothing, and this method
   * does not answer for it: it rejects with a `BridgeStatusError` whose cause
   * is `StateSyncedEventNotFoundError`. Look at the transaction's status in a
   * block explorer, and send a new deposit only if it reverted.
   *
   * @param depositTxHash - Hash of the mined deposit transaction on Ethereum, 0x-prefixed: `transactionHash` of the receipt from `deposit(…).confirmed()`.
   * @returns `{ deposited: true }` once delivered; otherwise `{ deposited: false, reason }` where `reason` is `'pending'` (not yet in a block), `'not-synced'` (mined, not yet delivered to Polygon) or `'delivery-failed'`, which also carries `stateId`, `receiver`, `record` and `replayable`.
   */
  async getDepositStatus(depositTxHash: string): Promise<DepositStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getDepositStatus', mode: 'read', transactionHash: depositTxHash },
      run: () => this.bridge.getDepositStatus(depositTxHash)
    });
  }

  // Positional `(depositTxHash, options)` like every public write on this
  // client, although the repo rule prefers a params object for two or more
  // parameters: one public method in a different shape would be the odd one
  // out. The internal helpers take params objects.
  /**
   * Retries a deposit whose delivery on Polygon failed, by sending a replay transaction from your Polygon signer.
   *
   * Call it after `getDepositStatus` answered `{ deposited: false, reason:
   * 'delivery-failed', replayable: true }`, with the same hash. The client
   * reads the deposit again and refuses, sending nothing, with a
   * `DepositError` whose cause is `DepositNotReplayableError` (the status it
   * read is on that cause's `info.status`) for any other status. The replay goes to Polygon's
   * `StateReceiver`, which forwards all of this transaction's gas to the
   * receiving contract, so the gas limit that failed the original delivery
   * does not apply.
   *
   * The receiving contract can still reject the replay: without
   * `options.gasLimit` that surfaces as your web3 library's gas estimation
   * error before anything is sent; with it, the transaction is sent and
   * reverts. Anyone may replay a failed deposit; if another replay succeeds
   * first, yours reverts and `getDepositStatus` then reads
   * `{ deposited: true }`. Use `prepareReplayDeposit` to send it from a Safe,
   * a bundler or a batch.
   *
   * Example, the whole of `examples/deposit-replay.ts`.
   * Run it again only when the transaction it sent is mined: a run that starts
   * while that transaction is pending can send a second one. Before it sends
   * the replay, the example reads the account's transaction count on Polygon
   * and sends nothing while the node reports a pending transaction there, which
   * stops a second send only when that node knows the pending transaction. If
   * the pending transaction is never mined, replace it with a transaction of
   * the same nonce and a higher fee, or cancel it the same way, from the wallet
   * that holds the key, and run again when that one is mined. Once the status
   * reads the deposit as delivered, `replayDeposit` refuses with a
   * `DepositError` whose cause is `DepositNotReplayableError`, and sends
   * nothing. While the status still lags
   * behind a replay that is mined, a second replay fails at the SDK's gas
   * estimate when the contract refuses it: nothing is sent, and the error is
   * your library's own, not an SDK error: with viem a
   * `ContractFunctionExecutionError` whose chain holds an
   * `EstimateGasExecutionError`.
   *
   * {@includeCode ../examples/deposit-replay.ts}
   *
   * @param depositTxHash - Hash of the mined deposit transaction on Ethereum, 0x-prefixed: `transactionHash` of the receipt from `deposit(…).confirmed()`.
   * @param options - Transaction overrides for the replay on Polygon (`TxOptions`: sender, gas limit, fees, nonce).
   * @returns The replay transaction on Polygon; await `confirmed()` for its receipt.
   */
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
   * Builds the replay transaction for a failed deposit without sending it.
   *
   * Call it under the same conditions as `replayDeposit`; it refuses with the
   * same `DepositError` caused by `DepositNotReplayableError`. It reads the chain to build the
   * calldata (the deposit's receipt on Ethereum and the failed record on
   * Polygon) but estimates no gas and checks no chain ID. Send the result to
   * Polygon with your own wallet.
   *
   * @param depositTxHash - Hash of the mined deposit transaction on Ethereum, 0x-prefixed: `transactionHash` of the receipt from `deposit(…).confirmed()`.
   * @param options - Transaction overrides (`TxOptions`); only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction to send on Polygon.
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
   * Builds the Merkle proof that a Polygon block is part of a checkpoint.
   *
   * Use it when you build withdrawal proofs yourself for events the token
   * handles and `buildExitPayload` do not cover.
   *
   * @param blockNumber - The Polygon block number to prove, as a `number`: for a burn, `blockNumber` of the receipt from `startWithdraw(…).confirmed()`, converted with `Number()` because the receipt holds it as a `bigint`.
   * @param range - The first (`start`) and last (`end`) Polygon block numbers of the checkpoint that contains the block. `pos.rootChain.findRootBlockFromChild(blockNumber)` returns that checkpoint's id; read its `start` and `end` from the RootChain contract's `headerBlocks(id)` with your own web3 library, as the SDK has no method that returns them, and convert them with `Number()` when your library gives them as `bigint`.
   * @returns The proof as 0x-prefixed hex.
   */
  async getBlockProof(blockNumber: number, range: { start: number; end: number }): Promise<string> {
    return withOperation({
      error: ProofBuildError,
      info: { operation: 'getBlockProof', mode: 'read' },
      run: () => this.bridge.getBlockProof(blockNumber, range)
    });
  }

  // Hoisted to the top-level client because ETH has no token contract, so
  // this doesn't fit naturally on `parent.erc20(...)`.
  /**
   * Deposits ETH from Ethereum to an address on Polygon.
   *
   * ETH has no token contract on Ethereum, so it is deposited here rather
   * than through a token handle. The ETH is sent from your Ethereum signer
   * with the transaction; no approval is needed.
   *
   * @param amount - Amount of ETH to deposit, in wei.
   * @param userAddress - The address on Polygon that receives the ETH, 0x-prefixed.
   * @param options - Transaction overrides (`TxOptions`: sender, gas limit, fees, nonce); `value` is always set to `amount`.
   * @returns The deposit transaction on Ethereum; await `confirmed()` for its receipt.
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

  /**
   * Builds the ETH deposit transaction without sending it.
   *
   * Use it to send the deposit from your own wallet, such as a Safe.
   *
   * @param amount - Amount of ETH to deposit, in wei.
   * @param userAddress - The address on Polygon that receives the ETH, 0x-prefixed.
   * @param options - Transaction overrides (`TxOptions`); none is used: `value` is always set to `amount`, and the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction to send on Ethereum, with `value` equal to `amount`.
   */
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
   * Deposits ETH to Polygon and swaps some extra ETH in the same transaction, on Ethereum mainnet only.
   *
   * The transaction goes through the bridge's GasSwapper contract and sends
   * `amount + swapEthAmount` wei. On any other chain it
   * rejects with a `DepositError` whose cause is `OnlyAllowedOnMainnetError`,
   * and if no GasSwapper is configured with a `DepositError` whose cause is
   * `ContractNotAvailableOnNetworkError`.
   *
   * @param amount - Amount of ETH to deposit, in wei.
   * @param userAddress - The address on Polygon that receives the deposit, 0x-prefixed.
   * @param swapEthAmount - Extra ETH to swap, in wei.
   * @param swapCallData - The swap's calldata, 0x-prefixed, typically from an off-chain swap quoter.
   * @param options - Transaction overrides (`TxOptions`); `value` is always set to `amount + swapEthAmount`.
   * @returns The transaction on Ethereum; await `confirmed()` for its receipt.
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

  /**
   * Builds the ETH deposit-and-swap transaction without sending it, on Ethereum mainnet only.
   *
   * It fails under the same conditions as `depositEtherWithGas`.
   *
   * @param amount - Amount of ETH to deposit, in wei.
   * @param userAddress - The address on Polygon that receives the deposit, 0x-prefixed.
   * @param swapEthAmount - Extra ETH to swap, in wei.
   * @param swapCallData - The swap's calldata, 0x-prefixed, typically from an off-chain swap quoter.
   * @param options - Transaction overrides (`TxOptions`); none is used: `value` is always set to `amount + swapEthAmount`, and the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction to send on Ethereum, with `value` equal to `amount + swapEthAmount`.
   */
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
