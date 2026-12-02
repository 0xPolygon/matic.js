/**
 * `RootChainManager` — typed wrapper around the parent-chain
 * `RootChainManager` contract.
 *
 * This is the entry-point for every cross-chain operation: deposits
 * (every variant of `depositFor`), the global `exit` call, and the
 * `processedExits` map readback. The class composes a single
 * `ContractCaller`; the corresponding contract address is fetched via
 * `getAddress` so address-index TTL refreshes are honoured.
 */

import type { Hex, Adapter, PreparedTx, TxResult } from '../adapter.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { Logger } from '../logger.js';

import { RootChainManagerABI } from '../abi/RootChainManager.js';
import { DepositError, ExitError, BridgeStatusError, withOperation } from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';

interface RootChainManagerWiring {
  adapter: Adapter;
  getAddress: () => Promise<Hex>;
  logger: Logger;
  defaultFrom?: Hex;
  /** Pinned id of the chain this contract is on; see `ContractCallerConfig.chainId`. */
  chainId?: number;
}

/**
 * Either the fields the handle builds its own caller from, or a caller built
 * elsewhere. The client builds it once and hands the same object to the bridge
 * helpers, which is how they share it without the handle exposing it.
 */
export type RootChainManagerConfig =
  | RootChainManagerWiring
  | { caller: ContractCaller<typeof RootChainManagerABI> };

/**
 * Advanced: the bridge contract on Ethereum that takes every deposit and every withdrawal proof.
 *
 * You do not create this yourself. You get it from `pos.rootChainManager`,
 * where `pos` is a `POSClient`. Most readers never need it: the token handles
 * call it for you. Use it only to submit a withdrawal proof you built yourself
 * with `pos.buildExitPayload`, or to deposit with data you encoded yourself.
 * Example, the whole of `examples/advanced-exit.ts`:
 *
 * {@includeCode ../../examples/advanced-exit.ts}
 * @group Advanced
 */
export class RootChainManager {
  private readonly caller: ContractCaller<typeof RootChainManagerABI>;

  constructor(config: RootChainManagerConfig) {
    if ('caller' in config) {
      const { caller } = config;
      this.caller = caller;
    } else {
      this.caller = new ContractCaller({
        adapter: config.adapter,
        getAddress: config.getAddress,
        abi: RootChainManagerABI,
        isParent: true,
        logger: config.logger,
        defaultFrom: config.defaultFrom,
        chainId: config.chainId
      });
    }
  }

  /**
   * Deposits a token from Ethereum to an address on Polygon, with deposit data you encode yourself.
   *
   * The token must already be approved
   * for its bridge predicate. Prefer `deposit` on a token handle, which
   * encodes the data for you.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param tokenAddress Address of the token contract on Ethereum, 0x-prefixed.
   * @param depositData ABI-encoded hex deposit data: the amount (`uint256`) for ERC-20, the token id (`uint256`) or ids (`uint256[]`) for ERC-721, and `(uint256[] ids, uint256[] amounts, bytes data)` for ERC-1155.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The deposit transaction on Ethereum: await `confirmed()` for the receipt, and pass the receipt's `transactionHash` to `pos.getDepositStatus` (see {@link TxResult} for why not `hash`).
   */
  async deposit(
    userAddress: string,
    tokenAddress: string,
    depositData: string,
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: DepositError,
      info: { operation: 'deposit', mode: 'write', tokenAddress, method: 'depositFor' },
      run: () => this.caller.write('depositFor', [userAddress, tokenAddress, depositData], options)
    });
  }

  /**
   * Builds the same transaction as deposit, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `deposit` and applies the same checks.
   * @param userAddress Address that receives the tokens on Polygon, 0x-prefixed.
   * @param tokenAddress Address of the token contract on Ethereum, 0x-prefixed.
   * @param depositData ABI-encoded hex deposit data, as for `deposit`.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareDeposit(
    userAddress: string,
    tokenAddress: string,
    depositData: string,
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: DepositError,
      info: { operation: 'prepareDeposit', mode: 'prepare', tokenAddress, method: 'depositFor' },
      run: () =>
        this.caller.prepareWrite('depositFor', [userAddress, tokenAddress, depositData], options)
    });
  }

  /**
   * Completes a withdrawal on Ethereum by submitting an exit payload for a checkpointed burn on Polygon.
   *
   * Use it with a payload from `pos.buildExitPayload`,
   * `pos.buildExitPayloadOnIndex` or `pos.buildExitPayloads`; each payload
   * needs its own `exit` call. The token handles' `completeWithdraw` methods
   * build the payload and call this for you.
   * @param exitPayload 0x-prefixed exit payload that proves the burn: what `pos.buildExitPayload` returned for it.
   * @param options Optional per-call overrides such as `from`, `gasLimit`, fees or `nonce`; see `TxOptions`.
   * @returns The exit transaction on Ethereum: its `hash`, and `confirmed()` to wait for the receipt.
   */
  async exit(exitPayload: string, options: ContractCallerOptions = {}): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: { operation: 'exit', mode: 'write', method: 'exit' },
      run: () => this.caller.write('exit', [exitPayload], options)
    });
  }

  /**
   * Builds the same transaction as exit, without sending it.
   *
   * Use it to sign through a smart-contract wallet such as a Safe, to batch it
   * with other calls, or to show it to the user before they sign. It takes the
   * same arguments as `exit` and applies the same checks.
   * @param exitPayload 0x-prefixed exit payload that proves the burn: what `pos.buildExitPayload` returned for it.
   * @param options Optional overrides; only `value` is used. `from` and the other fields are ignored: the transaction returned has no sender, gas, fee or nonce fields.
   * @returns The unsigned transaction `{ to, data, value? }`, ready for a Safe, a batch or another signer.
   */
  async prepareExit(exitPayload: string, options: ContractCallerOptions = {}): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: { operation: 'prepareExit', mode: 'prepare', method: 'exit' },
      run: () => this.caller.prepareWrite('exit', [exitPayload], options)
    });
  }

  /**
   * Checks whether Ethereum has already processed an exit, by its exit hash.
   *
   * Use it when you track
   * exits by exit hash yourself; to ask the same question from a burn
   * transaction hash, use `getWithdrawExitStatus` on a token handle or
   * `pos.getWithdrawStatus`.
   * @param exitHash The exit's hash, 0x-prefixed 32 bytes.
   * @hidden
   * @returns True when the exit has been processed, so the withdrawal it proves is complete.
   */
  async isExitProcessed(exitHash: string): Promise<boolean> {
    return withOperation({
      error: BridgeStatusError,
      info: { operation: 'isExitProcessed', mode: 'read', method: 'processedExits' },
      run: () => this.caller.read('processedExits', [exitHash])
    });
  }
}
