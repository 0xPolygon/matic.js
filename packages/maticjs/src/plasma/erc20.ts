/**
 * `PlasmaERC20`: one ERC-20 token on either side of the Plasma bridge.
 *
 * Method shapes mirror the PoS bridge's `ERC20` (`deposit(amount, userAddress,
 * options)`, `startWithdraw(amount, options)`), so moving a token between the
 * two bridges does not change how its calls look. Every write has a `prepare*`
 * sibling that returns the unsigned `{ to, data, value? }` instead.
 *
 * Which chain a method works on follows the exit's own order: the burn
 * (`startWithdraw`) happens on the child chain; everything else, including
 * reading the exit's status, is a parent-chain call.
 *
 * Each ABI is imported from its own module, never the ABI barrel, so the
 * Plasma ABIs stay out of the other entries.
 */
import type { PlasmaDepositManagerABI } from '../abi/plasma/DepositManager.js';
import type { PlasmaERC20PredicateABI } from '../abi/plasma/ERC20Predicate.js';
import type { Adapter, Hex, PreparedTx, TxResult } from '../adapter.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { ExitProofBuilder } from '../internal/exit-proof.js';
import type { Logger } from '../logger.js';
import type { ProcessExitsTxResult } from './process-exits-outcome.js';
import type { PlasmaWithdrawManager } from './withdraw-manager.js';
import type { PlasmaWithdrawStatus } from './withdraw-status.js';

import { PlasmaChildERC20ABI } from '../abi/plasma/ChildERC20.js';
import { PlasmaMRC20ABI } from '../abi/plasma/MRC20.js';
import { MAX_AMOUNT } from '../constant.js';
import {
  AllowedOnChildError,
  AllowedOnRootError,
  ApproveError,
  BridgeStatusError,
  DepositError,
  ExitError,
  ChildBurnValueNotAllowedError,
  NativeBurnValueMismatchError,
  TokenReadError,
  WithdrawStartError,
  withOperation
} from '../errors.js';
import { assertOptionsObject, ContractCaller } from '../internal/contract-caller.js';
import { PlasmaEventSignature } from './events.js';

/**
 * The child chain's native-token contract. A burn here is `withdraw(amount)`
 * with the same amount attached as value, unlike a child ERC-20, whose burn
 * carries no value.
 */
const NATIVE_TOKEN_CONTRACT = '0x0000000000000000000000000000000000001010';

/** The addresses the token handle reads, resolved fresh on every call. */
export interface PlasmaTokenAddresses {
  DepositManager: Hex;
  MaticToken: Hex;
  PolToken: Hex;
}

/**
 * Parent-chain services every token handle of one client shares. The client
 * builds them once: a token handle is cheap and made per call, and building
 * the proof builder or the callers per handle would repeat that work.
 */
export interface PlasmaBridgeServices {
  /** `DepositManager` caller on the parent chain. */
  depositManager: ContractCaller<typeof PlasmaDepositManagerABI>;
  /** Burn-only ERC-20 predicate caller on the parent chain. */
  predicate: ContractCaller<typeof PlasmaERC20PredicateABI>;
  withdrawManager: PlasmaWithdrawManager;
  exitProof: ExitProofBuilder;
  /** Re-read on every call so an address-index refresh reaches the handle. */
  getAddresses: () => Promise<PlasmaTokenAddresses>;
  /** The status read, unwrapped: each public method wraps it in its own operation error. */
  readStatus: (params: PlasmaWithdrawStatusParams) => Promise<PlasmaWithdrawStatus>;
}

export interface PlasmaERC20Config {
  tokenAddress: Hex;
  /** `true` if the token lives on the parent chain (Ethereum). */
  isParent: boolean;
  /** Adapter for the chain the token lives on. */
  adapter: Adapter;
  /** Pinned id of that chain; see `ContractCallerConfig.chainId`. */
  chainId: number;
  logger: Logger;
  bridge: PlasmaBridgeServices;
}

/**
 * The argument to getWithdrawStatus: which withdrawal to look up.
 *
 * You build it yourself from the transaction hashes your withdrawal produced,
 * and pass it to getWithdrawStatus on the client or on an Ethereum token
 * handle. Without `confirmTxHash` a checkpointed burn reads `'not-confirmed'`,
 * because an exit can only be found from its confirm transaction; that answer cannot tell
 * 'never confirmed' from 'confirmed, hash not supplied'.
 * @group Status
 */
export interface PlasmaWithdrawStatusParams {
  /** 0x-prefixed hash of the mined Polygon burn transaction: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`. */
  burnTxHash: string;
  /** 0x-prefixed hash of the mined Ethereum confirm transaction for this burn, when you have it: `transactionHash` of the receipt from `confirmWithdraw(…).confirmed()` or `confirmWithdrawFast(…).confirmed()`. */
  confirmTxHash?: string;
}

// The runtime class is one; the views keep a call that would only throw (a
// burn on the parent chain, a confirm on the child chain) from compiling.
/**
 * An ERC-20 token on Ethereum, on the Plasma bridge: approve, deposit, and confirm and complete a withdrawal.
 *
 * You do not create this yourself. You get one from a `PlasmaClient`:
 * `plasma.parent.erc20(tokenAddress)`, with the token's address on Ethereum.
 * Example, the whole of `examples/plasma-withdraw.ts`. Each run does one step of a
 * withdrawal; this handle is `token`, used from the second run on.
 * A run started while the earlier transaction is pending can send a second one:
 * run it again only when that transaction is mined. On the runs after the burn the
 * example reads the account's transaction count on Ethereum and sends nothing while a
 * transaction is pending there. A run without `BURN_TX_HASH` burns again. If a pending transaction is never mined, replace it
 * from the wallet that holds the key with one of the same nonce and a higher fee. The
 * whole procedure is on the Use the Plasma client page.
 *
 * {@includeCode ../../examples/plasma-withdraw.ts}
 *
 * Sending a transaction needs an adapter with a wallet or signer. Amounts are
 * `bigint` values in the token's base units.
 * @group Tokens
 */
// An interface rather than a type alias so the reference lists these methods on a page of
// their own and links the handle from PlasmaClient; it adds no members to the Pick.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PlasmaParentERC20 extends Pick<
  PlasmaERC20,
  | 'tokenAddress'
  | 'isParent'
  | 'getBalance'
  | 'getAllowance'
  | 'approve'
  | 'prepareApprove'
  | 'approveMax'
  | 'prepareApproveMax'
  | 'deposit'
  | 'prepareDeposit'
  | 'confirmWithdraw'
  | 'prepareConfirmWithdraw'
  | 'confirmWithdrawFast'
  | 'prepareConfirmWithdrawFast'
  | 'completeWithdraw'
  | 'prepareCompleteWithdraw'
  | 'getCompleteWithdrawGasLimit'
  | 'getWithdrawStatus'
> {}

/**
 * An ERC-20 token on Polygon, on the Plasma bridge: read a balance and start a withdrawal.
 *
 * You do not create this yourself. You get one from a `PlasmaClient`:
 * `plasma.child.erc20(tokenAddress)`, with the token's address on Polygon.
 * Example, the whole of `examples/plasma-withdraw.ts`. Each run does one step of a
 * withdrawal; this handle does step 1, the burn.
 * A run started while the earlier transaction is pending can send a second one:
 * run it again only when that transaction is mined. On the runs after the burn the
 * example reads the account's transaction count on Ethereum and sends nothing while a
 * transaction is pending there. A run without `BURN_TX_HASH` burns again. If a pending transaction is never mined, replace it
 * from the wallet that holds the key with one of the same nonce and a higher fee. The
 * whole procedure is on the Use the Plasma client page.
 *
 * {@includeCode ../../examples/plasma-withdraw.ts}
 *
 * Keep the hash of the burn, taken from the receipt `confirmed()` resolves
 * with: the Ethereum handle
 * ({@link PlasmaParentERC20}) needs it to confirm the withdrawal.
 * @group Tokens
 */
// An interface for the same reason as PlasmaParentERC20.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PlasmaChildERC20 extends Pick<
  PlasmaERC20,
  'tokenAddress' | 'isParent' | 'getBalance' | 'startWithdraw' | 'prepareStartWithdraw'
> {}

/**
 * One ERC-20 token on one side of the Plasma bridge, with the methods that move it between Ethereum and Polygon.
 *
 * You never create one yourself: client.parent.erc20(address) returns an
 * Ethereum handle and client.child.erc20(address) a Polygon handle. A method
 * called on the wrong chain rejects with `AllowedOnRootError` or
 * `AllowedOnChildError`. Every write has a prepare sibling that returns the
 * unsigned transaction instead of sending it.
 * @group Tokens
 * @hidden
 */
export class PlasmaERC20 {
  /** The 0x-prefixed address of this token's contract on the handle's chain. */
  readonly tokenAddress: Hex;
  /**
   * True for an Ethereum handle (from client.parent), false for a Polygon handle (from client.child).
   * @hidden
   */
  readonly isParent: boolean;
  private readonly caller: ContractCaller<typeof PlasmaChildERC20ABI>;
  /** Only on a child token that is the native-token contract. */
  private readonly nativeCaller: ContractCaller<typeof PlasmaMRC20ABI> | undefined;
  private readonly bridge: PlasmaBridgeServices;

  /**
   * Creates a token handle. Do not call it yourself; use client.parent.erc20 or client.child.erc20, which supply the configuration.
   * @param config - Supplied by the client.
   */
  constructor(config: PlasmaERC20Config) {
    this.tokenAddress = config.tokenAddress;
    this.isParent = config.isParent;
    this.bridge = config.bridge;
    const shared = {
      adapter: config.adapter,
      getAddress: () => Promise.resolve(config.tokenAddress),
      isParent: config.isParent,
      logger: config.logger,
      chainId: config.chainId
    };
    this.caller = new ContractCaller({ ...shared, abi: PlasmaChildERC20ABI });
    this.nativeCaller = isNativeBurn({
      tokenAddress: config.tokenAddress,
      isParent: config.isParent
    })
      ? new ContractCaller({ ...shared, abi: PlasmaMRC20ABI })
      : undefined;
  }

  /**
   * Reads an account's balance of this token on the handle's chain.
   *
   * Use it to check that an account holds enough: on Ethereum before a
   * deposit, on Polygon before a withdrawal. When the SDK detects a problem it rejects with a `TokenReadError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   * @param userAddress - 0x-prefixed address of the account to read.
   * @param options - Optional read overrides; only `blockTag` is used.
   * @returns The balance, in the token's base units.
   */
  async getBalance(userAddress: string, options?: ContractCallerOptions): Promise<bigint> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'getBalance',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'balanceOf'
      },
      run: () => this.caller.read('balanceOf', [userAddress], options)
    });
  }

  /**
   * Reads how much of this token the Plasma deposit contract may take from an account.
   *
   * A deposit needs this allowance to be at least the amount; raise it with
   * {@link approve}. When the SDK detects a problem it rejects with a `TokenReadError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   * @param userAddress - 0x-prefixed address of the token owner on Ethereum.
   * @param options - Optional read overrides; only `blockTag` is used.
   * @returns The allowance granted to the DepositManager contract, in the token's base units.
   */
  async getAllowance(userAddress: string, options?: ContractCallerOptions): Promise<bigint> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'getAllowance',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'allowance'
      },
      run: async () => {
        this.requireParent('getAllowance');
        const { DepositManager } = await this.bridge.getAddresses();
        return this.caller.read('allowance', [userAddress, DepositManager], options);
      }
    });
  }

  // The spender is fixed: a Plasma deposit pulls through the manager, not
  // through a predicate, so there is nothing to choose.
  /**
   * Sends an ERC-20 approval that lets the Plasma deposit contract take tokens for a deposit.
   *
   * Do this before {@link deposit}. The spender is always the DepositManager
   * contract. When the SDK detects a problem it rejects with an `ApproveError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   * @param amount - Amount in the token's base units (for an 18-decimal token, 1 token is 10n ** 18n).
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt.
   */
  async approve(amount: bigint, options: ContractCallerOptions = {}): Promise<TxResult> {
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
        const { DepositManager } = await this.bridge.getAddresses();
        return this.caller.write('approve', [DepositManager, amount], options);
      }
    });
  }

  /**
   * Builds the approve transaction without sending it, for a smart wallet, batcher or your own signer.
   * @param amount - Amount in the token's base units (for an 18-decimal token, 1 token is 10n ** 18n).
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareApprove(amount: bigint, options: ContractCallerOptions = {}): Promise<PreparedTx> {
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
        const { DepositManager } = await this.bridge.getAddresses();
        return this.caller.prepareWrite('approve', [DepositManager, amount], options);
      }
    });
  }

  /**
   * Sends an approval of the largest possible amount, so later deposits need no new approval.
   * It is {@link approve} with 2^256 - 1.
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt.
   */
  async approveMax(options: ContractCallerOptions = {}): Promise<TxResult> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'approveMax',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'approve'
      },
      run: () => this.approve(MAX_AMOUNT, options)
    });
  }

  /**
   * Builds the approveMax transaction without sending it, for a smart wallet, batcher or your own signer.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareApproveMax(options: ContractCallerOptions = {}): Promise<PreparedTx> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'prepareApproveMax',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'approve'
      },
      run: () => this.prepareApprove(MAX_AMOUNT, options)
    });
  }

  /**
   * Sends a deposit that moves this token from Ethereum to an account on Polygon.
   *
   * The Plasma deposit contract must already be approved for at least the
   * amount (see {@link approve}). When the SDK detects a problem it rejects with a `DepositError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   * @param amount - Amount in the token's base units (for an 18-decimal token, 1 token is 10n ** 18n).
   * @param userAddress - 0x-prefixed address that receives the tokens on Polygon.
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt.
   */
  async deposit(
    amount: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: {
        operation: 'deposit',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'depositERC20ForUser'
      },
      run: () => {
        this.requireParent('deposit');
        return this.bridge.depositManager.write(
          'depositERC20ForUser',
          [this.tokenAddress, userAddress, amount],
          options
        );
      }
    });
  }

  /**
   * Builds the deposit transaction without sending it, for a smart wallet, batcher or your own signer.
   * @param amount - Amount in the token's base units (for an 18-decimal token, 1 token is 10n ** 18n).
   * @param userAddress - 0x-prefixed address that receives the tokens on Polygon.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareDeposit(
    amount: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: {
        operation: 'prepareDeposit',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'depositERC20ForUser'
      },
      run: () => {
        this.requireParent('deposit');
        return this.bridge.depositManager.prepareWrite(
          'depositERC20ForUser',
          [this.tokenAddress, userAddress, amount],
          options
        );
      }
    });
  }

  /**
   * Sends a burn of this token on Polygon, the first step of a withdrawal to Ethereum.
   *
   * Keep the burn's hash, taken from the receipt `confirmed()` resolves with
   * (see {@link TxResult}): you pass it to confirmWithdraw on the
   * Ethereum handle once the burn is checkpointed, and to getWithdrawStatus.
   * When the SDK detects a problem it rejects with a `WithdrawStartError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   *
   * Leave `options.value` unset. For the Polygon native token (address
   * `0x0000000000000000000000000000000000001010`) the SDK attaches the amount
   * as the transaction's value itself; a `value` that differs from `amount`
   * is refused with `NativeBurnValueMismatchError` as the cause of the
   * `WithdrawStartError`. For any other token a non-zero `value` is refused
   * with `ChildBurnValueNotAllowedError` as the cause of the
   * `WithdrawStartError`, because the token contract would keep it. Both are
   * refused before anything is sent.
   *
   * The account that burns is the only one that can confirm the exit, from
   * the same address on Ethereum, and the bridge accepts one exit per
   * burn transaction. See {@link prepareStartWithdraw} before batching burns.
   * @param amount - Amount in the token's base units (for an 18-decimal token, 1 token is 10n ** 18n).
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`. `value` (wei) is handled as described above.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt.
   */
  async startWithdraw(amount: bigint, options: ContractCallerOptions = {}): Promise<TxResult> {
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
        assertOptionsObject({ method: 'startWithdraw', options });
        return this.nativeCaller === undefined
          ? this.caller.write('withdraw', [amount], childBurnOptions({ options }))
          : this.nativeCaller.write('withdraw', [amount], nativeBurnOptions({ amount, options }));
      }
    });
  }

  /**
   * Builds the startWithdraw burn transaction without sending it, for a smart wallet, batcher or your own signer.
   *
   * The `value` rules of {@link startWithdraw} apply.
   *
   * **Send each burn in its own transaction.** The bridge identifies an exit
   * by the burn's block and its transaction's position in that block, so it
   * accepts one exit per burn transaction: a second burn batched into the
   * same transaction can never be confirmed on Ethereum. The sender
   * must also be able to send from the same address on Ethereum,
   * because the confirm is accepted only from the account that burned.
   * @param amount - Amount in the token's base units (for an 18-decimal token, 1 token is 10n ** 18n).
   * @param options - Optional overrides; only `value` is used, under the `value` rules of {@link startWithdraw}. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Polygon.
   */
  async prepareStartWithdraw(
    amount: bigint,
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
        assertOptionsObject({ method: 'prepareStartWithdraw', options });
        return this.nativeCaller === undefined
          ? this.caller.prepareWrite('withdraw', [amount], childBurnOptions({ options }))
          : this.nativeCaller.prepareWrite(
              'withdraw',
              [amount],
              nativeBurnOptions({ amount, options })
            );
      }
    });
  }

  /**
   * Sends the Ethereum transaction that proves a Polygon burn and queues its exit, the second step of a withdrawal.
   *
   * The exit proof is built from your RPC providers. Call it once
   * getWithdrawStatus reports `'not-confirmed'` for the burn and you have not
   * confirmed it yet. Send it from the account that made the burn; the exit is
   * started only for that account. Keep the confirm's hash, taken from the
   * receipt `confirmed()` resolves with, and pass it as
   * `confirmTxHash` to getWithdrawStatus. When the SDK detects a problem it rejects with an `ExitError`, whose cause names the condition; an error from the wallet, the node or your web3 library is rethrown unchanged.
   * @param burnTxHash - 0x-prefixed hash of the mined Polygon burn transaction: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt.
   */
  async confirmWithdraw(
    burnTxHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'confirmWithdraw',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash,
        method: 'startExitWithBurntTokens',
        isFast: false
      },
      run: async () => {
        this.requireParent('confirmWithdraw');
        const payload = await this.exitPayload({ burnTxHash, isFast: false });
        return this.bridge.predicate.write('startExitWithBurntTokens', [payload], options);
      }
    });
  }

  /**
   * Builds the confirmWithdraw transaction without sending it, for a smart wallet, batcher or your own signer.
   * The exit proof is built from your RPC providers.
   * @param burnTxHash - 0x-prefixed hash of the mined Polygon burn transaction: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareConfirmWithdraw(
    burnTxHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareConfirmWithdraw',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash,
        method: 'startExitWithBurntTokens',
        isFast: false
      },
      run: async () => {
        this.requireParent('confirmWithdraw');
        const payload = await this.exitPayload({ burnTxHash, isFast: false });
        return this.bridge.predicate.prepareWrite('startExitWithBurntTokens', [payload], options);
      }
    });
  }

  /**
   * Sends the same confirm as confirmWithdraw, but gets the exit proof from the proof-generation API.
   *
   * Use it to avoid building the proof from your own RPC providers. It
   * rejects with an `ExitError` whose cause is `ProofApiNotSetError` when the
   * client was created without a `proofGenerationApiUrl`; if the API is set and then fails, the proof is
   * built from RPC instead. Send it from the account that made the burn; the
   * exit is started only for that account.
   * @param burnTxHash - 0x-prefixed hash of the mined Polygon burn transaction: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt.
   */
  async confirmWithdrawFast(
    burnTxHash: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'confirmWithdrawFast',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash,
        method: 'startExitWithBurntTokens',
        isFast: true
      },
      run: async () => {
        this.requireParent('confirmWithdrawFast');
        const payload = await this.exitPayload({ burnTxHash, isFast: true });
        return this.bridge.predicate.write('startExitWithBurntTokens', [payload], options);
      }
    });
  }

  /**
   * Builds the confirmWithdrawFast transaction without sending it, for a smart wallet, batcher or your own signer.
   * The exit proof comes from the proof-generation API.
   * @param burnTxHash - 0x-prefixed hash of the mined Polygon burn transaction: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options - Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareConfirmWithdrawFast(
    burnTxHash: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareConfirmWithdrawFast',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash,
        method: 'startExitWithBurntTokens',
        isFast: true
      },
      run: async () => {
        this.requireParent('confirmWithdrawFast');
        const payload = await this.exitPayload({ burnTxHash, isFast: true });
        return this.bridge.predicate.prepareWrite('startExitWithBurntTokens', [payload], options);
      }
    });
  }

  /**
   * Sends the Ethereum transaction that processes the queued exits for this token, the last step of a withdrawal.
   *
   * Call it once getWithdrawStatus reports `'ready-to-process'`. It processes
   * this token's whole exit queue: every exit whose waiting period has ended,
   * yours included. A Polygon native-token burn queues under the
   * MATIC token even though it pays out POL, so a handle for the POL token
   * processes the MATIC queue; any other token processes its own. Gas, and
   * the `ExitError` caused by `ExitQueueEmptyError` when nothing is queued,
   * are as for {@link PlasmaClient.processExits}.
   *
   * A mined call that succeeds can still have left due exits in the queue,
   * yours included, when it ran short of gas. `confirmed()` resolves with the
   * receipt and `exits`, which lists what the withdraw manager logged: the exits
   * it processed (`exits.processed`) and the gas stops it reported
   * (`exits.stops`). An empty `exits.stops` means no stop was read from the logs
   * (a withdraw manager log that cannot be read empties both lists), and the
   * Ethereum mainnet contract logs none until it is upgraded. Read
   * `getWithdrawStatus` to see whether your own exit was processed. Processed is
   * not paid: the contract records an exit as processed even when its payout
   * failed.
   * @param options - Optional transaction overrides, such as `from`, `gasLimit` (gas units), `maxFeePerGas` and `maxPriorityFeePerGas` (wei) and `nonce`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which waits for the receipt and resolves with it and `exits`.
   */
  async completeWithdraw(options: ContractCallerOptions = {}): Promise<ProcessExitsTxResult> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdraw',
        mode: 'write',
        tokenAddress: this.tokenAddress
      },
      run: async () => {
        this.requireParent('completeWithdraw');
        assertOptionsObject({ method: 'completeWithdraw', options });
        return this.bridge.withdrawManager.processExits(
          { tokens: [await this.queueToken()] },
          options
        );
      }
    });
  }

  /**
   * Builds the completeWithdraw transaction without sending it, for a smart wallet, batcher or your own signer.
   *
   * **The sender MUST set the transaction's gas limit to at least
   * {@link getCompleteWithdrawGasLimit}.** The result carries no gas, and a
   * smart wallet, batcher or bundler that sizes the transaction itself uses
   * the node's estimate, which is the gas the run used. The contract's exit
   * loop needs more than that at its start and stops silently, without
   * reverting, when it has less, so a transaction sized by the estimate alone
   * succeeds and processes nothing.
   * @param options - Optional overrides; only `value` and `gasLimit` are used. A `gasLimit` below the least limit the SDK accepts is refused, and it is not part of the transaction returned; `from` and the other fields are ignored.
   * @returns The unsigned transaction `{ to, data, value? }` to send on Ethereum.
   */
  async prepareCompleteWithdraw(options: ContractCallerOptions = {}): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdraw',
        mode: 'prepare',
        tokenAddress: this.tokenAddress
      },
      run: async () => {
        this.requireParent('completeWithdraw');
        assertOptionsObject({ method: 'prepareCompleteWithdraw', options });
        return this.bridge.withdrawManager.prepareProcessExits(
          { tokens: [await this.queueToken()] },
          options
        );
      }
    });
  }

  // The value is computed by the same code the write runs, so the two agree.
  /**
   * Returns the gas limit to set on a completeWithdraw transaction that you send yourself.
   *
   * It is the limit {@link completeWithdraw} uses when you pass no `gasLimit`:
   * when the contract declares `PROCESS_EXIT_GAS_LIMIT`, the larger of that
   * value plus 300,000 (plus 350,000 gas for each exit in this token's queue
   * after the first) and the node's estimate plus 350,000 gas for every exit
   * in the queue (1,100,000 for one exit at an 800,000 gate); when it does
   * not, the node's estimate plus 350,000 gas for every exit in the queue. Never more
   * than 16,000,000. Use it as the gas limit of a
   * transaction you send from {@link prepareCompleteWithdraw}. A POL handle
   * reads the MATIC queue, as `completeWithdraw` does.
   *
   * **The sender MUST set at least this value.** The contract pays out exits
   * one after another and stops, without reverting, once the gas left falls
   * to a threshold the contract sets (`PROCESS_EXIT_GAS_LIMIT`, or
   * `ON_FINALIZE_GAS_LIMIT`, 300,000 gas, on a contract without it). A wallet's own estimate is the gas the run used,
   * not the gas left the loop needs when it starts, so a transaction sized by
   * that estimate alone succeeds and processes nothing.
   *
   * Rejects with an `ExitError` whose cause is `ExitQueueEmptyError`, as
   * `completeWithdraw` does, when nothing is queued. A failure from your
   * library, wallet or RPC reaches you unchanged.
   * @param options - Optional overrides; only `from` and `value` are used, for the gas estimate. `from` is the 0x-prefixed sender to estimate as; the viem adapter needs it when it has no account.
   * @returns The gas limit, in gas units.
   */
  async getCompleteWithdrawGasLimit(options: ContractCallerOptions = {}): Promise<bigint> {
    return withOperation({
      error: ExitError,
      info: {
        operation: 'getCompleteWithdrawGasLimit',
        mode: 'read',
        tokenAddress: this.tokenAddress
      },
      run: async () => {
        this.requireParent('getCompleteWithdrawGasLimit');
        assertOptionsObject({ method: 'getCompleteWithdrawGasLimit', options });
        return this.bridge.withdrawManager.getProcessExitsGasLimit(
          { tokens: [await this.queueToken()] },
          options
        );
      }
    });
  }

  /**
   * Reads how far a Plasma withdrawal has got, from its Polygon burn to the final payout on Ethereum.
   *
   * The answer is `{ exited: true }` or `{ exited: false, reason }`; poll it to
   * know when to confirm and when to complete. Pass the mined confirm transaction's
   * hash (`transactionHash` of the receipt from `confirmWithdraw(…).confirmed()`)
   * as `confirmTxHash`: without it a checkpointed burn reads
   * `'not-confirmed'`, because an exit can only be found from its confirm transaction, even
   * when the exit was already processed; that answer cannot tell 'never
   * confirmed' from 'confirmed, hash not supplied'. If you lost the hash, do
   * not call `confirmWithdraw` again (a new confirm for an exit that already
   * exists is refused by the contract): find the confirm transaction and
   * pass its hash.
   * `{ exited: true }` means the exit was processed (its exit token is gone),
   * not that the payout succeeded in full.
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
   * @param params - The burn's transaction hash, and the confirm's transaction hash when you have it; see {@link PlasmaWithdrawStatusParams}.
   * @returns Where the withdrawal stands; see {@link PlasmaWithdrawStatus}.
   */
  async getWithdrawStatus(params: PlasmaWithdrawStatusParams): Promise<PlasmaWithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: {
        operation: 'getWithdrawStatus',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        burnTxHash: params.burnTxHash
      },
      run: () => {
        this.requireParent('getWithdrawStatus');
        return this.bridge.readStatus(params);
      }
    });
  }

  // --- internals ---------------------------------------------------------

  private exitPayload({
    burnTxHash,
    isFast
  }: {
    burnTxHash: string;
    isFast: boolean;
  }): Promise<string> {
    return this.bridge.exitProof.buildExitPayload(
      burnTxHash,
      PlasmaEventSignature.Erc20Withdraw,
      isFast
    );
  }

  /** The token whose exit queue holds this token's exits. */
  private async queueToken(): Promise<Hex> {
    const { MaticToken, PolToken } = await this.bridge.getAddresses();
    return this.tokenAddress.toLowerCase() === PolToken.toLowerCase()
      ? MaticToken
      : this.tokenAddress;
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
        info: { action, isParent: this.isParent, tokenAddress: this.tokenAddress }
      });
    }
  }
}

const isNativeBurn = ({
  tokenAddress,
  isParent
}: {
  tokenAddress: Hex;
  isParent: boolean;
}): boolean => !isParent && tokenAddress.toLowerCase() === NATIVE_TOKEN_CONTRACT;

/**
 * Options for a native-token burn: `value` defaults to `amount`, because the
 * contract's `withdraw` requires exactly that value attached. A value that
 * differs would revert on chain, so it is refused here, before any call.
 */
const nativeBurnOptions = ({
  amount,
  options
}: {
  amount: bigint;
  options: ContractCallerOptions;
}): ContractCallerOptions => {
  const { value } = options;
  if (value === undefined) return { ...options, value: amount };
  if (value !== amount) {
    throw new NativeBurnValueMismatchError(
      `options.value ${value.toString()} differs from the burn amount ${amount.toString()}: a native-token burn must attach exactly its amount. Omit value and the SDK attaches it.`,
      { info: { amount, value } }
    );
  }
  return options;
};

/**
 * Options for a non-native child-token burn. The token's `withdraw` is payable
 * and keeps any value sent with it, so a non-zero value would be lost to the
 * token contract; it is refused here, before any call.
 */
const childBurnOptions = ({
  options
}: {
  options: ContractCallerOptions;
}): ContractCallerOptions => {
  const { value } = options;
  // A plain-JavaScript caller can pass the number 0; it attaches nothing, so it
  // is as harmless as 0n. Other numbers are not converted: BigInt throws on a
  // fraction, and a non-zero value is refused either way.
  const isNonZero = typeof value === 'number' ? value !== 0 : value !== 0n;
  if (value !== undefined && isNonZero) {
    throw new ChildBurnValueNotAllowedError(
      `options.value ${value.toString()} was passed with a burn of a non-native child token: its withdraw keeps any value sent with it, so the value would be lost. Omit value.`,
      { info: { value } }
    );
  }
  return options;
};
