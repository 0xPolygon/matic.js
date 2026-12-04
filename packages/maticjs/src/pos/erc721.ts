/**
 * `ERC721` — typed wrapper around the bridge's child-chain ERC-721
 * surface plus the deposit / withdraw flows.
 *
 * Composes a `ContractCaller` plus the `POSBridgeHelpers` /
 * `RootChainManager` services. The legacy inheritance chain is gone.
 *
 * The commented-out batch-exit block from the legacy class
 * (years-stale half-implementation) is dropped here.
 */

import type { Adapter, Hex, PreparedTx, TxResult } from '../adapter.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { POSBridgeHelpers } from '../internal/pos-bridge-helpers.js';
import type { Logger } from '../logger.js';
import type { RootChainManager } from './root_chain_manager.js';
import type { WithdrawStatus } from './withdraw-status.js';

import { ChildERC721ABI } from '../abi/ChildERC721.js';
import { LogEventSignature } from '../constant.js';
import {
  AllowedOnChildError,
  AllowedOnRootError,
  ApproveError,
  BatchSizeLimitExceededError,
  DepositError,
  ExitError,
  BridgeStatusError,
  InvalidNumericValueError,
  TokenReadError,
  TransferError,
  WithdrawStartError,
  withOperation
} from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';
import { decodeIntegerArgument } from '../internal/decode.js';

export interface ERC721Config {
  tokenAddress: Hex;
  isParent: boolean;
  adapter: Adapter;
  bridge: POSBridgeHelpers;
  rootChainManager: RootChainManager;
  parentAdapter: Adapter;
  encodeParameters: (params: readonly unknown[], types: readonly string[]) => string;
  logger: Logger;
  defaultFrom?: Hex;
  /** Pinned id of the chain this contract is on; see `ContractCallerConfig.chainId`. */
  chainId?: number;
}

const MAX_BATCH_SIZE = 20;

/**
 * An NFT collection (ERC-721) on one side of the PoS bridge: approve, deposit, withdraw, list tokens.
 *
 * You do not create this yourself. You get one from a `POSClient`:
 * `pos.parent.erc721(tokenAddress)` for the collection on Ethereum and
 * `pos.child.erc721(tokenAddress)` for it on Polygon, each with the
 * collection's address on that chain. To deposit, call `approve`
 * then `deposit` on the Ethereum handle. Example, the whole of `examples/erc721-deposit.ts`:
 *
 * {@includeCode ../../examples/erc721-deposit.ts}
 *
 * To withdraw, call `startWithdraw` on the Polygon handle, wait for the
 * checkpoint, then `completeWithdraw` on the Ethereum handle. Token ids are
 * `bigint` values. The methods that take several tokens take at most 20.
 * @group Tokens
 */
export class ERC721 {
  private readonly caller: ContractCaller<typeof ChildERC721ABI>;
  /**
   * The collection contract address this handle was created with.
   *
   * It is the contract's address on Ethereum for a `pos.parent` handle and on
   * Polygon for a `pos.child` handle.
   */
  readonly tokenAddress: Hex;
  /**
   * True when this handle is for the collection contract on Ethereum, false when it is for the one on Polygon.
   *
   * Handles from `pos.parent` have it set, handles from `pos.child` do not.
   * It decides which bridge methods the handle allows.
   * @hidden
   */
  readonly isParent: boolean;
  private readonly bridge: POSBridgeHelpers;
  private readonly rootChainManager: RootChainManager;
  private readonly encodeParameters: (
    params: readonly unknown[],
    types: readonly string[]
  ) => string;

  constructor(config: ERC721Config) {
    this.tokenAddress = config.tokenAddress;
    this.isParent = config.isParent;
    this.bridge = config.bridge;
    this.rootChainManager = config.rootChainManager;
    this.encodeParameters = config.encodeParameters;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: () => Promise.resolve(config.tokenAddress),
      abi: ChildERC721ABI,
      isParent: config.isParent,
      logger: config.logger,
      defaultFrom: config.defaultFrom,
      chainId: config.chainId
    });
  }

  /**
   * Reads how many tokens of this collection an address owns on the handle's chain.
   *
   * Use it to show a holding, or as the upper bound when you page through
   * the tokens with `getTokenIdAtIndexForUser`.
   * @param userAddress Address of the owner, 0x-prefixed.
   * @param options Optional read overrides; only `blockTag` is used.
   * @returns The number of tokens the address owns.
   */
  async getTokensCount(userAddress: string, options?: ContractCallerOptions): Promise<number> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'getTokensCount',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'balanceOf'
      },
      run: async () => {
        const v = await this.caller.read('balanceOf', [userAddress], options);
        return Number(v);
      }
    });
  }

  // Used to paginate through all token ids without precomputing them on
  // the client.
  /**
   * Reads the id of the token at a given position in an address's holdings on the handle's chain.
   *
   * Use it to page through an address's tokens one at a time: positions run
   * from 0 to `getTokensCount(userAddress) - 1`. It works only for a collection
   * that supports ERC-721 enumeration; on any other collection the call reverts.
   * @param index Position in the owner's list of tokens, from 0.
   * @param userAddress Address of the owner, 0x-prefixed.
   * @param options Optional read overrides; only `blockTag` is used.
   * @returns The token id at that position.
   */
  async getTokenIdAtIndexForUser(
    index: number,
    userAddress: string,
    options?: ContractCallerOptions
  ): Promise<bigint> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'getTokenIdAtIndexForUser',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'tokenOfOwnerByIndex',
        index
      },
      run: () =>
        this.caller.read(
          'tokenOfOwnerByIndex',
          [userAddress, decodeIntegerArgument({ value: index, field: 'index' })],
          options
        )
    });
  }

  /**
   * Reads the ids of every token of this collection an address owns, up to a limit.
   *
   * It makes one request to the node per token, so for a large holding page
   * through `getTokenIdAtIndexForUser` yourself instead.
   * @param userAddress Address of the owner, 0x-prefixed.
   * @param limit Maximum number of ids to return; every id when omitted.
   * @returns The token ids, in the order the collection lists them.
   */
  async getAllTokens(userAddress: string, limit = Infinity): Promise<bigint[]> {
    return withOperation({
      error: TokenReadError,
      info: { operation: 'getAllTokens', mode: 'read', tokenAddress: this.tokenAddress },
      run: async () => {
        const rawCount = await this.getTokensCount(userAddress);
        let count = Number(rawCount);
        if (count > limit) {
          count = limit;
        }
        const out: bigint[] = [];
        for (let i = 0; i < count; i++) {
          out.push(await this.getTokenIdAtIndexForUser(i, userAddress));
        }
        return out;
      }
    });
  }

  /**
   * Checks whether the bridge's predicate is approved to move one token of this collection.
   *
   * Only works on an Ethereum handle. Use it before `deposit` to decide
   * whether `approve` is needed.
   * @param tokenId Id of the token to check.
   * @param options Optional read overrides; only `blockTag` is used.
   * @returns True when the bridge's predicate is the token's approved address.
   */
  async isApproved(tokenId: bigint, options?: ContractCallerOptions): Promise<boolean> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'isApproved',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'getApproved'
      },
      run: async () => {
        this.requireParent('isApproved');
        const [approved, predicate] = await Promise.all([
          this.caller.read('getApproved', [tokenId], options),
          this.bridge.getPredicateAddress(this.tokenAddress)
        ]);
        return approved.toLowerCase() === predicate.toLowerCase();
      }
    });
  }

  /**
   * Checks whether an address has approved the bridge's predicate to move all of its tokens in this collection.
   *
   * Only works on an Ethereum handle. Use it before `deposit` or
   * `depositMany` to decide whether `approveAll` is needed.
   * @param userAddress Address of the token owner, 0x-prefixed.
   * @param options Optional read overrides; only `blockTag` is used.
   * @returns True when the bridge's predicate is an approved operator for that address.
   */
  async isApprovedAll(userAddress: string, options?: ContractCallerOptions): Promise<boolean> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'isApprovedAll',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'isApprovedForAll'
      },
      run: async () => {
        this.requireParent('isApprovedAll');
        const predicate = await this.bridge.getPredicateAddress(this.tokenAddress);
        return this.caller.read('isApprovedForAll', [userAddress, predicate], options);
      }
    });
  }

  /**
   * Approves the bridge's predicate to move one token, which deposit needs.
   *
   * Only works on an Ethereum handle. Call it before `deposit`, unless
   * `approveAll` has already been done.
   * @param tokenId Id of the token to approve.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async approve(tokenId: bigint, options: ContractCallerOptions = {}): Promise<TxResult> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'approve',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'approve'
      },
      run: async () => {
        this.requireParent('approve');
        const predicate = await this.bridge.getPredicateAddress(this.tokenAddress);
        return this.caller.write('approve', [predicate, tokenId], options);
      }
    });
  }

  /**
   * Builds the same transaction as approve, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `approve` and applies the same checks.
   * @param tokenId Id of the token to approve.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareApprove(tokenId: bigint, options: ContractCallerOptions = {}): Promise<PreparedTx> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'prepareApprove',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'approve'
      },
      run: async () => {
        this.requireParent('approve');
        const predicate = await this.bridge.getPredicateAddress(this.tokenAddress);
        return this.caller.prepareWrite('approve', [predicate, tokenId], options);
      }
    });
  }

  /**
   * Approves the bridge's predicate to move every token the sending account holds in this collection.
   *
   * Only works on an Ethereum handle. One approval covers every later
   * `deposit` and `depositMany` from that account.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async approveAll(options: ContractCallerOptions = {}): Promise<TxResult> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'approveAll',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'setApprovalForAll'
      },
      run: async () => {
        this.requireParent('approveAll');
        const predicate = await this.bridge.getPredicateAddress(this.tokenAddress);
        return this.caller.write('setApprovalForAll', [predicate, true], options);
      }
    });
  }

  /**
   * Builds the same transaction as approveAll, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `approveAll` and applies the same checks.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareApproveAll(options: ContractCallerOptions = {}): Promise<PreparedTx> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'prepareApproveAll',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'setApprovalForAll'
      },
      run: async () => {
        this.requireParent('approveAll');
        const predicate = await this.bridge.getPredicateAddress(this.tokenAddress);
        return this.caller.prepareWrite('setApprovalForAll', [predicate, true], options);
      }
    });
  }

  /**
   * Deposits one token of this collection from Ethereum to an address on Polygon.
   *
   * Only works on an Ethereum handle. Approve the bridge first with `approve`
   * or `approveAll`. The token arrives on Polygon once the deposit is synced.
   * To follow it, pass `transactionHash` of the receipt that `confirmed()`
   * resolves with to `pos.getDepositStatus`.
   * @param tokenId Id of the token to deposit.
   * @param userAddress Address that receives the token on Polygon, 0x-prefixed.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The deposit transaction on Ethereum: await `confirmed()` for the receipt, and pass the receipt's `transactionHash` to `pos.getDepositStatus` (see {@link TxResult} for why not `hash`).
   */
  async deposit(
    tokenId: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'deposit', mode: 'write', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('deposit');
        const amountInABI = this.encodeParameters([tokenId], ['uint256']);
        return this.rootChainManager.deposit(userAddress, this.tokenAddress, amountInABI, options);
      }
    });
  }

  /**
   * Builds the same transaction as deposit, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `deposit` and applies the same checks.
   * @param tokenId Id of the token to deposit.
   * @param userAddress Address that receives the token on Polygon, 0x-prefixed.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDeposit(
    tokenId: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDeposit', mode: 'prepare', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('deposit');
        const amountInABI = this.encodeParameters([tokenId], ['uint256']);
        return this.rootChainManager.prepareDeposit(
          userAddress,
          this.tokenAddress,
          amountInABI,
          options
        );
      }
    });
  }

  /**
   * Deposits up to 20 tokens of this collection from Ethereum to an address on Polygon in one transaction.
   *
   * Only works on an Ethereum handle; more than 20 ids rejects. Approve the
   * bridge first, usually with `approveAll`. To follow the deposit, pass
   * `transactionHash` of the receipt that `confirmed()` resolves with to
   * `pos.getDepositStatus`.
   * @param tokenIds Ids of the tokens to deposit, at most 20.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The deposit transaction on Ethereum: await `confirmed()` for the receipt, and pass the receipt's `transactionHash` to `pos.getDepositStatus` (see {@link TxResult} for why not `hash`).
   */
  async depositMany(
    tokenIds: bigint[],
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'depositMany', mode: 'write', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('depositMany');
        this.validateBatch(tokenIds);
        const amountInABI = this.encodeParameters([tokenIds], ['uint256[]']);
        return this.rootChainManager.deposit(userAddress, this.tokenAddress, amountInABI, options);
      }
    });
  }

  /**
   * Builds the same transaction as depositMany, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `depositMany` and applies the same checks.
   * @param tokenIds Ids of the tokens to deposit, at most 20.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDepositMany(
    tokenIds: bigint[],
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDepositMany', mode: 'prepare', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('depositMany');
        this.validateBatch(tokenIds);
        const amountInABI = this.encodeParameters([tokenIds], ['uint256[]']);
        return this.rootChainManager.prepareDeposit(
          userAddress,
          this.tokenAddress,
          amountInABI,
          options
        );
      }
    });
  }

  /**
   * Burns one token on Polygon, the first step of withdrawing it to Ethereum.
   *
   * Only works on a Polygon handle (`pos.child.erc721`). Once the burn is
   * checkpointed (poll `getWithdrawExitStatus`), pass its hash, taken from the
   * receipt `confirmed()` resolves with (see {@link TxResult}), to
   * `completeWithdraw` on the Ethereum handle for the same collection.
   * @param tokenId Id of the token to burn.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The burn transaction on Polygon: await `confirmed()` for the receipt; every later withdrawal step takes the receipt's `transactionHash` (see {@link TxResult} for why not `hash`).
   */
  async startWithdraw(tokenId: bigint, options: ContractCallerOptions = {}): Promise<TxResult> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'startWithdraw',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'withdraw'
      },
      run: () => {
        this.requireChild('startWithdraw');
        return this.caller.write('withdraw', [tokenId], options);
      }
    });
  }

  /**
   * Builds the same transaction as startWithdraw, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `startWithdraw` and applies the same checks.
   * @param tokenId Id of the token to burn.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareStartWithdraw(
    tokenId: bigint,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'prepareStartWithdraw',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'withdraw'
      },
      run: () => {
        this.requireChild('startWithdraw');
        return this.caller.prepareWrite('withdraw', [tokenId], options);
      }
    });
  }

  // Burn-with-metadata variant — used when the on-chain token has
  // per-instance metadata that should travel with the bridge exit.
  /**
   * Burns one token on Polygon with its metadata attached, to withdraw it to Ethereum.
   *
   * Only works on a Polygon handle. Use it instead of `startWithdraw` when the
   * token has per-token metadata that should travel with it to Ethereum. Only
   * a mintable collection supports burning with metadata; on any other
   * collection the call reverts. To carry the metadata, complete the withdrawal
   * with a proof of {@link LogEventSignature}`.Erc721TransferWithMetadata` built
   * by `pos.buildExitPayload` and submitted with `pos.rootChainManager.exit`;
   * `completeWithdraw` on the handle proves the plain transfer.
   * @param tokenId Id of the token to burn.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The burn transaction on Polygon: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async startWithdrawWithMetaData(
    tokenId: bigint,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'startWithdrawWithMetaData',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'withdrawWithMetadata'
      },
      run: () => {
        this.requireChild('startWithdrawWithMetaData');
        return this.caller.write('withdrawWithMetadata', [tokenId], options);
      }
    });
  }

  /**
   * Builds the same transaction as startWithdrawWithMetaData, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `startWithdrawWithMetaData` and applies the same checks.
   * @param tokenId Id of the token to burn.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareStartWithdrawWithMetaData(
    tokenId: bigint,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'prepareStartWithdrawWithMetaData',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'withdrawWithMetadata'
      },
      run: () => {
        this.requireChild('startWithdrawWithMetaData');
        return this.caller.prepareWrite('withdrawWithMetadata', [tokenId], options);
      }
    });
  }

  /**
   * Burns up to 20 tokens on Polygon in one transaction, to withdraw them to Ethereum.
   *
   * Only works on a Polygon handle; more than 20 ids rejects. Each token of
   * the burn is later completed on its own with `completeWithdrawOnIndex`, and
   * its progress read with `getWithdrawExitStatusOnIndices`.
   * @param tokenIds Ids of the tokens to burn, at most 20.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The burn transaction on Polygon: await `confirmed()` for the receipt; every later withdrawal step takes the receipt's `transactionHash` (see {@link TxResult} for why not `hash`).
   */
  async startWithdrawMany(
    tokenIds: bigint[],
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'startWithdrawMany',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'withdrawBatch'
      },
      run: () => {
        this.requireChild('startWithdrawMany');
        this.validateBatch(tokenIds);
        return this.caller.write('withdrawBatch', [tokenIds], options);
      }
    });
  }

  /**
   * Builds the same transaction as startWithdrawMany, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `startWithdrawMany` and applies the same checks.
   * @param tokenIds Ids of the tokens to burn, at most 20.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareStartWithdrawMany(
    tokenIds: bigint[],
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'prepareStartWithdrawMany',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'withdrawBatch'
      },
      run: () => {
        this.requireChild('startWithdrawMany');
        this.validateBatch(tokenIds);
        return this.caller.prepareWrite('withdrawBatch', [tokenIds], options);
      }
    });
  }

  /**
   * Completes the withdrawal of one token on Ethereum by submitting the exit proof for its burn.
   *
   * Only works on an Ethereum handle, and only once the burn is checkpointed;
   * check with `getWithdrawExitStatus` first. The SDK builds the proof itself
   * from Ethereum and Polygon RPC. It proves the first token of the burn; for
   * a burn of several tokens use `completeWithdrawOnIndex`.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdraw(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdraw',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: false
      },
      run: async () => {
        this.requireParent('completeWithdraw');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc721Transfer,
          false
        );
        return this.rootChainManager.exit(payload, options);
      }
    });
  }

  /**
   * Builds the same transaction as completeWithdraw, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `completeWithdraw` and applies the same checks. It still reads both chains to build the exit proof.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdraw(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdraw',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: false
      },
      run: async () => {
        this.requireParent('completeWithdraw');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc721Transfer,
          false
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Completes the withdrawal of one token from a burn of several tokens, chosen by its position in that burn.
   *
   * Only works on an Ethereum handle, and only once the burn is checkpointed.
   * Call it once for each token of a `startWithdrawMany` burn; each token
   * exits on its own.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param index Position of the token's Transfer log among the burn transaction's Transfer logs, from 0.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdrawOnIndex(
    burnTransactionHash: string,
    index: number,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdrawOnIndex',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: false,
        index
      },
      run: async () => {
        this.requireParent('completeWithdrawOnIndex');
        const payload = await this.bridge.buildExitPayloadOnIndex(
          burnTransactionHash,
          LogEventSignature.Erc721Transfer,
          index,
          false
        );
        return this.rootChainManager.exit(payload, options);
      }
    });
  }

  /**
   * Builds the same transaction as completeWithdrawOnIndex, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `completeWithdrawOnIndex` and applies the same checks. It still reads both chains to build the exit proof.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param index Position of the token's Transfer log among the burn transaction's Transfer logs, from 0.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdrawOnIndex(
    burnTransactionHash: string,
    index: number,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdrawOnIndex',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: false,
        index
      },
      run: async () => {
        this.requireParent('completeWithdrawOnIndex');
        const payload = await this.bridge.buildExitPayloadOnIndex(
          burnTransactionHash,
          LogEventSignature.Erc721Transfer,
          index,
          false
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Completes the withdrawal of one token on Ethereum using an exit proof fetched from the proof generation API.
   *
   * It requires `proofGenerationApiUrl` in `POSClient.init` and rejects
   * without it. Use it to skip building the proof from RPC; if the API call
   * fails, the SDK builds the proof itself. The burn must be checkpointed.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdrawFast(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdrawFast',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: true
      },
      run: async () => {
        this.requireParent('completeWithdrawFast');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc721Transfer,
          true
        );
        return this.rootChainManager.exit(payload, options);
      }
    });
  }

  /**
   * Builds the same transaction as completeWithdrawFast, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `completeWithdrawFast` and applies the same checks.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdrawFast(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdrawFast',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: true
      },
      run: async () => {
        this.requireParent('completeWithdrawFast');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc721Transfer,
          true
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Reports where the withdrawal of a burned token stands: not yet checkpointed, ready to complete, or completed.
   *
   * Works on either handle. Poll it after `startWithdraw` to know when to call
   * `completeWithdraw`. For a burn of several tokens it reports the first; use
   * `getWithdrawExitStatusOnIndices` for the others.
   *
   * A burn that was mined and reverted burned nothing, and this method does
   * not answer for it: it rejects with a `BridgeStatusError` whose cause is
   * `LogNotFoundInReceiptError`. Look at the transaction's status in a block
   * explorer, and send a new burn only if it reverted.
   * @param txHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @returns A `WithdrawStatus`: `{ exited: true }`, or `{ exited: false, reason }` saying what to wait for.
   */
  async getWithdrawExitStatus(txHash: string): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: {
        operation: 'getWithdrawExitStatus',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        burnTxHash: txHash
      },
      run: () => this.bridge.getWithdrawStatus(txHash, LogEventSignature.Erc721Transfer)
    });
  }

  /**
   * Reports where the withdrawal of one token from a burn of several tokens stands.
   *
   * Works on either handle. It is `getWithdrawExitStatus` for the token at a
   * given position in the burn, the same position `completeWithdrawOnIndex`
   * takes.
   * @param txHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param index Position of the token's Transfer log among the burn transaction's Transfer logs, from 0.
   * @returns A `WithdrawStatus` for that token.
   */
  async getWithdrawExitStatusOnIndex(txHash: string, index: number): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: {
        operation: 'getWithdrawExitStatusOnIndex',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        burnTxHash: txHash,
        index
      },
      run: () =>
        this.bridge.getWithdrawStatusOnIndex(txHash, index, LogEventSignature.Erc721Transfer)
    });
  }

  /**
   * Reports where the withdrawal of several tokens from one burn stands, one status per token.
   *
   * Each token of a `startWithdrawMany` burn exits separately
   * (`completeWithdrawOnIndex`), so a batch burn can be partly exited. Call
   * this once for all the tokens you want to check. Works on either handle.
   *
   * Rejects with a `BridgeStatusError` whose cause is
   * `BatchSizeLimitExceededError` for an empty list or more than 20 indices
   * (a burn holds at most 20 tokens), `InvalidNumericValueError` for a
   * non-integer or repeated index, `NegativeIndexError` for a negative one,
   * or `IndexOutOfBoundsError` for one past the burn's last token.
   * @param burnTxHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param indices Positions of the tokens' Transfer logs in the burn, from 0; between 1 and 20 distinct integers.
   * @returns One `WithdrawStatus` per requested index, in the order given.
   */
  async getWithdrawExitStatusOnIndices(
    burnTxHash: string,
    indices: number[]
  ): Promise<WithdrawStatus[]> {
    return withOperation({
      error: BridgeStatusError,
      info: {
        operation: 'getWithdrawExitStatusOnIndices',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        burnTxHash
      },
      run: () => {
        this.validateIndices(indices);
        return this.bridge.getWithdrawStatusOnIndices(
          burnTxHash,
          indices,
          LogEventSignature.Erc721Transfer
        );
      }
    });
  }

  /**
   * Moves one token of this collection from one address to another on the handle's own chain.
   *
   * It is the collection's own ERC-721 `transferFrom`; it does not cross the
   * bridge. Works on both Ethereum and Polygon handles.
   * @param tokenId Id of the token to move.
   * @param from Current owner's address, 0x-prefixed.
   * @param to Recipient address, 0x-prefixed.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async transfer(
    tokenId: bigint,
    from: string,
    to: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: TransferError,
      info: {
        operation: 'transfer',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'transferFrom'
      },
      run: () => this.caller.write('transferFrom', [from, to, tokenId], options)
    });
  }

  /**
   * Builds the same transaction as transfer, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `transfer` and applies the same checks.
   * @param tokenId Id of the token to move.
   * @param from Current owner's address, 0x-prefixed.
   * @param to Recipient address, 0x-prefixed.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareTransfer(
    tokenId: bigint,
    from: string,
    to: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: TransferError,
      info: {
        operation: 'prepareTransfer',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'transferFrom'
      },
      run: () => this.caller.prepareWrite('transferFrom', [from, to, tokenId], options)
    });
  }

  // --- guards ------------------------------------------------------------

  private validateBatch(tokenIds: readonly bigint[]): void {
    if (tokenIds.length > MAX_BATCH_SIZE) {
      throw new BatchSizeLimitExceededError(
        `cannot process more than ${MAX_BATCH_SIZE} tokens in a single transaction`,
        { info: { count: tokenIds.length, max: MAX_BATCH_SIZE } }
      );
    }
  }

  private validateIndices(indices: readonly number[]): void {
    if (indices.length === 0 || indices.length > MAX_BATCH_SIZE) {
      throw new BatchSizeLimitExceededError(
        `expected between 1 and ${MAX_BATCH_SIZE} token indices`,
        { info: { count: indices.length, min: 1, max: MAX_BATCH_SIZE } }
      );
    }
    const seen = new Set<number>();
    for (const index of indices) {
      if (!Number.isInteger(index)) {
        throw new InvalidNumericValueError('Index must be an integer', { info: { index } });
      }
      if (seen.has(index)) {
        throw new InvalidNumericValueError('Index is repeated', { info: { index } });
      }
      seen.add(index);
    }
  }

  private requireParent(action: string): void {
    if (!this.isParent) {
      throw new AllowedOnRootError(`${action} is allowed only on the parent (root) chain`, {
        info: { action, isParent: this.isParent, tokenAddress: this.tokenAddress }
      });
    }
  }

  private requireChild(action: string): void {
    if (this.isParent) {
      throw new AllowedOnChildError(`${action} is allowed only on the child chain`, {
        info: {
          action,
          isParent: this.isParent,
          tokenAddress: this.tokenAddress
        }
      });
    }
  }
}
