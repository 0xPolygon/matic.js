/**
 * `ERC20` — typed wrapper around the bridge's child-chain ERC-20
 * surface plus the deposit/withdraw flows on the parent chain.
 *
 * The class composes (rather than inherits) `ContractCaller` and the
 * `POSBridgeHelpers` / `RootChainManager` services. The legacy
 * `BaseToken → POSToken → ERC20` chain is gone; every cross-chain
 * helper that used to live on the base classes is now reached via
 * an injected dependency.
 *
 * # Method signatures use `bigint` for amounts
 *
 * The legacy SDK accepted `string | number | BN | BaseBigNumber` and
 * threaded everything through a `Converter` that rejected "non-numeric"
 * values at runtime. The new surface speaks native `bigint` directly —
 * if a consumer has a `BigNumber` (ethers v5) or hex string, they
 * convert at the boundary, not inside the SDK.
 */

import type { Adapter, Hex, PreparedTx, TxResult } from '../adapter.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { POSBridgeHelpers } from '../internal/pos-bridge-helpers.js';
import type { Logger } from '../logger.js';
import type { GasSwapper } from './gas_swapper.js';
import type { RootChainManager } from './root_chain_manager.js';
import type { WithdrawStatus } from './withdraw-status.js';

import { ChildERC20ABI } from '../abi/ChildERC20.js';
import { MAX_AMOUNT, LogEventSignature } from '../constant.js';
import {
  AllowedOnChildError,
  AllowedOnRootError,
  ApproveError,
  ContractNotAvailableOnNetworkError,
  DepositError,
  ExitError,
  BridgeStatusError,
  NullSpenderAddressError,
  OnlyAllowedOnMainnetError,
  TokenReadError,
  TransferError,
  WithdrawStartError,
  withOperation
} from '../errors.js';
import { assertOptionsObject, ContractCaller } from '../internal/contract-caller.js';

export interface ERC20Config {
  /** Token contract address. */
  tokenAddress: Hex;
  /** `true` if the address is on the parent chain (Ethereum); `false` if on Polygon. */
  isParent: boolean;
  /**
   * Adapter for the chain where this token lives — parent OR child,
   * matching `isParent`. Read/write/estimate flow through here.
   */
  adapter: Adapter;
  /** Cross-chain bridge primitives. Required for exit / withdrawal. */
  bridge: POSBridgeHelpers;
  /** Parent-chain `RootChainManager` handle. Required for deposit / exit. */
  rootChainManager: RootChainManager;
  /** Optional GasSwapper handle for the `*WithGas` deposit variants. */
  gasSwapper?: GasSwapper;
  /**
   * Adapter for the parent chain. Used by `deposit` / `depositWithGas`
   * to call `encodeParameters`-style ABI encoding for the deposit-data
   * payload. May coincide with `adapter` when `isParent === true`.
   */
  parentAdapter: Adapter;
  /**
   * `encodeParameters` hook: ABI-encode `params` against `types`.
   */
  encodeParameters: (params: readonly unknown[], types: readonly string[]) => string;
  logger: Logger;
  defaultFrom?: Hex;
  /** Pinned id of the chain this contract is on; see `ContractCallerConfig.chainId`. */
  chainId?: number;
}

// Public deposit shape (see MIGRATION.md):
//   erc20.deposit(amount, userAddress, options)
//   erc20.depositWithGas(amount, userAddress, swapEthAmount, swapCallData, options)
//   posClient.depositEther(amount, userAddress, options)
//   posClient.depositEtherWithGas(amount, userAddress, swapEthAmount, swapCallData, options)
//
// The legacy SDK exposed `_depositEther` / `_depositEtherWithGas` on
// every ERC20 instance — vestigial, since they didn't read any ERC20
// state and the receiver-token concept doesn't apply to native ETH.
// 4.0 hoists ETH deposits to the top-level `POSClient` where they
// belong; ERC20 only owns ERC20-specific deposit shapes.

/**
 * An ERC-20 token on one side of the PoS bridge: approve, deposit, withdraw, read balances.
 *
 * You do not create this yourself. You get one from a `POSClient`:
 * `pos.parent.erc20(tokenAddress)` for the token on Ethereum and
 * `pos.child.erc20(tokenAddress)` for the same token on Polygon, each with the
 * token's address on that chain. Example, the whole of
 * `examples/token-handles.ts`, which gets a handle on each chain and reads through it:
 *
 * {@includeCode ../../examples/token-handles.ts}
 *
 * To deposit, call `approve` then `deposit` on the Ethereum handle. To withdraw,
 * call `startWithdraw` on the Polygon handle, wait for the checkpoint, then
 * `completeWithdraw` on the Ethereum handle. Sending a transaction needs an
 * adapter with a wallet or signer. Amounts are `bigint` values in the token's
 * base units, with no decimals applied.
 * @group Tokens
 */
export class ERC20 {
  private readonly caller: ContractCaller<typeof ChildERC20ABI>;
  /**
   * The token contract address this handle was created with.
   *
   * It is the token's address on Ethereum for a `pos.parent` handle and on
   * Polygon for a `pos.child` handle.
   */
  readonly tokenAddress: Hex;
  /**
   * True when this handle is for the token on Ethereum, false when it is for the token on Polygon.
   *
   * Handles from `pos.parent` have it set, handles from `pos.child` do not.
   * It decides which bridge methods the handle allows.
   * @hidden
   */
  readonly isParent: boolean;
  private readonly bridge: POSBridgeHelpers;
  private readonly rootChainManager: RootChainManager;
  private readonly gasSwapper: GasSwapper | undefined;
  private readonly parentAdapter: Adapter;
  private readonly encodeParameters: (
    params: readonly unknown[],
    types: readonly string[]
  ) => string;

  constructor(config: ERC20Config) {
    this.tokenAddress = config.tokenAddress;
    this.isParent = config.isParent;
    this.bridge = config.bridge;
    this.rootChainManager = config.rootChainManager;
    this.gasSwapper = config.gasSwapper;
    this.parentAdapter = config.parentAdapter;
    this.encodeParameters = config.encodeParameters;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: () => Promise.resolve(config.tokenAddress),
      abi: ChildERC20ABI,
      isParent: config.isParent,
      logger: config.logger,
      defaultFrom: config.defaultFrom,
      chainId: config.chainId
    });
  }

  /**
   * Reads how much of this token an address holds on the handle's chain.
   *
   * Use it to check funds before a deposit, a withdrawal or a transfer.
   * @param userAddress Address whose balance to read, 0x-prefixed.
   * @param options Optional read overrides; only `blockTag` is used.
   * @returns The balance in the token's base units.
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

  // When `spender` is omitted the allowance is read against the bridge's
  // predicate contract — the legacy default and what every standard deposit
  // flow uses.
  /**
   * Reads how much of this token a spender may move on behalf of an address.
   *
   * On an Ethereum handle the spender defaults to the bridge's predicate for
   * this token, so the answer tells you whether `approve` is needed before
   * `deposit`. On a Polygon handle there is no default and
   * `options.spenderAddress` is required.
   * @param userAddress Address of the token owner, 0x-prefixed.
   * @param options Optional `spenderAddress` (0x-prefixed) to read the allowance for, plus read overrides, of which only `blockTag` is used.
   * @returns The allowance in the token's base units.
   */
  async getAllowance(
    userAddress: string,
    options: ContractCallerOptions & { spenderAddress?: string } = {}
  ): Promise<bigint> {
    return withOperation({
      error: TokenReadError,
      info: {
        operation: 'getAllowance',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        method: 'allowance'
      },
      run: async () => {
        // Inside `run` so a non-object option rejects as this operation's
        // error instead of escaping as a bare condition.
        assertOptionsObject({ method: 'getAllowance', options });
        if (options.spenderAddress === undefined && !this.isParent) {
          // Same guard as `approve`: on the child chain there is no bridge
          // predicate to default the spender to, and falling through to the
          // predicate lookup produces a misleading InvalidTokenTypeError.
          throw new NullSpenderAddressError(
            'spenderAddress is required when calling getAllowance on a child-chain token',
            { info: { tokenAddress: this.tokenAddress } }
          );
        }
        const spender =
          options.spenderAddress ?? (await this.bridge.getPredicateAddress(this.tokenAddress));
        return this.caller.read('allowance', [userAddress, spender], options);
      }
    });
  }

  /**
   * Approves a spender to move an amount of this token for the sending account.
   *
   * On an Ethereum handle the spender defaults to the bridge's predicate for
   * this token, which is the approval `deposit` needs, so call it before
   * depositing. On a Polygon handle you must pass `options.spenderAddress`.
   *
   * Example, the whole of `examples/tx-options.ts`:
   *
   * {@includeCode ../../examples/tx-options.ts}
   * @param amount Amount to approve, in the token's base units.
   * @param options Optional `spenderAddress` (0x-prefixed) to approve instead of the bridge predicate, plus per-call overrides; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async approve(
    amount: bigint,
    options: ContractCallerOptions & { spenderAddress?: string } = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'approve',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'approve'
      },
      run: async () => {
        assertOptionsObject({ method: 'approve', options });
        if (options.spenderAddress === undefined && !this.isParent) {
          throw new NullSpenderAddressError(
            'spenderAddress is required when calling approve on a child-chain token',
            { info: { tokenAddress: this.tokenAddress } }
          );
        }
        const spender =
          options.spenderAddress ?? (await this.bridge.getPredicateAddress(this.tokenAddress));
        return this.caller.write('approve', [spender, amount], options);
      }
    });
  }

  /**
   * Builds the same transaction as approve, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `approve` and applies the same checks.
   * @param amount Amount to approve, in the token's base units.
   * @param options Optional `spenderAddress` (0x-prefixed) to approve instead of the bridge predicate; of the other overrides only `value` is used: `from` and the rest are ignored, because the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareApprove(
    amount: bigint,
    options: ContractCallerOptions & { spenderAddress?: string } = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ApproveError,
      info: {
        operation: 'prepareApprove',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'approve'
      },
      run: async () => {
        assertOptionsObject({ method: 'prepareApprove', options });
        if (options.spenderAddress === undefined && !this.isParent) {
          throw new NullSpenderAddressError(
            'spenderAddress is required when calling approve on a child-chain token',
            { info: { tokenAddress: this.tokenAddress } }
          );
        }
        const spender =
          options.spenderAddress ?? (await this.bridge.getPredicateAddress(this.tokenAddress));
        return this.caller.prepareWrite('approve', [spender, amount], options);
      }
    });
  }

  /**
   * Approves the bridge's predicate, or another spender, to move an unlimited amount of this token.
   *
   * It is `approve` with the largest possible amount (2^256 - 1), so later
   * deposits of this token need no further approval.
   * @param options Optional `spenderAddress` (0x-prefixed) to approve instead of the bridge predicate, plus per-call overrides; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async approveMax(
    options: ContractCallerOptions & { spenderAddress?: string } = {}
  ): Promise<TxResult> {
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
   * Builds the same transaction as approveMax, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `approveMax` and applies the same checks.
   * @param options Optional `spenderAddress` (0x-prefixed) to approve instead of the bridge predicate; of the other overrides only `value` is used: `from` and the rest are ignored, because the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareApproveMax(
    options: ContractCallerOptions & { spenderAddress?: string } = {}
  ): Promise<PreparedTx> {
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
   * Deposits an amount of this token from Ethereum to an address on Polygon.
   *
   * Only works on an Ethereum handle (`pos.parent.erc20`); on a Polygon handle
   * it rejects. Approve the bridge first with `approve` or `approveMax`. The
   * tokens arrive on Polygon once the deposit is synced. To follow it, pass
   * `transactionHash` of the receipt that `confirmed()` resolves with to
   * `pos.getDepositStatus`.
   *
   * Example, the whole of `examples/erc20-deposit.ts`:
   *
   * {@includeCode ../../examples/erc20-deposit.ts}
   *
   * @param amount Amount to deposit, in the token's base units.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The deposit transaction on Ethereum: await `confirmed()` for the receipt, and pass the receipt's `transactionHash` to `pos.getDepositStatus` (see {@link TxResult} for why not `hash`).
   */
  async deposit(
    amount: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'deposit', mode: 'write', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('deposit');
        const amountInABI = this.encodeParameters([amount], ['uint256']);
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
   *
   * Example, the whole of `examples/prepare-and-send.ts`:
   *
   * {@includeCode ../../examples/prepare-and-send.ts}
   * @param amount Amount to deposit, in the token's base units.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDeposit(
    amount: bigint,
    userAddress: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDeposit', mode: 'prepare', tokenAddress: this.tokenAddress },
      run: () => {
        this.requireParent('deposit');
        const amountInABI = this.encodeParameters([amount], ['uint256']);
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
   * Deposits this token to Polygon and, in the same transaction, sends ETH to the GasSwapper contract for a swap.
   *
   * Use it instead of `deposit` when the deposit should carry an ETH swap
   * with it, described by `swapCallData`. The transaction goes through the
   * bridge's GasSwapper contract, so it only works on an Ethereum handle on
   * mainnet, where that contract is deployed; elsewhere it rejects.
   * @param amount Amount of the token to deposit, in its base units.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param swapEthAmount ETH to send with the transaction for the swap, in wei.
   * @param swapCallData 0x-prefixed calldata for the swap that the GasSwapper contract runs, usually from an off-chain swap quoter.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`. `value` is always set to `swapEthAmount`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async depositWithGas(
    amount: bigint,
    userAddress: string,
    swapEthAmount: bigint,
    swapCallData: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'depositWithGas', mode: 'write', tokenAddress: this.tokenAddress },
      run: async () => {
        this.requireParent('depositWithGas');
        const swapper = this.requireGasSwapper('depositWithGas');
        const chainId = await this.parentAdapter.getChainId();
        if (chainId !== 1) {
          throw new OnlyAllowedOnMainnetError(
            'depositWithGas is only allowed on Ethereum mainnet',
            { info: { chainId } }
          );
        }
        const amountInABI = this.encodeParameters([amount], ['uint256']);
        return swapper.depositWithGas(this.tokenAddress, amountInABI, userAddress, swapCallData, {
          ...options,
          value: swapEthAmount
        });
      }
    });
  }

  /**
   * Builds the same transaction as depositWithGas, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `depositWithGas` and applies the same checks. The ETH for the swap is in `value`.
   * @param amount Amount of the token to deposit, in its base units.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param swapEthAmount ETH to send with the transaction for the swap, in wei.
   * @param swapCallData 0x-prefixed calldata for the swap that the GasSwapper contract runs, usually from an off-chain swap quoter.
   * @param options Optional overrides; none is used: `value` is always set to `swapEthAmount`, and the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDepositWithGas(
    amount: bigint,
    userAddress: string,
    swapEthAmount: bigint,
    swapCallData: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: {
        operation: 'prepareDepositWithGas',
        mode: 'prepare',
        tokenAddress: this.tokenAddress
      },
      run: async () => {
        this.requireParent('depositWithGas');
        const swapper = this.requireGasSwapper('depositWithGas');
        const chainId = await this.parentAdapter.getChainId();
        if (chainId !== 1) {
          throw new OnlyAllowedOnMainnetError(
            'depositWithGas is only allowed on Ethereum mainnet',
            { info: { chainId } }
          );
        }
        const amountInABI = this.encodeParameters([amount], ['uint256']);
        return swapper.prepareDepositWithGas(
          this.tokenAddress,
          amountInABI,
          userAddress,
          swapCallData,
          { ...options, value: swapEthAmount }
        );
      }
    });
  }

  /**
   * Burns an amount of this token on Polygon, the first step of withdrawing it to Ethereum.
   *
   * Only works on a Polygon handle (`pos.child.erc20`). Keep the burn's
   * hash, taken from the receipt `confirmed()` resolves with (see
   * {@link TxResult}): once the burn is checkpointed (poll `getWithdrawExitStatus`), pass
   * it to `completeWithdraw` on the Ethereum handle for the same token.
   *
   * Example, the whole of `examples/erc20-withdraw.ts`:
   *
   * {@includeCode ../../examples/erc20-withdraw.ts}
   *
   * @param amount Amount to burn, in the token's base units.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The burn transaction on Polygon: await `confirmed()` for the receipt; every later withdrawal step takes the receipt's `transactionHash` (see {@link TxResult} for why not `hash`).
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
        return this.caller.write('withdraw', [amount], options);
      }
    });
  }

  /**
   * Builds the same transaction as startWithdraw, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `startWithdraw` and applies the same checks.
   * @param amount Amount to burn, in the token's base units.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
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
        return this.caller.prepareWrite('withdraw', [amount], options);
      }
    });
  }

  /**
   * Completes a withdrawal on Ethereum by submitting the exit proof for a burn made on Polygon.
   *
   * Only works on an Ethereum handle, and only once the burn is checkpointed;
   * check with `getWithdrawExitStatus` first. By default the SDK builds the
   * proof itself from Ethereum and Polygon RPC. With `options.isFast` set to
   * `true` it fetches the proof from the proof generation API set as
   * `proofGenerationApiUrl` in `POSClient.init`: it rejects if no URL is set,
   * and builds the proof itself if the API call fails.
   *
   * The example under `startWithdraw` shows this call as its step 3. To
   * complete a withdrawal in a later run, from the saved hash of its burn, the
   * whole of `examples/withdraw-complete.ts`.
   * Run it again only when the transaction it sent is mined: a run that starts
   * while that transaction is pending can send a second one. Before it sends
   * the exit, the example reads the account's transaction count on Ethereum and
   * sends nothing while the node reports a pending transaction there, which
   * stops a second send only when that node knows the pending transaction. If
   * the pending transaction is never mined, replace it with a transaction of
   * the same nonce and a higher fee, or cancel it the same way, from the wallet
   * that holds the key, and run again when that one is mined. Do not send a
   * second exit for the same burn. When the SDK's gas estimate for an exit
   * fails because the contract refuses the call, nothing is sent and the error
   * is your library's own, not an SDK error: with viem a
   * `ContractFunctionExecutionError` whose chain holds an
   * `EstimateGasExecutionError`.
   *
   * {@includeCode ../../examples/withdraw-complete.ts}
   *
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional `isFast` (see above) and `burnEventSignature`, the topic of the burn log to prove (defaults to `LogEventSignature.Erc20Transfer`), plus per-call overrides; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdraw(
    burnTransactionHash: string,
    options: ContractCallerOptions & { burnEventSignature?: string; isFast?: boolean } = {}
  ): Promise<TxResult> {
    const isFast = options.isFast ?? false;
    return withOperation({
      error: ExitError,
      info: {
        operation: 'completeWithdraw',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast
      },
      run: async () => {
        this.requireParent('completeWithdraw');
        const eventSignature = options.burnEventSignature ?? LogEventSignature.Erc20Transfer;
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          eventSignature,
          isFast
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
   * @param options Optional `isFast` and `burnEventSignature`, as for `completeWithdraw`; of the other overrides only `value` is used: `from` and the rest are ignored, because the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdraw(
    burnTransactionHash: string,
    options: ContractCallerOptions & { burnEventSignature?: string; isFast?: boolean } = {}
  ): Promise<PreparedTx> {
    const isFast = options.isFast ?? false;
    return withOperation({
      error: ExitError,
      info: {
        operation: 'prepareCompleteWithdraw',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        burnTxHash: burnTransactionHash,
        isFast
      },
      run: async () => {
        this.requireParent('completeWithdraw');
        const eventSignature = options.burnEventSignature ?? LogEventSignature.Erc20Transfer;
        const payload = await this.bridge.buildExitPayload(
          burnTransactionHash,
          eventSignature,
          isFast
        );
        return this.rootChainManager.prepareExit(payload, options);
      }
    });
  }

  /**
   * Completes a withdrawal on Ethereum using an exit proof fetched from the proof generation API.
   *
   * It is `completeWithdraw` with `isFast: true`, and it requires
   * `proofGenerationApiUrl` in `POSClient.init`. Use it to skip building the
   * proof from RPC; if the API call fails, the SDK builds the proof itself.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional `burnEventSignature`, the topic of the burn log to prove (defaults to `LogEventSignature.Erc20Transfer`), plus per-call overrides; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async completeWithdrawFast(
    burnTransactionHash: string,
    options: ContractCallerOptions & { burnEventSignature?: string } = {}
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
      run: () => this.completeWithdraw(burnTransactionHash, { ...options, isFast: true })
    });
  }

  /**
   * Builds the same transaction as completeWithdrawFast, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `completeWithdrawFast` and applies the same checks.
   * @param burnTransactionHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @param options Optional `burnEventSignature`, as for `completeWithdrawFast`; of the other overrides only `value` is used: `from` and the rest are ignored, because the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareCompleteWithdrawFast(
    burnTransactionHash: string,
    options: ContractCallerOptions & { burnEventSignature?: string } = {}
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
      run: () => this.prepareCompleteWithdraw(burnTransactionHash, { ...options, isFast: true })
    });
  }

  /**
   * Reports where a withdrawal of this token stands: not yet checkpointed, ready to complete, or completed.
   *
   * Works on either handle. Poll it after `startWithdraw` to know when to call
   * `completeWithdraw`.
   *
   * A burn that was mined and reverted burned nothing, and this method does
   * not answer for it: it rejects with a `BridgeStatusError` whose cause is
   * `LogNotFoundInReceiptError`. Look at the transaction's status in a block
   * explorer, and send a new burn only if it reverted.
   * @param burnTxHash Hash of the mined burn transaction on Polygon, 0x-prefixed: `transactionHash` of the receipt from `startWithdraw(…).confirmed()`.
   * @returns A `WithdrawStatus`: `{ exited: true }`, or `{ exited: false, reason }` saying what to wait for.
   */
  async getWithdrawExitStatus(burnTxHash: string): Promise<WithdrawStatus> {
    return withOperation({
      error: BridgeStatusError,
      info: {
        operation: 'getWithdrawExitStatus',
        mode: 'read',
        tokenAddress: this.tokenAddress,
        burnTxHash
      },
      run: () => this.bridge.getWithdrawStatus(burnTxHash, LogEventSignature.Erc20Transfer)
    });
  }

  /**
   * Sends an amount of this token to another address on the handle's own chain.
   *
   * It is the token's own ERC-20 `transfer`; it does not cross the bridge.
   * Works on both Ethereum and Polygon handles.
   * @param amount Amount to send, in the token's base units.
   * @param to Recipient address, 0x-prefixed.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The sent transaction: its `hash`, and `confirmed()`, which resolves with the receipt once it is mined.
   */
  async transfer(
    amount: bigint,
    to: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: TransferError,
      info: {
        operation: 'transfer',
        mode: 'write',
        tokenAddress: this.tokenAddress,
        method: 'transfer'
      },
      run: () => this.caller.write('transfer', [to, amount], options)
    });
  }

  /**
   * Builds the same transaction as transfer, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `transfer` and applies the same checks.
   * @param amount Amount to send, in the token's base units.
   * @param to Recipient address, 0x-prefixed.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareTransfer(
    amount: bigint,
    to: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: TransferError,
      info: {
        operation: 'prepareTransfer',
        mode: 'prepare',
        tokenAddress: this.tokenAddress,
        method: 'transfer'
      },
      run: () => this.caller.prepareWrite('transfer', [to, amount], options)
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

  private requireGasSwapper(action: string): GasSwapper {
    const swapper = this.gasSwapper;
    if (swapper === undefined) {
      // Log-once: the consumer's outermost boundary logs the thrown
      // error. Logging here too would double-report the same failure.
      throw new ContractNotAvailableOnNetworkError(
        `${action} requires a GasSwapper, which is not deployed/configured on this network`,
        { info: { action } }
      );
    }
    return swapper;
  }
}
