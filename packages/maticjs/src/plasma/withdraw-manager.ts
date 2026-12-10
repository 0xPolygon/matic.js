/**
 * `PlasmaWithdrawManager`: the parent-chain `WithdrawManager` calls that
 * finish a Plasma exit, `processExits` and `processExitsBatch`, plus the
 * queue reads they depend on.
 *
 * Each ABI is imported from its own module, never the ABI barrel: the
 * barrel would pull every ABI into any entry that reaches this file, so the
 * Plasma ABIs would leak into the other entries.
 */
import type { Adapter, Hex, PreparedTx, TxResult } from '../adapter.js';
import type { OperationInfo } from '../errors.js';
import type { WriteCall } from '../internal/abi-types.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { Logger } from '../logger.js';

import { PlasmaPriorityQueueABI } from '../abi/plasma/PriorityQueue.js';
import { PlasmaWithdrawManagerABI } from '../abi/plasma/WithdrawManager.js';
import {
  ExitError,
  ExitGasLimitTooLowError,
  ExitQueueEmptyError,
  withOperation
} from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';

/**
 * Gas the SDK gives `processExits` for the first queued exit when it sizes
 * the call itself.
 *
 * After the Glamsterdam WithdrawManager upgrade the contract starts an exit
 * only while `gasleft() > 800,000` ({@link PROCESS_EXIT_GAS_LIMIT}). Below
 * that it stops without reverting, so a transaction that runs short of gas
 * succeeds and pays nothing, and `eth_estimateGas` finds exactly that cheap
 * run. The default limit is therefore a fixed floor, not the node's estimate.
 * @hidden
 */
export const PROCESS_EXITS_BASE_GAS = 1_100_000n;

/**
 * Gas added for every queued exit after the first when the SDK sizes
 * `processExits` itself, so the gate still passes for each later exit in
 * the same transaction.
 * @hidden
 */
export const PROCESS_EXITS_GAS_PER_EXIT = 350_000n;

/**
 * Upper bound on the default `processExits` gas limit.
 *
 * `PROCESS_EXITS_BASE_GAS + (queueSize - 1) * PROCESS_EXITS_GAS_PER_EXIT` is
 * unbounded, and a transaction above the per-transaction gas cap is rejected
 * by the node. Ethereum's cap is 2^24 = 16,777,216 gas (EIP-7825); this value
 * sits just below it. A long queue is processed over several calls, since
 * each call handles as many exits as its gas allows.
 * @hidden
 */
export const MAX_PROCESS_EXITS_GAS_LIMIT = 16_000_000n;

/**
 * The `gasleft()` the withdraw manager requires before it starts an exit,
 * `PROCESS_EXIT_GAS_LIMIT` in the post-Glamsterdam contract. The SDK does not
 * read it: the contract deployed before the upgrade has no such constant, and
 * its `ON_FINALIZE_GAS_LIMIT` (300,000) no longer bounds the loop.
 * @hidden
 */
export const PROCESS_EXIT_GAS_LIMIT = 800_000n;

/**
 * Gas added to {@link PROCESS_EXIT_GAS_LIMIT} to form the least `gasLimit` a
 * caller may pass to `processExits`.
 *
 * The loop starts an exit only while `gasleft() > PROCESS_EXIT_GAS_LIMIT`,
 * and the transaction spends some gas before the first check, so the
 * smallest limit that processes anything is `PROCESS_EXIT_GAS_LIMIT` plus
 * that spend, and the spend grows with each empty token named ahead of the
 * one holding the exit.
 *
 * The floor is `PROCESS_EXIT_GAS_LIMIT` plus 100,000 (900,000). With one
 * token the first limit measured to pay an exit is about 847,500 (about
 * 47,500 spent before the gate), so the floor sits a little above it: it can
 * refuse a limit just above that minimum, but it does not let through one in
 * the gap that pays nothing. It is a lower bound, not a sufficient limit: see
 * {@link PlasmaWithdrawManager.processExits}.
 * @hidden
 */
export const PRE_LOOP_GAS_ALLOWANCE = 100_000n;

const ZERO_ADDRESS = /^0x0{40}$/i;

export interface PlasmaWithdrawManagerConfig {
  /** Adapter for the parent chain, where the withdraw manager lives. */
  adapter: Adapter;
  /** Resolves the withdraw manager's current address (so index refreshes are honoured). */
  getWithdrawManagerAddress: () => Promise<Hex>;
  logger: Logger;
  defaultFrom?: Hex;
  /** Parent chain id every write is pinned to; see `ContractCallerConfig.chainId`. */
  chainId?: number;
}

export class PlasmaWithdrawManager {
  private readonly adapter: Adapter;
  private readonly logger: Logger;
  private readonly caller: ContractCaller<typeof PlasmaWithdrawManagerABI>;

  constructor(config: PlasmaWithdrawManagerConfig) {
    this.adapter = config.adapter;
    this.logger = config.logger;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: config.getWithdrawManagerAddress,
      abi: PlasmaWithdrawManagerABI,
      isParent: true,
      logger: config.logger,
      ...(config.defaultFrom !== undefined ? { defaultFrom: config.defaultFrom } : {}),
      ...(config.chainId !== undefined ? { chainId: config.chainId } : {}),
      // The default limit below is a fixed floor plus a per-exit allowance;
      // the node's estimate is only a revert check and its value is not used.
      gasMultiplier: 1
    });
  }

  /**
   * Number of exits queued for `token`, summed over the exit queue the
   * withdraw manager keeps for it. A token with no queue contract has none.
   */
  async getExitQueueSize(token: Hex): Promise<bigint> {
    const queue = await this.caller.read('exitsQueues', [token]);
    if (ZERO_ADDRESS.test(queue)) return 0n;
    const queueCaller = new ContractCaller({
      adapter: this.adapter,
      getAddress: () => Promise.resolve(queue),
      abi: PlasmaPriorityQueueABI,
      isParent: true,
      logger: this.logger
    });
    return queueCaller.read('currentSize', []);
  }

  /**
   * Process the queued exits of `tokens`: one token calls `processExits`,
   * several call `processExitsBatch`.
   *
   * Throws an `ExitError` caused by `ExitQueueEmptyError` before anything is sent when no token has
   * a queued exit (an empty `tokens` list included), because such a
   * transaction would spend gas and change nothing.
   *
   * **Default gas.** When `options.gasLimit` is omitted the limit is
   * `min(1_100_000n + (queueSize - 1n) * 350_000n, 16_000_000n)`, where
   * `queueSize` counts the queued exits of all `tokens`. The node's estimate
   * is not used for it: the contract starts an exit only while
   * `gasleft() > 800,000` and otherwise stops silently, and the estimate is
   * that cheap run (see {@link PROCESS_EXITS_BASE_GAS}). The node is still
   * asked for an estimate first, so a call that would revert fails before
   * anything is sent. The cap keeps the transaction under Ethereum's
   * per-transaction limit (see {@link MAX_PROCESS_EXITS_GAS_LIMIT}).
   *
   * **Gas floor.** A `gasLimit` you pass is used exactly as given, except
   * that one below `PROCESS_EXIT_GAS_LIMIT + 100_000n` (900,000) throws
   * an `ExitError` caused by `ExitGasLimitTooLowError` before anything is sent. The contract's loop
   * runs only while `gasleft() > PROCESS_EXIT_GAS_LIMIT`, so a limit that
   * cannot get the loop started completes successfully and processes nothing.
   *
   * The floor sits a little above the measured minimum for one token (about
   * 847,500), so a limit just above that minimum is refused too. With several
   * tokens a limit at or above the floor can still complete as a silent
   * no-op, because each empty token named ahead of the queue holding the
   * exit raises the minimum. The SDK's default limit is the safe value. A
   * caller who passes the raw `eth_estimateGas` value gets a no-op: the
   * estimate is the gas the run used, not the `gasleft()` the loop needs at
   * its start. `getWithdrawStatus` is the proof
   * that an exit completed; a successful receipt is not.
   *
   * The floor is fixed in the SDK, not read from the contract.
   *
   * To size a transaction you send yourself, read the same default from
   * {@link PlasmaWithdrawManager.getProcessExitsGasLimit}.
   */
  async processExits(
    { tokens }: { tokens: readonly Hex[] },
    options: ContractCallerOptions = {}
  ): Promise<TxResult> {
    return withOperation({
      error: ExitError,
      info: operationInfo({ operation: 'processExits', mode: 'write', tokens }),
      run: async () => {
        const call = callFor(tokens);
        const queueSize = await this.requireQueuedExits(tokens);
        requireGasFloor(options.gasLimit);
        const gasLimit =
          options.gasLimit ?? (await this.defaultGasLimit({ call, options, queueSize }));
        return this.caller.write(call, { ...options, gasLimit });
      }
    });
  }

  /**
   * Same as {@link processExits} but returns the unsigned `{ to, data }`.
   * The queue check and the gas floor apply to a `gasLimit` in `options`
   * too, although a prepared transaction carries no gas: the same call then
   * fails the same way whether it is sent or prepared.
   *
   * **The sender MUST set the transaction's gas limit to at least
   * {@link PlasmaWithdrawManager.getProcessExitsGasLimit}.** The result
   * carries no gas, and a wallet, batcher or bundler that sizes the
   * transaction itself uses the node's estimate, which is the gas the run
   * used. The contract's loop needs more than that at its start (it stops
   * silently once `gasleft()` falls to `PROCESS_EXIT_GAS_LIMIT`), so a
   * transaction sized by the estimate alone succeeds and processes nothing.
   */
  async prepareProcessExits(
    { tokens }: { tokens: readonly Hex[] },
    options: ContractCallerOptions = {}
  ): Promise<PreparedTx> {
    return withOperation({
      error: ExitError,
      info: operationInfo({ operation: 'prepareProcessExits', mode: 'prepare', tokens }),
      run: async () => {
        const call = callFor(tokens);
        await this.requireQueuedExits(tokens);
        requireGasFloor(options.gasLimit);
        return this.caller.prepareWrite(call, options);
      }
    });
  }

  /**
   * The gas limit {@link processExits} sends when `options.gasLimit` is
   * omitted: `min(1_100_000n + (queueSize - 1n) * 350_000n, 16_000_000n)`, where
   * `queueSize` counts the queued exits of all `tokens`. Use it as the gas
   * limit of a transaction you send yourself from {@link prepareProcessExits}.
   *
   * **The sender MUST set at least this value.** The contract's loop stops
   * silently, without reverting, once `gasleft()` falls to its
   * `PROCESS_EXIT_GAS_LIMIT`. A wallet's own estimate is the gas the run used,
   * not the `gasleft()` the loop needs when it starts, so a transaction sized
   * by that estimate alone succeeds and processes nothing.
   *
   * It runs the write's own computation, not a copy of it, so the two cannot
   * drift. Like the write it estimates as `options.from` (or the adapter's
   * signer); pass `from` when the adapter has neither. Throws
   * an `ExitError` caused by `ExitQueueEmptyError`, as the write does, when
   * no token has a queued exit. A node, transport or library failure reaches you unchanged.
   */
  async getProcessExitsGasLimit(
    { tokens }: { tokens: readonly Hex[] },
    options: ContractCallerOptions = {}
  ): Promise<bigint> {
    return withOperation({
      error: ExitError,
      info: operationInfo({ operation: 'getProcessExitsGasLimit', mode: 'read', tokens }),
      run: async () => {
        const call = callFor(tokens);
        const queueSize = await this.requireQueuedExits(tokens);
        return this.defaultGasLimit({ call, options, queueSize });
      }
    });
  }

  /** Total queued exits across `tokens`; throws `ExitQueueEmptyError` when there are none. */
  private async requireQueuedExits(tokens: readonly Hex[]): Promise<bigint> {
    const sizes = await Promise.all(tokens.map((token) => this.getExitQueueSize(token)));
    const total = sizes.reduce((sum, size) => sum + size, 0n);
    if (total === 0n) {
      throw new ExitQueueEmptyError(
        tokens.length === 0
          ? 'No tokens were given, so there is nothing to process. Pass the token whose exit you started.'
          : 'No exit is queued for the given tokens. It may already be processed: read getWithdrawStatus before retrying.',
        { info: { tokens } }
      );
    }
    return total;
  }

  private async defaultGasLimit({
    call,
    options,
    queueSize
  }: {
    call: Call;
    options: ContractCallerOptions;
    queueSize: bigint;
  }): Promise<bigint> {
    // Only a revert check: the estimate is the run that stops at the gas gate
    // and pays nothing, so its value does not size the call.
    await this.caller.estimateGas(call, options);
    const sized = PROCESS_EXITS_BASE_GAS + (queueSize - 1n) * PROCESS_EXITS_GAS_PER_EXIT;
    return sized < MAX_PROCESS_EXITS_GAS_LIMIT ? sized : MAX_PROCESS_EXITS_GAS_LIMIT;
  }
}

const requireGasFloor = (gasLimit: bigint | undefined): void => {
  if (gasLimit === undefined) return;
  const minimum = PROCESS_EXIT_GAS_LIMIT + PRE_LOOP_GAS_ALLOWANCE;
  if (gasLimit < minimum) {
    throw new ExitGasLimitTooLowError(
      `gasLimit ${gasLimit.toString()} is below the minimum of ${minimum.toString()}. A limit that low completes successfully and processes nothing.`,
      { info: { gasLimit, minimum } }
    );
  }
};

/**
 * A write of the withdraw manager that ends an exit. The descriptor ties each
 * method to its own arguments, which an object with a method-name union and a
 * separate argument list would not.
 */
type Call = WriteCall<typeof PlasmaWithdrawManagerABI>;

/** One token takes the single-token entry point, any other count the batch one. */
const callFor = (tokens: readonly Hex[]): Call => {
  const [only] = tokens;
  return tokens.length === 1 && only !== undefined
    ? { method: 'processExits', args: [only] }
    : { method: 'processExitsBatch', args: [tokens] };
};

type OperationMode = 'write' | 'prepare' | 'read';

const operationInfo = ({
  operation,
  mode,
  tokens
}: {
  operation: string;
  mode: OperationMode;
  tokens: readonly Hex[];
}): OperationInfo => {
  const [only] = tokens;
  return {
    operation,
    mode,
    method: callFor(tokens).method,
    ...(tokens.length === 1 && only !== undefined ? { tokenAddress: only } : {})
  };
};
