/**
 * `PlasmaClient`: entry point for the Polygon Plasma bridge, served from
 * `@polygonlabs/maticjs/plasma`.
 *
 * Plasma is the bridge's older ERC-20 exit path. A withdrawal is a burn on
 * the child chain, a confirm on the parent chain once the burn is
 * checkpointed (which queues the exit), and a `processExits` call once the
 * exit's waiting period has ended. The client wires the two adapters, the
 * address index and the exit-proof builder together, and hands out token
 * handles that run that flow.
 *
 * It is a separate entry from the PoS bridge so that PoS consumers carry no
 * Plasma ABI, and Plasma consumers carry none of the PoS bridge's ABIs except
 * `RootChain`, which checkpoint reads need.
 */
import type { Adapter, BlockTag, Hex, PreparedTx } from '../adapter.js';
import type { Abi } from '../internal/abi-types.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { Logger } from '../logger.js';
import type { Network } from '../networks.js';
import type { PlasmaAddresses, PlasmaAddressKey } from './addresses.js';
import type {
  PlasmaBridgeServices,
  PlasmaChildERC20,
  PlasmaParentERC20,
  PlasmaWithdrawStatusParams
} from './erc20.js';
import type { ProcessExitsTxResult } from './process-exits-outcome.js';
import type { PlasmaBurnReader, PlasmaWithdrawStatus } from './withdraw-status.js';

import { PlasmaDepositManagerABI } from '../abi/plasma/DepositManager.js';
import { PlasmaERC20PredicateABI } from '../abi/plasma/ERC20Predicate.js';
import { RootChainABI } from '../abi/RootChain.js';
import {
  AddressLookupError,
  BridgeStatusError,
  ExitError,
  InitError,
  InvalidNumericValueError,
  LogNotFoundInReceiptError,
  TransactionNotFoundError,
  withOperation
} from '../errors.js';
import { createBridgeChildClient } from '../internal/bridge-child-client.js';
import { ContractCaller } from '../internal/contract-caller.js';
import { ExitProofBuilder, getLogIndex } from '../internal/exit-proof.js';
import { ProofApiClient } from '../internal/proof-api-client.js';
import { noopLogger } from '../logger.js';
import { L1_CHAIN_ID, L2_CHAIN_ID } from '../networks.js';
import { createPlasmaAddressSource } from './addresses.js';
import { PlasmaERC20 } from './erc20.js';
import { PlasmaEventSignature } from './events.js';
import { addressOfTopic } from './exit-id.js';
import { PlasmaWithdrawManager } from './withdraw-manager.js';
import { readPlasmaWithdrawStatus } from './withdraw-status.js';

const DEFAULT_PROOF_CONCURRENCY = 4;

interface PlasmaClientBaseConfig {
  /** The Polygon network to use: `'mainnet'` (Ethereum and Polygon PoS) or `'amoy'` (Sepolia and the Amoy testnet). */
  network: Network;
  // The SDK never imports viem or ethers itself; the adapter is the only bridge to them.
  /**
   * The adapter for Ethereum (Sepolia on `'amoy'`), built with the factory for
   * the library you use (`viemAdapter`, `ethersV5Adapter` or `ethersV6Adapter`).
   * Deposits, confirms, exit processing and status reads go through it.
   */
  parent: Adapter;
  /** The adapter for Polygon, built the same way as `parent`. Burns and Polygon balance reads go through it. */
  child: Adapter;
  /** An optional logger for the client's diagnostic output; when omitted nothing is logged. */
  logger?: Logger;
  // Polygon mainnet blocks routinely hold 280+ transactions; fetching all their
  // receipts at once trips RPC rate limits, hence the small default.
  /**
   * The most receipt requests sent at once while an exit proof is built
   * locally. Must be a positive integer; default 4. Lower it if your RPC
   * provider rate-limits you during a confirm.
   */
  proofConcurrency?: number;
  /**
   * Base URL of a proof-generation API, used by `confirmWithdrawFast`.
   * Polygon's is `'https://proof-generator.polygon.technology'`; there is no
   * default. When omitted, `confirmWithdrawFast` rejects with an `ExitError`
   * whose cause is `ProofApiNotSetError`, and you use `confirmWithdraw`, which
   * builds the proof from RPC.
   */
  proofGenerationApiUrl?: string;
  // Reading at 'latest' can observe a checkpoint that is reorged out before the
  // exit payload reaches the parent chain.
  /**
   * The Ethereum block tag that checkpoint reads use. Default `'safe'`, so an
   * exit is not built on a checkpoint that a reorganisation could remove.
   */
  rootChainDefaultBlock?: BlockTag;
  // Declared by the consumer's own code, never read from the RPC.
  /**
   * Chain ids to use instead of the `network` defaults, for a fork or devnet.
   * Every write through `parent` must be on `chainIds.parent` and every write
   * through `child` on `chainIds.child`, unless the call sets its own
   * `chainId` in its options, which is then checked instead: when the wallet (viem) or signer
   * (ethers) that signs reports any other chain, the write rejects, before
   * anything is signed, with its operation error, whose cause is
   * `UnsupportedNetworkError`. The chain of an RPC that only reads (viem's
   * `public`, or an ethers `provider` the signer is not connected to) is not
   * checked. Each must be a positive safe integer.
   */
  chainIds?: { parent: number; child: number };
}

/**
 * The options for PlasmaClient.init when you supply the contract addresses yourself.
 *
 * One of the two forms of the `PlasmaClient.init` options. You build this object
 * and pass it to `PlasmaClient.init` when the client must not download the
 * addresses, for example on a private network or behind a firewall. The
 * address index options are not accepted in this form.
 */
interface PlasmaClientFixedAddressesConfig extends PlasmaClientBaseConfig {
  // Keys outside the seven are ignored, so a PoS bridge index passed here fails
  // naming the Plasma keys it lacks.
  /**
   * The seven Plasma contract addresses to use for the client's whole life
   * ({@link PlasmaAddresses}). An absent or malformed one rejects `init` with
   * an `InitError` whose `cause` is a `ContractNotAvailableOnNetworkError`.
   * Other keys are ignored.
   */
  addresses: PlasmaAddresses;
  addressIndexUrl?: never;
  addressTTLMs?: never;
  onAddressRefreshError?: never;
}

/**
 * The options for PlasmaClient.init when the client downloads the contract addresses.
 *
 * One of the two forms of the `PlasmaClient.init` options, and the usual one. You
 * build this object and pass it to `PlasmaClient.init`; only `network`,
 * `parent` and `child` are required. The client fetches the addresses from
 * the address index for the network and keeps them fresh.
 */
interface PlasmaClientIndexedAddressesConfig extends PlasmaClientBaseConfig {
  addresses?: undefined;
  /** Base URL of the address index to fetch from, for a mirror or a private copy. */
  addressIndexUrl?: string;
  /** How long fetched addresses are cached before a background refresh, in milliseconds. Default 1 hour. */
  addressTTLMs?: number;
  /** Called when a background address refresh fails, while the last good addresses keep being used; default logs a warning. */
  onAddressRefreshError?: (err: Error) => void;
}

/**
 * The options you pass to PlasmaClient.init to create a Plasma bridge client.
 *
 * Always required: `network` (`'mainnet'` or `'amoy'`), `parent` (an adapter
 * for Ethereum, or Sepolia on `'amoy'`) and `child` (an adapter for Polygon).
 * Optional: `logger`, `proofConcurrency` (most receipt requests at once while
 * building an exit proof, default 4), `proofGenerationApiUrl` (needed only for
 * `confirmWithdrawFast` and `prepareConfirmWithdrawFast`), `rootChainDefaultBlock` (block tag for checkpoint
 * reads, default `'safe'`) and `chainIds` (`{ parent, child }` for a fork or
 * devnet).
 *
 * Contract addresses come one of two ways. Leave `addresses` out and the
 * client fetches them from the address index, tuned by `addressIndexUrl`,
 * `addressTTLMs` and `onAddressRefreshError`. Or pass `addresses`
 * ({@link PlasmaAddresses}) to fix them yourself; then the three index
 * options must be left out, and TypeScript rejects an object that has both.
 * @interface
 * @group Client
 */
export type PlasmaClientConfig =
  | PlasmaClientFixedAddressesConfig
  | PlasmaClientIndexedAddressesConfig;

/**
 * The argument to PlasmaClient.processExits: which tokens' exit queues to process.
 *
 * You build it yourself. Use it when you pay out queued exits for one or more
 * tokens at once; for a single token, `completeWithdraw` on its Ethereum
 * handle does the same job.
 *
 * Example, the whole of `examples/plasma-process-exits.ts`:
 *
 * {@includeCode ../../examples/plasma-process-exits.ts}
 * @group Advanced
 */
export interface ProcessExitsParams {
  /**
   * 0x-prefixed Ethereum token addresses whose exit queues to process. A
   * Polygon native-token burn is queued under the MATIC token, so name the
   * MATIC token for it.
   */
  tokens: readonly Hex[];
}

/**
 * The factory for token handles on one chain of the Plasma bridge.
 *
 * You never create one yourself: it is client.parent (Ethereum) or
 * client.child (Polygon) on a {@link PlasmaClient}. Call its `erc20` method to
 * get a handle for the token you want to deposit, burn or exit.
 * @group Tokens
 * @inline
 * @hidden
 */
export interface PlasmaTokenHandleFactory<Token> {
  /**
   * Returns a handle for one ERC-20 token on this chain. Each call makes a new
   * handle; making one sends no request.
   * @param addr - 0x-prefixed address of the token contract on this chain.
   * @returns The token handle whose methods run the deposit and withdrawal steps for that token.
   */
  erc20(addr: Hex): Token;
}

/**
 * The burn's checkpoint answer and position, read through the exit-proof
 * builder the exit payloads are built with, so the status and the confirm see
 * the burn the same way.
 */
function burnReaderOver(exitProof: ExitProofBuilder): PlasmaBurnReader {
  return {
    getCheckpointStatus: (burnTxHash) => exitProof.getCheckpointStatus(burnTxHash),
    getBurn: async (burnTxHash) => {
      const { receipt } = await exitProof.readBurn(burnTxHash);
      // The status read asks only for a burn already reported checkpointed,
      // which has a receipt; a node that now has none is a missing dependency.
      if (receipt === undefined) {
        throw new TransactionNotFoundError(`Transaction ${burnTxHash} is not yet mined`, {
          info: { transactionHash: burnTxHash }
        });
      }
      // The exit payload points at the first Withdraw log, and the predicate
      // starts the exit only for the account that log names as `from`, so
      // that account, not the transaction's sender, is who the exit is for.
      const withdraw = (receipt.logs ?? [])[
        getLogIndex(PlasmaEventSignature.Erc20Withdraw, receipt)
      ];
      const from = withdraw?.topics[2];
      if (from === undefined) {
        throw new LogNotFoundInReceiptError('Log not found in receipt', {
          info: {
            eventSignature: PlasmaEventSignature.Erc20Withdraw,
            transactionHash: burnTxHash
          }
        });
      }
      return {
        blockNumber: BigInt(receipt.blockNumber),
        transactionIndex: receipt.transactionIndex,
        exitor: addressOfTopic(from)
      };
    }
  };
}

/**
 * The client for the Plasma bridge: move ERC-20 tokens between Ethereum and Polygon, and follow a withdrawal to its payout.
 *
 * Before you create one you need two adapters, one for Ethereum and one for
 * Polygon, made with `viemAdapter`, `ethersV6Adapter` or `ethersV5Adapter`.
 * Example, the whole of `examples/plasma-client.ts`:
 *
 * {@includeCode ../../examples/plasma-client.ts}
 *
 * Token operations are on handles you get from the client:
 * `plasma.parent.erc20(address)` is a token on Ethereum and
 * `plasma.child.erc20(address)` is the same token on Polygon. A withdrawal has
 * three steps: a burn on Polygon, a confirm on Ethereum once the burn is
 * checkpointed, and a payout on Ethereum once the exit's waiting period has
 * ended. `getWithdrawStatus` says which step is next.
 * @group Client
 */
export class PlasmaClient {
  /**
   * Token handles on Ethereum, provided by the client: call `plasma.parent.erc20(address)` with the token's address on Ethereum.
   * Use an Ethereum handle to approve and deposit, and to confirm, complete
   * and check a withdrawal.
   */
  readonly parent: PlasmaTokenHandleFactory<PlasmaParentERC20>;
  /**
   * Token handles on Polygon, provided by the client: call `plasma.child.erc20(address)` with the token's address on Polygon.
   * Use a Polygon handle to read a balance and to burn tokens, which starts a
   * withdrawal.
   */
  readonly child: PlasmaTokenHandleFactory<PlasmaChildERC20>;

  private readonly resolveAddresses: () => Promise<PlasmaAddresses>;
  private readonly withdrawManager: PlasmaWithdrawManager;
  private readonly readStatus: (
    params: PlasmaWithdrawStatusParams
  ) => Promise<PlasmaWithdrawStatus>;

  private constructor(args: {
    parent: PlasmaTokenHandleFactory<PlasmaParentERC20>;
    child: PlasmaTokenHandleFactory<PlasmaChildERC20>;
    resolveAddresses: () => Promise<PlasmaAddresses>;
    withdrawManager: PlasmaWithdrawManager;
    readStatus: (params: PlasmaWithdrawStatusParams) => Promise<PlasmaWithdrawStatus>;
  }) {
    this.parent = args.parent;
    this.child = args.child;
    this.resolveAddresses = args.resolveAddresses;
    this.withdrawManager = args.withdrawManager;
    this.readStatus = args.readStatus;
  }

  /**
   * Creates a Plasma bridge client; this is the only way to get one.
   *
   * It fetches (or validates) the contract addresses once before returning, so
   * a wrong network, index URL or address override fails here rather than on
   * your first transaction. When the SDK detects a problem it rejects with an `InitError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   *
   * The example at the top of this page shows a complete call, including the adapters.
   *
   * @param config - The network, an adapter for each chain, and optional settings. See {@link PlasmaClientConfig} for every field.
   * @returns A ready client whose parent and child properties give token handles.
   */
  static async init(config: PlasmaClientConfig): Promise<PlasmaClient> {
    return withOperation({
      error: InitError,
      info: { operation: 'init', mode: 'init' },
      run: () => PlasmaClient.build(config)
    });
  }

  private static async build(config: PlasmaClientConfig): Promise<PlasmaClient> {
    const { network, parent: parentAdapter, child: childAdapter } = config;
    const logger = config.logger ?? noopLogger;
    const proofConcurrency = config.proofConcurrency ?? DEFAULT_PROOF_CONCURRENCY;
    if (!Number.isInteger(proofConcurrency) || proofConcurrency < 1) {
      // Rejected here, typed, rather than as a bare TypeError from the
      // concurrency limiter inside the first proof build.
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

    const source = createPlasmaAddressSource({
      network,
      addresses: config.addresses,
      baseUrl: config.addressIndexUrl,
      ttlMs: config.addressTTLMs,
      // The same default as the other clients: a silently failing refresh
      // loop looks exactly like a healthy one.
      onRefreshError:
        config.onAddressRefreshError ??
        ((err): void => {
          logger.warn({ err }, 'background address-index refresh failed; serving cached addresses');
        })
    });

    // One foreground read so a misconfigured network, URL or override fails
    // here rather than on the first transaction. The source validates every
    // Plasma key before it caches or returns anything, so `resolve` needs no
    // re-check: a refresh that would drop a key is rejected inside the source
    // and the last good addresses keep being served.
    await source.get();
    const resolve = (): Promise<PlasmaAddresses> => source.get();
    const addressOf = (key: PlasmaAddressKey) => async (): Promise<Hex> => (await resolve())[key];

    // Pinned from the network or declared in `chainIds`, never read back from
    // an RPC: every write is checked against these before it is signed.
    const l1ChainId = declared?.parent ?? L1_CHAIN_ID[network];
    const l2ChainId = declared?.child ?? L2_CHAIN_ID[network];

    const rootChainCaller = new ContractCaller({
      adapter: parentAdapter,
      getAddress: addressOf('RootChain'),
      abi: RootChainABI,
      isParent: true,
      logger,
      chainId: l1ChainId
    });
    const proofApiClient =
      config.proofGenerationApiUrl !== undefined
        ? new ProofApiClient({ baseUrl: config.proofGenerationApiUrl, network })
        : undefined;
    const exitProof = new ExitProofBuilder({
      rootChainCaller,
      childClient: createBridgeChildClient(childAdapter),
      ...(proofApiClient !== undefined ? { proofApiClient } : {}),
      ...(config.rootChainDefaultBlock !== undefined
        ? { rootChainDefaultBlock: config.rootChainDefaultBlock }
        : {}),
      logger,
      proofConcurrency
    });
    const burnReader = burnReaderOver(exitProof);

    const parentCaller = <TAbi extends Abi>({
      getAddress,
      abi
    }: {
      getAddress: () => Promise<Hex>;
      abi: TAbi;
    }): ContractCaller<TAbi> =>
      new ContractCaller({
        adapter: parentAdapter,
        getAddress,
        abi,
        isParent: true,
        logger,
        chainId: l1ChainId
      });
    const withdrawManager = new PlasmaWithdrawManager({
      adapter: parentAdapter,
      getWithdrawManagerAddress: addressOf('WithdrawManager'),
      logger,
      chainId: l1ChainId
    });

    const readStatus = async ({
      burnTxHash,
      confirmTxHash
    }: PlasmaWithdrawStatusParams): Promise<PlasmaWithdrawStatus> =>
      readPlasmaWithdrawStatus({
        burnTxHash,
        ...(confirmTxHash !== undefined ? { confirmTxHash } : {}),
        proof: burnReader,
        parentAdapter,
        addresses: await resolve(),
        logger
      });

    const bridge: PlasmaBridgeServices = {
      depositManager: parentCaller({
        getAddress: addressOf('DepositManager'),
        abi: PlasmaDepositManagerABI
      }),
      predicate: parentCaller({
        getAddress: addressOf('PlasmaERC20Predicate'),
        abi: PlasmaERC20PredicateABI
      }),
      withdrawManager,
      exitProof,
      getAddresses: resolve,
      readStatus
    };

    const handle = ({ addr, isParent }: { addr: Hex; isParent: boolean }): PlasmaERC20 =>
      new PlasmaERC20({
        tokenAddress: addr,
        isParent,
        adapter: isParent ? parentAdapter : childAdapter,
        chainId: isParent ? l1ChainId : l2ChainId,
        logger,
        bridge
      });

    return new PlasmaClient({
      parent: { erc20: (addr) => handle({ addr, isParent: true }) },
      child: { erc20: (addr) => handle({ addr, isParent: false }) },
      resolveAddresses: resolve,
      withdrawManager,
      readStatus
    });
  }

  /**
   * Returns the seven Ethereum contract addresses this client uses.
   *
   * Use them with the ABIs at `@polygonlabs/maticjs/plasma/abi` (and
   * `RootChainABI` from `@polygonlabs/maticjs/abi`) and your own library to
   * call a contract method the client does not wrap. All seven are always
   * present: if a background refresh of the address index lacks one, the
   * refresh is rejected, the last good addresses keep being returned and
   * `onAddressRefreshError` is called. When the SDK detects a problem it rejects with an `AddressLookupError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   * @returns The current {@link PlasmaAddresses}.
   */
  async getAddresses(): Promise<PlasmaAddresses> {
    return withOperation({
      error: AddressLookupError,
      info: { operation: 'getAddresses', mode: 'read' },
      run: () => this.resolveAddresses()
    });
  }

  /**
   * Sends one Ethereum transaction that processes the exit queues of several tokens.
   *
   * Every exit in those queues whose waiting period has ended is processed,
   * yours and other people's. This is the last step of a withdrawal; for one
   * token, `completeWithdraw` on its Ethereum handle does the same. Name the
   * token each exit was queued under: for a Polygon native-token burn that is
   * the MATIC token, even though it pays out POL.
   *
   * When no token has a queued exit it rejects with an `ExitError` whose cause
   * is `ExitQueueEmptyError`, and sends nothing; someone else may already have processed yours, so read
   * `getWithdrawStatus` before retrying. Without `options.gasLimit` the gas
   * limit follows the gas gate the deployed contract declares. With
   * `PROCESS_EXIT_GAS_LIMIT` it is the larger of that value plus 300,000 (plus
   * 350,000 gas for each queued exit after the first) and the node's estimate
   * plus 350,000 gas per queued exit; without it, the node's estimate plus
   * 350,000 gas per queued exit. Either way never more than 16,000,000. A
   * `gasLimit` below the least the SDK accepts, which may not get the contract's exit loop started, is refused with an
   * `ExitError` whose cause is `ExitGasLimitTooLowError`; a higher one is
   * used exactly as given and can still process nothing if it is too small.
   * Every problem the SDK detects arrives this way, as an `ExitError` whose
   * cause names the condition; an error from the wallet, the node or your web3
   * library is rethrown unchanged.
   *
   * A mined `processExits` that succeeds can still have left due exits in the
   * queue: the contract's loop stops when too little gas is left. `confirmed()`
   * resolves with the receipt and `exits`, which lists what the withdraw
   * manager logged: the exits it processed (`exits.processed`) and the gas stops
   * it reported (`exits.stops`). An empty `exits.stops` means no stop was read
   * from the logs (a withdraw manager log that cannot be read empties both lists),
   * and the Ethereum mainnet contract logs none until it is upgraded; read
   * `getWithdrawStatus`. Processed is not paid: the contract records an exit as
   * processed even when its payout failed. For a receipt you did not send, use
   * {@link readProcessExitsOutcome}.
   *
   * Example, the whole of `examples/plasma-process-exits.ts`:
   *
   * {@includeCode ../../examples/plasma-process-exits.ts}
   * @param params - The tokens whose exit queues to process; see {@link ProcessExitsParams}.
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt and resolves with it and `exits`.
   */
  async processExits(
    params: ProcessExitsParams,
    options: ContractCallerOptions = {}
  ): Promise<ProcessExitsTxResult> {
    return withOperation({
      error: ExitError,
      info: { operation: 'processExits', mode: 'write' },
      run: () => this.withdrawManager.processExits(params, options)
    });
  }

  /**
   * Builds the processExits transaction without sending it, for a smart wallet, batcher or your own signer.
   *
   * **The sender MUST set the transaction's gas limit to at least
   * {@link getProcessExitsGasLimit}.** The result carries no gas, and a smart
   * wallet, batcher or bundler that sizes the transaction itself uses the
   * node's estimate, which is the gas the run used. The contract's exit loop
   * needs more than that at its start and stops silently, without reverting,
   * when it has less, so a transaction sized by the estimate alone succeeds
   * and processes nothing. Rejects with an `ExitError` whose cause is
   * `ExitQueueEmptyError` when no token has a queued exit.
   * @param params - The tokens whose exit queues to process; see {@link ProcessExitsParams}.
   * @param options - Optional overrides; only `value` and `gasLimit` are used. A `gasLimit` below the least limit the SDK accepts is refused, and it is not part of the transaction returned; `from` and the other fields are ignored.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareProcessExits(
    params: ProcessExitsParams,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: { operation: 'prepareProcessExits', mode: 'prepare' },
      run: () => this.withdrawManager.prepareProcessExits(params, options)
    });
  }

  // The value is computed by the same code the write runs, so the two agree.
  /**
   * Returns the gas limit to set on a processExits transaction that you send yourself.
   *
   * It is the limit {@link processExits} uses when you pass no `gasLimit`.
   * When the contract declares `PROCESS_EXIT_GAS_LIMIT` it is the larger of
   * that value plus 300,000 (plus 350,000 gas for each queued exit of the
   * tokens after the first) and the node's estimate plus 350,000 gas for every
   * queued exit of the tokens (1,100,000 for one exit at an 800,000 gate); when
   * it does not, the node's estimate plus 350,000 gas for every queued exit of
   * the tokens. It
   * is never more than 16,000,000. Use it with {@link prepareProcessExits}.
   *
   * **The sender MUST set at least this value.** The contract pays out exits
   * one after another and stops, without reverting, once the gas left falls
   * to a threshold the contract sets (`PROCESS_EXIT_GAS_LIMIT`, or
   * `ON_FINALIZE_GAS_LIMIT`, 300,000 gas, on a contract without it). A wallet's own estimate is the gas the run used,
   * not the gas left the loop needs when it starts, so a transaction sized by
   * that estimate alone succeeds and processes nothing.
   *
   * Rejects with an `ExitError` whose cause is `ExitQueueEmptyError`, as
   * `processExits` does, when no token has a queued exit. A failure from your
   * library, wallet or RPC reaches you unchanged.
   * @param params - The tokens whose exit queues to process; see {@link ProcessExitsParams}.
   * @param options - Optional overrides; only `from` and `value` are used, for the gas estimate. `from` is the 0x-prefixed sender to estimate as; the viem adapter needs it when it has no account.
   * @returns The gas limit, in gas units.
   */
  async getProcessExitsGasLimit(
    params: ProcessExitsParams,
    options: ContractCallerOptions = {}
  ): Promise<bigint> {
    return withOperation({
      error: ExitError,
      info: { operation: 'getProcessExitsGasLimit', mode: 'read' },
      run: () => this.withdrawManager.getProcessExitsGasLimit(params, options)
    });
  }

  /**
   * Reads how far a Plasma withdrawal has got, from its Polygon burn to the final payout on Ethereum.
   *
   * The answer is `{ exited: true }`, or `{ exited: false, reason }`, with the
   * reason naming what the withdrawal is waiting for (`'pending'`,
   * `'not-checkpointed'`, `'not-confirmed'`, `'in-exit-window'`,
   * `'ready-to-process'`). Poll it to know when to confirm and when to
   * complete. It gives the same answer as `getWithdrawStatus` on an Ethereum
   * token handle.
   *
   * Pass the mined confirm transaction's hash (`transactionHash` of the receipt
   * from `confirmWithdraw(…).confirmed()`) as `confirmTxHash`. An exit
   * can only be found from its confirm transaction, so without it a
   * checkpointed burn reads `'not-confirmed'`, even when the exit was already
   * processed; that answer cannot tell 'never confirmed' from 'confirmed, hash
   * not supplied'. If you lost the hash, do not call `confirmWithdraw` again
   * (a new confirm for an exit that already exists is refused by the contract): find the confirm
   * transaction and pass its hash. `{ exited: true }` means the exit was
   * processed (its exit token is gone), not that the payout succeeded in full.
   *
   * Known limit: a chain reorganisation on Ethereum in the short
   * window between the exit's processing and this read can make the answer
   * briefly stale.
   * A node that is behind the block of the confirm transaction answers
   * `'in-exit-window'` from its own view, even when the exit is already
   * processed or its waiting period has ended; a later read from a node that
   * has caught up answers correctly.
   *
   * A `confirmTxHash` that did not start an exit for this burn makes this
   * method reject with a `BridgeStatusError` whose cause is
   * `ExitNotStartedError`. A burn whose receipt has no Plasma `Withdraw` log
   * (a burn that was mined and reverted, or a PoS burn passed by mistake)
   * makes it reject with a `BridgeStatusError` whose cause is
   * `LogNotFoundInReceiptError`. Find them with
   * `ExitNotStartedError.find(err)` and `LogNotFoundInReceiptError.find(err)`.
   * Without `confirmTxHash` the burn's log is never read.
   * @param params - The burn's transaction hash, and the confirm's transaction hash when you have it; see {@link PlasmaWithdrawStatusParams}.
   * @returns Where the withdrawal stands; see {@link PlasmaWithdrawStatus}.
   */
  async getWithdrawStatus(params: PlasmaWithdrawStatusParams): Promise<PlasmaWithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'getWithdrawStatus', mode: 'read', burnTxHash: params.burnTxHash },
      run: () => this.readStatus(params)
    });
  }
}
