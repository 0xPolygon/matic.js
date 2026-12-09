/**
 * `ERC1155` — typed wrapper around the bridge's child-chain ERC-1155
 * surface plus the deposit / withdraw flows.
 *
 * Composes `ContractCaller` + `POSBridgeHelpers` + `RootChainManager`.
 */

import type { Adapter, Hex, PreparedTx, TxResult } from '../adapter.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { POSBridgeHelpers } from '../internal/pos-bridge-helpers.js';
import type { Logger } from '../logger.js';
import type { RootChainManager } from './root_chain_manager.js';
import type { WithdrawStatus } from './withdraw-status.js';

import { ChildERC1155ABI } from '../abi/ChildERC1155.js';
import { LogEventSignature } from '../constant.js';
import {
  AllowedOnChildError,
  AllowedOnRootError,
  ApproveError,
  ContractNotAvailableOnNetworkError,
  DepositError,
  ExitError,
  BridgeStatusError,
  TokenReadError,
  TransferError,
  WithdrawStartError,
  withOperation
} from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';

/**
 * The token id, amount and recipient for a deposit of one ERC-1155 token id.
 *
 * You build it yourself and pass it to `deposit` or `prepareDeposit` on an
 * ERC1155 handle from `pos.parent.erc1155(tokenAddress)`.
 * @group Tokens
 */
export interface POSERC1155DepositParam {
  /** Id of the token to deposit. */
  tokenId: bigint;
  /** Amount of that token id to deposit, in its base units. */
  amount: bigint;
  /** Address that receives the tokens on Polygon, 0x-prefixed. */
  userAddress: string;
  /** Optional 0x-prefixed bytes encoded into the deposit data; empty bytes when omitted. */
  data?: string;
}

/**
 * The token ids, amounts and recipient for a deposit of several ERC-1155 token ids at once.
 *
 * You build it yourself and pass it to `depositMany` or `prepareDepositMany`
 * on an ERC1155 handle from `pos.parent.erc1155(tokenAddress)`.
 *
 * Example, the whole of `examples/erc1155-deposit-many.ts`:
 *
 * {@includeCode ../../examples/erc1155-deposit-many.ts}
 * @group Tokens
 */
export interface POSERC1155DepositBatchParam {
  /** Ids of the tokens to deposit. */
  tokenIds: bigint[];
  /** Amount of each token id to deposit, in its base units, in the same order as the ids. */
  amounts: bigint[];
  /** Address that receives the tokens on Polygon, 0x-prefixed. */
  userAddress: string;
  /** Optional 0x-prefixed bytes encoded into the deposit data; empty bytes when omitted. */
  data?: string;
}

/**
 * The token id, amount, sender, recipient and data for an ERC-1155 transfer on one chain.
 *
 * You build it yourself and pass it to `transfer` or `prepareTransfer` on an
 * ERC1155 handle from either `pos.parent` or `pos.child`.
 *
 * Example, the whole of `examples/erc1155-transfer.ts`:
 *
 * {@includeCode ../../examples/erc1155-transfer.ts}
 * @group Tokens
 */
export interface POSERC1155TransferParam {
  /** Id of the token to move. */
  tokenId: bigint;
  /** Amount of that token id to move, in its base units. */
  amount: bigint;
  /** Address the tokens move from, 0x-prefixed. */
  from: string;
  /** Recipient address, 0x-prefixed. */
  to: string;
  /**
   * Optional 0x-prefixed bytes passed to the token's safe transfer call; empty bytes when omitted.
   */
  data?: string;
}

export interface ERC1155Config {
  tokenAddress: Hex;
  isParent: boolean;
  adapter: Adapter;
  bridge: POSBridgeHelpers;
  rootChainManager: RootChainManager;
  parentAdapter: Adapter;
  encodeParameters: (params: readonly unknown[], types: readonly string[]) => string;
  /** Optional override for the mintable-ERC-1155 predicate. */
  mintablePredicateAddress?: string;
  logger: Logger;
  defaultFrom?: Hex;
  /** Pinned id of the chain this contract is on; see `ContractCallerConfig.chainId`. */
  chainId?: number;
}

const EMPTY_BYTES = '0x' as const;

/**
 * An ERC-1155 token contract on one side of the PoS bridge: approve, deposit, withdraw, read balances.
 *
 * You do not create this yourself. You get one from a `POSClient`:
 * `pos.parent.erc1155(tokenAddress)` for the contract on Ethereum and
 * `pos.child.erc1155(tokenAddress)` for it on Polygon, each with the
 * contract's address on that chain. To deposit, call `approveAll`
 * then `deposit` on the Ethereum handle. Example, the whole of `examples/erc1155-deposit.ts`:
 *
 * {@includeCode ../../examples/erc1155-deposit.ts}
 *
 * To withdraw, call `startWithdraw` on the Polygon handle, wait for the
 * checkpoint, then `completeWithdraw` on the Ethereum handle. Token ids and
 * amounts are `bigint` values.
 * @group Tokens
 */
export class ERC1155 {
  private readonly caller: ContractCaller<typeof ChildERC1155ABI>;
  /**
   * The token contract address this handle was created with.
   *
   * It is the contract's address on Ethereum for a `pos.parent` handle and on
   * Polygon for a `pos.child` handle.
   */
  readonly tokenAddress: Hex;
  /**
   * True when this handle is for the token contract on Ethereum, false when it is for the one on Polygon.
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
  private readonly mintablePredicateAddress: string | undefined;

  constructor(config: ERC1155Config) {
    this.tokenAddress = config.tokenAddress;
    this.isParent = config.isParent;
    this.bridge = config.bridge;
    this.rootChainManager = config.rootChainManager;
    this.encodeParameters = config.encodeParameters;
    this.mintablePredicateAddress = config.mintablePredicateAddress;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: () => Promise.resolve(config.tokenAddress),
      abi: ChildERC1155ABI,
      isParent: config.isParent,
      logger: config.logger,
      defaultFrom: config.defaultFrom,
      chainId: config.chainId
    });
  }

  /**
   * Reads how much of one token id an address holds on the handle's chain.
   *
   * Use it to check a holding before a deposit, a withdrawal or a transfer.
   * @param userAddress Address whose balance to read, 0x-prefixed.
   * @param tokenId Id of the token.
   * @param options Optional read overrides; only `blockTag` is used.
   * @returns The balance of that token id, in its base units.
   */
  async getBalance(
    userAddress: string,
    tokenId: bigint,
    options?: ContractCallerOptions
  ): Promise<bigint> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'getBalance',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'balanceOf'
      },
      run: () => this.caller.read('balanceOf', [userAddress, tokenId], options)
    });
  }

  /**
   * Checks whether an address has approved the bridge's predicate to move its tokens in this contract.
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
   * Approves the bridge's predicate to move every token the sending account holds in this contract.
   *
   * Only works on an Ethereum handle. Deposits need this approval, and one
   * approval covers every later `deposit` and `depositMany` from that account.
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
      run: () => {
        this.requireParent('approveAll');
        return this.approveAllInner(this.bridge.getPredicateAddress(this.tokenAddress), options);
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
      run: () => {
        this.requireParent('approveAll');
        return this.prepareApproveAllInner(
          this.bridge.getPredicateAddress(this.tokenAddress),
          options
        );
      }
    });
  }

  /**
   * Approves the mintable ERC-1155 predicate to move every token the sending account holds in this contract.
   *
   * Use it instead of `approveAll` for a token that is minted on Ethereum when
   * it exits. Only works on an Ethereum handle, and only on networks whose
   * address list includes a mintable ERC-1155 predicate; elsewhere it rejects
   * with `ContractNotAvailableOnNetworkError` as its cause.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async approveAllForMintable(options: ContractCallerOptions = {}): Promise<TxResult> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'approveAllForMintable',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'setApprovalForAll'
      },
      run: () => {
        this.requireParent('approveAllForMintable');
        if (this.mintablePredicateAddress === undefined) {
          throw new ContractNotAvailableOnNetworkError(
            'No mintable-ERC-1155 predicate address is configured for this network',
            { info: { tokenAddress: this.tokenAddress } }
          );
        }
        return this.approveAllInner(Promise.resolve(this.mintablePredicateAddress), options);
      }
    });
  }

  /**
   * Builds the same transaction as approveAllForMintable, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `approveAllForMintable` and applies the same checks.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareApproveAllForMintable(options: ContractCallerOptions = {}): Promise<PreparedTx> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'prepareApproveAllForMintable',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'setApprovalForAll'
      },
      run: () => {
        this.requireParent('approveAllForMintable');
        if (this.mintablePredicateAddress === undefined) {
          throw new ContractNotAvailableOnNetworkError(
            'No mintable-ERC-1155 predicate address is configured for this network',
            { info: { tokenAddress: this.tokenAddress } }
          );
        }
        return this.prepareApproveAllInner(Promise.resolve(this.mintablePredicateAddress), options);
      }
    });
  }

  private approveAllInner(
    predicatePromise: Promise<string>,
    options: ContractCallerOptions
  ): Promise<TxResult> {
    return predicatePromise.then((predicate) =>
      this.caller.write('setApprovalForAll', [predicate, true], options)
    );
  }

  private prepareApproveAllInner(
    predicatePromise: Promise<string>,
    options: ContractCallerOptions
  ): Promise<PreparedTx> {
    return predicatePromise.then((predicate) =>
      this.caller.prepareWrite('setApprovalForAll', [predicate, true], options)
    );
  }

  // Single-token deposit. Wraps `depositMany` for shape symmetry.
  /**
   * Deposits an amount of one token id from Ethereum to an address on Polygon.
   *
   * Only works on an Ethereum handle. Approve the bridge first with
   * `approveAll`. The tokens arrive on Polygon once the deposit is synced.
   * To follow it, pass `transactionHash` of the receipt that `confirmed()`
   * resolves with to `pos.getDepositStatus`.
   * @param param The token id, amount, receiving address and optional data.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The deposit transaction on Ethereum: await `confirmed()` for the receipt, and pass the receipt's `transactionHash` to `pos.getDepositStatus` (see {@link TxResult} for why not `hash`).
   */
  async deposit(
    param: POSERC1155DepositParam,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'deposit', mode: 'write', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('deposit');
        return this.depositMany(
          {
            amounts: [param.amount],
            tokenIds: [param.tokenId],
            userAddress: param.userAddress,
            data: param.data
          },
          options
        );
      }
    });
  }

  /**
   * Builds the same transaction as deposit, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `deposit` and applies the same checks.
   * @param param The token id, amount, receiving address and optional data.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDeposit(
    param: POSERC1155DepositParam,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDeposit', mode: 'prepare', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('deposit');
        return this.prepareDepositMany(
          {
            amounts: [param.amount],
            tokenIds: [param.tokenId],
            userAddress: param.userAddress,
            data: param.data
          },
          options
        );
      }
    });
  }

  /**
   * Deposits several token ids, each with its own amount, from Ethereum to an address on Polygon in one transaction.
   *
   * Only works on an Ethereum handle. Approve the bridge first with
   * `approveAll`. To follow the deposit, pass `transactionHash` of the
   * receipt that `confirmed()` resolves with to `pos.getDepositStatus`.
   *
   * Example, the whole of `examples/erc1155-deposit-many.ts`:
   *
   * {@includeCode ../../examples/erc1155-deposit-many.ts}
   * @param param The token ids, their amounts in the same order, the receiving address and optional data.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The deposit transaction on Ethereum: await `confirmed()` for the receipt, and pass the receipt's `transactionHash` to `pos.getDepositStatus` (see {@link TxResult} for why not `hash`).
   */
  async depositMany(
    param: POSERC1155DepositBatchParam,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'depositMany', mode: 'write', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('depositMany');
        const { tokenIds, amounts, data, userAddress } = param;
        const amountInABI = this.encodeParameters(
          [tokenIds, amounts, data ?? EMPTY_BYTES],
          ['uint256[]', 'uint256[]', 'bytes']
        );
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
   * @param param The token ids, their amounts in the same order, the receiving address and optional data.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDepositMany(
    param: POSERC1155DepositBatchParam,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDepositMany', mode: 'prepare', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('depositMany');
        const { tokenIds, amounts, data, userAddress } = param;
        const amountInABI = this.encodeParameters(
          [tokenIds, amounts, data ?? EMPTY_BYTES],
          ['uint256[]', 'uint256[]', 'bytes']
        );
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
   * Burns an amount of one token id on Polygon, the first step of withdrawing it to Ethereum.
   *
   * Only works on a Polygon handle (`pos.child.erc1155`). Once the burn is
   * checkpointed (poll `getWithdrawExitStatus`), pass its hash, taken from the
   * receipt `confirmed()` resolves with (see {@link TxResult}), to
   * `completeWithdraw` on the Ethereum handle for the same contract.
   * @param tokenId Id of the token to burn.
   * @param amount Amount of that token id to burn, in its base units.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The burn transaction on Polygon: await `confirmed()` for the receipt; every later withdrawal step takes the receipt's `transactionHash` (see {@link TxResult} for why not `hash`).
   */
  async startWithdraw(
    tokenId: bigint,
    amount: bigint,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'startWithdraw',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'withdrawSingle'
      },
      run: () => {
        this.requireChild('startWithdraw');
        return this.caller.write('withdrawSingle', [tokenId, amount], options);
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
   * @param amount Amount of that token id to burn, in its base units.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareStartWithdraw(
    tokenId: bigint,
    amount: bigint,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: WithdrawStartError,
      info: {
        operation: 'prepareStartWithdraw',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'withdrawSingle'
      },
      run: () => {
        this.requireChild('startWithdraw');
        return this.caller.prepareWrite('withdrawSingle', [tokenId, amount], options);
      }
    });
  }

  /**
   * Burns amounts of several token ids on Polygon in one transaction, to withdraw them to Ethereum.
   *
   * Only works on a Polygon handle. Complete it with `completeWithdrawMany`
   * on the Ethereum handle, and follow it with `getWithdrawExitStatusMany`.
   * @param tokenIds Ids of the tokens to burn.
   * @param amounts Amount of each token id to burn, in its base units, in the same order as the ids.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The burn transaction on Polygon: await `confirmed()` for the receipt; every later withdrawal step takes the receipt's `transactionHash` (see {@link TxResult} for why not `hash`).
   */
  async startWithdrawMany(
    tokenIds: bigint[],
    amounts: bigint[],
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
        return this.caller.write('withdrawBatch', [tokenIds, amounts], options);
      }
    });
  }

  /**
   * Builds the same transaction as startWithdrawMany, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `startWithdrawMany` and applies the same checks.
   * @param tokenIds Ids of the tokens to burn.
   * @param amounts Amount of each token id to burn, in its base units, in the same order as the ids.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareStartWithdrawMany(
    tokenIds: bigint[],
    amounts: bigint[],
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
        return this.caller.prepareWrite('withdrawBatch', [tokenIds, amounts], options);
      }
    });
  }

  /**
   * Completes on Ethereum the withdrawal of a single-token-id burn made with startWithdraw.
   *
   * Only works on an Ethereum handle, and only once the burn is checkpointed;
   * check with `getWithdrawExitStatus` first. The SDK builds the exit proof
   * itself from Ethereum and Polygon RPC. For a burn made with
   * `startWithdrawMany`, use `completeWithdrawMany`.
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
          LogEventSignature.Erc1155Transfer,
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
          LogEventSignature.Erc1155Transfer,
          false
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Completes a single-token-id withdrawal on Ethereum using an exit proof fetched from the proof generation API.
   *
   * It is `completeWithdraw` with the proof taken from the API set as
   * `proofGenerationApiUrl` in `POSClient.init`, and it rejects without one.
   * If the API call fails, the SDK builds the proof itself. The burn must be
   * checkpointed.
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
          LogEventSignature.Erc1155Transfer,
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
          LogEventSignature.Erc1155Transfer,
          true
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Completes on Ethereum the withdrawal of a several-token-id burn made with startWithdrawMany.
   *
   * Only works on an Ethereum handle, and only once the burn is checkpointed;
   * check with `getWithdrawExitStatusMany` first. The SDK builds the exit
   * proof itself from Ethereum and Polygon RPC.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdrawMany(…).confirmed()`.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdrawMany(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdrawMany',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: false
      },
      run: async () => {
        this.requireParent('completeWithdrawMany');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc1155BatchTransfer,
          false
        );
        return this.rootChainManager.exit(payload, options);
      }
    });
  }

  /**
   * Builds the same transaction as completeWithdrawMany, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `completeWithdrawMany` and applies the same checks. It still reads both chains to build the exit proof.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdrawMany(…).confirmed()`.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdrawMany(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdrawMany',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: false
      },
      run: async () => {
        this.requireParent('completeWithdrawMany');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc1155BatchTransfer,
          false
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Completes a several-token-id withdrawal on Ethereum using an exit proof fetched from the proof generation API.
   *
   * It is `completeWithdrawMany` with the proof taken from the API set as
   * `proofGenerationApiUrl` in `POSClient.init`, and it rejects without one.
   * If the API call fails, the SDK builds the proof itself. The burn must be
   * checkpointed.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdrawMany(…).confirmed()`.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdrawFastMany(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdrawFastMany',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: true
      },
      run: async () => {
        this.requireParent('completeWithdrawFastMany');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc1155BatchTransfer,
          true
        );
        return this.rootChainManager.exit(payload, options);
      }
    });
  }

  /**
   * Builds the same transaction as completeWithdrawFastMany, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `completeWithdrawFastMany` and applies the same checks.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdrawMany(…).confirmed()`.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdrawFastMany(
    burnTransactionHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdrawFastMany',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast: true
      },
      run: async () => {
        this.requireParent('completeWithdrawFastMany');
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          LogEventSignature.Erc1155BatchTransfer,
          true
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Reports where the withdrawal of a single-token-id burn stands: not yet checkpointed, ready to complete, or completed.
   *
   * Works on either handle. Poll it after `startWithdraw` to know when to call
   * `completeWithdraw`. For a burn made with `startWithdrawMany`, use
   * `getWithdrawExitStatusMany`.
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
      run: () => this.bridge.getWithdrawStatus(txHash, LogEventSignature.Erc1155Transfer)
    });
  }

  /**
   * Reports where the withdrawal of a several-token-id burn stands: not yet checkpointed, ready to complete, or completed.
   *
   * Works on either handle. Poll it after `startWithdrawMany` to know when to
   * call `completeWithdrawMany`.
   * @param txHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @returns A `WithdrawStatus`: `{ exited: true }`, or `{ exited: false, reason }` saying what to wait for.
   */
  async getWithdrawExitStatusMany(txHash: string): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: {
        operation: 'getWithdrawExitStatusMany',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        burnTxHash: txHash
      },
      run: () => this.bridge.getWithdrawStatus(txHash, LogEventSignature.Erc1155BatchTransfer)
    });
  }

  /**
   * Moves an amount of one token id from one address to another on the handle's own chain.
   *
   * It is the contract's own ERC-1155 `safeTransferFrom`; it does not cross
   * the bridge. Works on both Ethereum and Polygon handles.
   *
   * Example, the whole of `examples/erc1155-transfer.ts`:
   *
   * {@includeCode ../../examples/erc1155-transfer.ts}
   * @param param The token id, amount, sender, recipient and optional data.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async transfer(
    param: POSERC1155TransferParam,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: TransferError,
      info: {
        operation: 'transfer',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'safeTransferFrom'
      },
      run: () =>
        this.caller.write(
          'safeTransferFrom',
          [param.from, param.to, param.tokenId, param.amount, param.data ?? EMPTY_BYTES],
          options
        )
    });
  }

  /**
   * Builds the same transaction as transfer, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `transfer` and applies the same checks.
   * @param param The token id, amount, sender, recipient and optional data.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareTransfer(
    param: POSERC1155TransferParam,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: TransferError,
      info: {
        operation: 'prepareTransfer',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'safeTransferFrom'
      },
      run: () =>
        this.caller.prepareWrite(
          'safeTransferFrom',
          [param.from, param.to, param.tokenId, param.amount, param.data ?? EMPTY_BYTES],
          options
        )
    });
  }

  // --- guards ------------------------------------------------------------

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
