/**
 * `PlasmaWithdrawManager`: the parent-chain `WithdrawManager` calls that
 * finish a Plasma exit, `processExits` and `processExitsBatch`, plus the
 * queue reads they depend on.
 *
 * Each ABI is imported from its own module, never the ABI barrel: the
 * barrel would pull every ABI into any entry that reaches this file, so the
 * Plasma ABIs would leak into the other entries.
 */
import type { Adapter, Hex, PreparedTx } from '../adapter.js';
import type { OperationInfo } from '../errors.js';
import type { WriteCall } from '../internal/abi-types.js';
import type { ContractCallerOptions } from '../internal/contract-caller.js';
import type { Logger } from '../logger.js';
import type { ProcessExitsTxResult } from './process-exits-outcome.js';

import { PlasmaPriorityQueueABI } from '../abi/plasma/PriorityQueue.js';
import { PlasmaWithdrawManagerABI } from '../abi/plasma/WithdrawManager.js';
import {
  ExitError,
  ExitGasLimitTooLowError,
  ExitQueueEmptyError,
  withOperation
} from '../errors.js';
import { ContractCaller } from '../internal/contract-caller.js';
import { PlasmaProcessExitGasLimitABI } from './process-exit-gas-limit-abi.js';
import { withProcessExitsOutcome } from './process-exits-outcome.js';

/**
 * Gas allowed per queued exit when the SDK sizes `processExits` itself.
 *
 * The withdraw manager's loop stops silently, without reverting, once
 * `gasleft()` falls to its gas gate (`PROCESS_EXIT_GAS_LIMIT` where the
 * contract has it, `ON_FINALIZE_GAS_LIMIT` where it does not), so a
 * transaction that runs short of gas succeeds and leaves exits unprocessed.
 * Where the contract has only `ON_FINALIZE_GAS_LIMIT`, an estimate taken from
 * a simulation also undercounts: it measures a run that already has enough
 * gas to reach the end, so the default limit is the estimate plus this
 * allowance for every exit in the queue. Where the contract has
 * `PROCESS_EXIT_GAS_LIMIT` the limit is the larger of that estimate formula
 * and the gate plus {@link PROCESS_EXIT_FIRST_EXIT_GAS}, plus this allowance
 * for every exit in the queue after the first.
 * @hidden
 */
export const PROCESS_EXITS_GAS_PER_EXIT = 350_000n;

/**
 * Upper bound on the default `processExits` gas limit.
 *
 * Both default formulas grow with the queue and are unbounded, and a
 * transaction above the per-transaction gas cap is rejected by the node.
 * Ethereum's cap is 2^24 = 16,777,216 gas (EIP-7825); this value sits just
 * below it. A long queue is processed over several calls, since each call
 * handles as many exits as its gas allows.
 * @hidden
 */
export const MAX_PROCESS_EXITS_GAS_LIMIT = 16_000_000n;

/**
 * Gas added to the contract's `ON_FINALIZE_GAS_LIMIT` to form the least
 * `gasLimit` a caller may pass to `processExits` when the contract has no
 * `PROCESS_EXIT_GAS_LIMIT` (see {@link PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE}
 * for the contract that has it).
 *
 * The loop runs only while `gasleft() > ON_FINALIZE_GAS_LIMIT`, and the
 * transaction spends some gas before the first check, so the smallest limit
 * that processes anything is `ON_FINALIZE_GAS_LIMIT` plus that spend, and the
 * spend grows with each empty token named ahead of the one holding the exit.
 *
 * The floor is `ON_FINALIZE_GAS_LIMIT` plus 30,000, below the smallest limit
 * that works, so the SDK never rejects a limit that can work. It is a lower
 * bound, not a sufficient limit: see {@link PlasmaWithdrawManager.processExits}.
 * @hidden
 */
export const PRE_LOOP_GAS_ALLOWANCE = 30_000n;

/**
 * Gas added to the contract's `PROCESS_EXIT_GAS_LIMIT` to form the least
 * `gasLimit` a caller may pass to `processExits` when the contract declares
 * that constant.
 *
 * The loop starts an exit only while `gasleft() > PROCESS_EXIT_GAS_LIMIT`,
 * and the transaction spends some gas before the first check (about 52,000
 * with one token, measured against the 800,000 gate, where the smallest limit
 * that pays an exit is about 852,167). The allowance is 50,000, so the floor is
 * the gate plus 50,000 (850,000 at an 800,000 gate), just below the
 * smallest limit that pays and above the gate itself. It is a lower bound, not
 * a sufficient limit.
 * @hidden
 */
export const PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE = 50_000n;

/**
 * Gas added to the contract's `PROCESS_EXIT_GAS_LIMIT` to form the gate-based
 * default `processExits` limit for the first queued exit when the contract
 * declares that constant. With the 800,000 gate it makes 1,100,000 for one
 * exit, and it moves with the contract when the gate does.
 * @hidden
 */
export const PROCESS_EXIT_FIRST_EXIT_GAS = 300_000n;

/**
 * Used for `ON_FINALIZE_GAS_LIMIT` only when the withdraw manager answers the
 * read but has no such constant (see `answersWithoutConstant`). This is the value
 * the deployed contract carries.
 */
const FALLBACK_ON_FINALIZE_GAS_LIMIT = 300_000n;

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
  private readonly getWithdrawManagerAddress: () => Promise<Hex>;
  private readonly caller: ContractCaller<typeof PlasmaWithdrawManagerABI>;
  private readonly gateCaller: ContractCaller<typeof PlasmaProcessExitGasLimitABI>;
  private onFinalizeGasLimit: Promise<bigint> | undefined;

  constructor(config: PlasmaWithdrawManagerConfig) {
    this.adapter = config.adapter;
    this.logger = config.logger;
    this.getWithdrawManagerAddress = config.getWithdrawManagerAddress;
    this.caller = new ContractCaller({
      adapter: config.adapter,
      getAddress: config.getWithdrawManagerAddress,
      abi: PlasmaWithdrawManagerABI,
      isParent: true,
      logger: config.logger,
      ...(config.defaultFrom !== undefined ? { defaultFrom: config.defaultFrom } : {}),
      ...(config.chainId !== undefined ? { chainId: config.chainId } : {}),
      // The default limit below adds a per-exit allowance to the node's own
      // estimate. Scaling the estimate as well would change a formula that
      // was checked on a devnet with the unscaled figure.
      gasMultiplier: 1
    });
    // The same contract, read through the one-function fragment that declares
    // the gate constant a deployment may not have yet.
    this.gateCaller = new ContractCaller({
      adapter: config.adapter,
      getAddress: config.getWithdrawManagerAddress,
      abi: PlasmaProcessExitGasLimitABI,
      isParent: true,
      logger: config.logger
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
   * **Default gas.** When `options.gasLimit` is omitted the limit follows the
   * gas gate the deployed contract declares, and `queueSize` counts the
   * queued exits of all `tokens`:
   *
   * - A contract that declares `PROCESS_EXIT_GAS_LIMIT` (800,000 gas on
   *   Ethereum) starts an exit only while
   *   `gasleft() > PROCESS_EXIT_GAS_LIMIT`. The limit is
   *   `min(max(PROCESS_EXIT_GAS_LIMIT + 300_000n + (queueSize - 1n) * 350_000n, estimateGas + queueSize * 350_000n), 16_000_000n)`,
   *   so 1,100,000 for one exit at an 800,000 gate. The gate-based term
   *   carries the limit because the node's estimate is the cheap run that
   *   stops at the gate and pays nothing; the estimate term keeps the limit
   *   from falling too low when the gate is zero or small. The node is asked
   *   for the estimate either way, so a call that would revert fails before
   *   anything is sent.
   * - A contract without it (the deployment before the upgrade, which has
   *   only `ON_FINALIZE_GAS_LIMIT`) gets
   *   `min(estimateGas + queueSize * 350_000n, 16_000_000n)`, as before.
   *
   * If the gate is so high (above 15,950,000) that the cap leaves the limit
   * below the floor, the call throws an `ExitError` caused by
   * `ExitGasLimitTooLowError` before anything is estimated or sent, the same
   * error an explicit limit that low gets.
   *
   * The per-exit allowance is there because the contract's loop stops
   * silently when gas runs low (see {@link PROCESS_EXITS_GAS_PER_EXIT}); the
   * cap keeps the transaction under Ethereum's per-transaction limit (see
   * {@link MAX_PROCESS_EXITS_GAS_LIMIT}).
   *
   * **Gas floor.** A `gasLimit` you pass is used exactly as given, except
   * that one below the floor throws an `ExitError` caused by
   * `ExitGasLimitTooLowError` before anything is sent. The floor is
   * `PROCESS_EXIT_GAS_LIMIT + 50_000n` where the contract declares that
   * constant (850,000 at an 800,000 gate), and
   * `ON_FINALIZE_GAS_LIMIT + 30_000n` where it does not. The contract's loop
   * runs only while `gasleft()` is above its gate, so a limit that does not get
   * the loop started completes successfully and processes nothing.
   *
   * The floor is a lower bound, not a sufficient limit. Where the contract
   * declares `PROCESS_EXIT_GAS_LIMIT` it sits just below the smallest limit
   * measured to pay one exit (about 852,167 at an 800,000 gate), so a limit
   * that pays is never refused. A limit between the floor and about 852,000
   * is accepted and can complete without processing anything, and so can a
   * higher one, more so with several tokens,
   * because each empty token named ahead of the queue holding the exit raises
   * the minimum. The SDK's default limit is the safe
   * value. A caller who passes the raw `eth_estimateGas` value gets a no-op:
   * the estimate is the gas the run used, not the `gasleft()` the loop needs
   * at its start. `getWithdrawStatus` is the proof that an exit completed; a
   * successful receipt is not.
   *
   * The gate is read from the contract on each call that needs it, and a
   * result is never kept: a deployment that gains `PROCESS_EXIT_GAS_LIMIT`
   * through an upgrade is picked up on the next call. `PROCESS_EXIT_GAS_LIMIT`
   * is read first. Only when the contract answers that read with empty or
   * undecodable data, or reverts, does the SDK read `ON_FINALIZE_GAS_LIMIT`
   * (once per instance), and only when it answers that read the same way does
   * it use 300,000. A transport or RPC failure on either read reaches you
   * unchanged.
   *
   * To size a transaction you send yourself, read the same default from
   * {@link PlasmaWithdrawManager.getProcessExitsGasLimit}.
   *
   * **Outcome.** `confirmed()` resolves with the receipt plus `exits`, what the
   * transaction did to the exit queues (see {@link ProcessExitsOutcome}). It
   * adds no network call: `exits` comes from the receipt's logs and from the
   * gate read this call already makes before sending, which tells it whether
   * the contract emits the gas-gate event. On a contract without that event
   * `exits.gasGate` is `'unknown'` unless the logs show a stop.
   */
  async processExits(
    { tokens }: { tokens: readonly Hex[] },
    options: ContractCallerOptions = {}
  ): Promise<ProcessExitsTxResult> {
    return withOperation({
      error: ExitError,
      info: operationInfo({ operation: 'processExits', mode: 'write', tokens }),
      run: async () => {
        const call = callFor(tokens);
        const queueSize = await this.requireQueuedExits(tokens);
        // The one gate read of this call, whichever way the limit is chosen;
        // it also tells `exits` whether the contract emits the gate event.
        const gate = await this.readProcessExitGasLimit();
        if (options.gasLimit !== undefined) {
          await this.requireGasFloor({ gasLimit: options.gasLimit, gate });
        }
        const gasLimit =
          options.gasLimit ?? (await this.defaultGasLimit({ call, options, queueSize, gate }));
        const withdrawManager = await this.getWithdrawManagerAddress();
        const result = await this.caller.write(call, { ...options, gasLimit });
        return withProcessExitsOutcome({
          result,
          withdrawManager,
          emitsGasGateEvent: gate !== undefined
        });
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
   * silently once `gasleft()` falls to its gas gate), so a transaction sized
   * by the estimate alone succeeds and processes nothing.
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
        if (options.gasLimit !== undefined) {
          const gate = await this.readProcessExitGasLimit();
          await this.requireGasFloor({ gasLimit: options.gasLimit, gate });
        }
        return this.caller.prepareWrite(call, options);
      }
    });
  }

  /**
   * The gas limit {@link processExits} sends when `options.gasLimit` is
   * omitted, where `queueSize` counts the queued exits of all `tokens`:
   * `min(max(PROCESS_EXIT_GAS_LIMIT + 300_000n + (queueSize - 1n) * 350_000n, estimateGas + queueSize * 350_000n), 16_000_000n)`
   * for a contract that declares `PROCESS_EXIT_GAS_LIMIT` (1,100,000 for one
   * exit at the 800,000 gate), and
   * `min(estimateGas + queueSize * 350_000n, 16_000_000n)` for one that does
   * not. Use it as the gas limit of a transaction you send yourself from
   * {@link prepareProcessExits}.
   *
   * **The sender MUST set at least this value.** The contract's loop stops
   * silently, without reverting, once `gasleft()` falls to its gas gate
   * (`PROCESS_EXIT_GAS_LIMIT`, or `ON_FINALIZE_GAS_LIMIT` before the
   * upgrade). A wallet's own estimate is the gas the run used,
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
        const gate = await this.readProcessExitGasLimit();
        return this.defaultGasLimit({ call, options, queueSize, gate });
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

  private async requireGasFloor({
    gasLimit,
    gate
  }: {
    gasLimit: bigint;
    gate: bigint | undefined;
  }): Promise<void> {
    const minimum =
      gate !== undefined
        ? gate + PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE
        : (await this.readOnFinalizeGasLimit()) + PRE_LOOP_GAS_ALLOWANCE;
    if (gasLimit < minimum) {
      throw new ExitGasLimitTooLowError(
        `gasLimit ${gasLimit.toString()} is below the minimum of ${minimum.toString()}, the least the SDK accepts. A limit that low may not get the exit loop started, and the call then completes successfully and pays nothing.`,
        { info: { gasLimit, minimum } }
      );
    }
  }

  private async defaultGasLimit({
    call,
    options,
    queueSize,
    gate
  }: {
    call: Call;
    options: ContractCallerOptions;
    queueSize: bigint;
    gate: bigint | undefined;
  }): Promise<bigint> {
    if (gate !== undefined) {
      // The automatic cap can sit below this gate's own floor (a gate above
      // 15,950,000): the limit the SDK would send is then one it refuses when
      // a caller passes it. Refuse it the same way, from the gate already
      // read, before anything is estimated or sent.
      const minimum = gate + PROCESS_EXIT_PRE_LOOP_GAS_ALLOWANCE;
      if (MAX_PROCESS_EXITS_GAS_LIMIT < minimum) {
        throw new ExitGasLimitTooLowError(
          `The automatic gas limit is capped at ${MAX_PROCESS_EXITS_GAS_LIMIT.toString()}, which falls below the minimum of ${minimum.toString()} the SDK accepts for the contract's gas gate. Nothing was sent.`,
          { info: { gasLimit: MAX_PROCESS_EXITS_GAS_LIMIT, minimum } }
        );
      }
    }
    // Always asked, so a call that would revert fails before anything is sent.
    const estimate = await this.caller.estimateGas(call, options);
    const estimateBased = estimate + queueSize * PROCESS_EXITS_GAS_PER_EXIT;
    // The estimate is the cheap run that stops at the gate, so the gate-based
    // value carries the limit; the estimate term keeps a zero or small gate
    // from leaving the default too low.
    const gateBased =
      gate !== undefined
        ? gate + PROCESS_EXIT_FIRST_EXIT_GAS + (queueSize - 1n) * PROCESS_EXITS_GAS_PER_EXIT
        : 0n;
    const sized = gateBased > estimateBased ? gateBased : estimateBased;
    return sized < MAX_PROCESS_EXITS_GAS_LIMIT ? sized : MAX_PROCESS_EXITS_GAS_LIMIT;
  }

  /**
   * The contract's `PROCESS_EXIT_GAS_LIMIT`, or `undefined` when the contract
   * answers the read without that constant. Read fresh every time: neither a
   * value nor its absence is kept, so an upgrade of the proxy takes effect on
   * the next call. A failure that is not the contract's own "no such
   * constant" answer is rethrown unchanged (see `answersWithoutConstant`), so
   * a transport or RPC failure is never taken for a deployment without it.
   */
  private async readProcessExitGasLimit(): Promise<bigint | undefined> {
    try {
      return await this.gateCaller.read('PROCESS_EXIT_GAS_LIMIT', []);
    } catch (err) {
      if (!answersWithoutConstant(err)) throw err;
      this.logger.debug(
        { err },
        'the withdraw manager has no PROCESS_EXIT_GAS_LIMIT; using the ON_FINALIZE_GAS_LIMIT sizing'
      );
      return undefined;
    }
  }

  /**
   * The contract's `ON_FINALIZE_GAS_LIMIT`, read once per instance. The
   * in-flight read is what is cached, so concurrent callers share it. The
   * fallback is cached too, since the contract's answer will not change. A
   * failure that is not that answer is not cached, so the next call tries
   * the contract again.
   */
  private readOnFinalizeGasLimit(): Promise<bigint> {
    this.onFinalizeGasLimit ??= this.fetchOnFinalizeGasLimit().catch((err: unknown) => {
      this.onFinalizeGasLimit = undefined;
      throw err;
    });
    return this.onFinalizeGasLimit;
  }

  /**
   * Falls back to 300,000 only when the contract answered and the constant is
   * absent. Every other failure is a library, wallet or transport error and
   * is rethrown as the same object: substituting a number for a network
   * failure would hide the failure behind a guess.
   */
  private async fetchOnFinalizeGasLimit(): Promise<bigint> {
    try {
      return await this.caller.read('ON_FINALIZE_GAS_LIMIT', []);
    } catch (err) {
      if (!answersWithoutConstant(err)) throw err;
      this.logger.warn(
        { err },
        'the withdraw manager answered without an ON_FINALIZE_GAS_LIMIT; using the fallback'
      );
      return FALLBACK_ON_FINALIZE_GAS_LIMIT;
    }
  }
}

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

// --- classifying a failed read of a gas constant -------------------------------

/** viem errors raised while decoding returned data that is empty or too short. */
const VIEM_UNDECODABLE_RETURN = new Set([
  'ContractFunctionZeroDataError',
  'AbiDecodingZeroDataError',
  'AbiDecodingDataSizeTooSmallError',
  'AbiDecodingDataSizeInvalidError'
]);

/** EIP-1474's code for a call the EVM reverted; a rate limit or a crash has another. */
const EXECUTION_REVERTED_RPC_CODE = 3;

const MAX_CHAIN_LENGTH = 10;

const indexable = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const propertyOf = (value: unknown, key: string): unknown =>
  indexable(value) ? value[key] : undefined;

/** `0x` alone is valid hex and is what an empty return looks like. */
const carriesHex = (value: unknown): boolean =>
  typeof value === 'string' && /^0x[0-9a-f]*$/i.test(value);

/**
 * The error and what it wraps, outermost first: viem keeps the inner error
 * at `cause`, ethers v5 at `error`, ethers v6 at `info.error`.
 */
const errorChain = (err: unknown): unknown[] => {
  const chain: unknown[] = [];
  let link: unknown = err;
  while (indexable(link) && !chain.includes(link) && chain.length < MAX_CHAIN_LENGTH) {
    chain.push(link);
    link = link['cause'] ?? link['error'] ?? propertyOf(link['info'], 'error');
  }
  return chain;
};

/**
 * Whether a failed read of `PROCESS_EXIT_GAS_LIMIT` or `ON_FINALIZE_GAS_LIMIT`
 * is the contract's own answer that the constant is not there: it returned nothing, or nothing
 * decodable, or it reverted.
 *
 * It judges by the shape each library gives that answer, never by message
 * text, because a network failure can carry any words (a rate-limit body can
 * say "execution reverted"). All three libraries also report failures that
 * never reached the contract as a call revert, so a revert counts only when
 * the node itself reported one (RPC code 3) or the library saw the call
 * return empty or undecodable data. A failure that fits none of these is not
 * an answer, and the caller rethrows it unchanged. A revert a node reports
 * under another code is rethrown too: failing loudly is the safe side of that
 * doubt.
 *
 * - viem: a zero-data or too-short-data decoding error, or a
 *   `ContractFunctionRevertedError` over code 3. viem builds that error from a
 *   -32603 internal error as well and keeps its data, so the data alone does
 *   not show the contract answered.
 * - ethers v5: `CALL_EXCEPTION` wrapping no error (the call returned empty or
 *   revert data), or wrapping one with code 3.
 * - ethers v6: `BAD_DATA` from decoding the return value (it carries the
 *   `value` and the `info.method` of the decode), or `CALL_EXCEPTION` as for
 *   v5 with the wrapped error at `info.error`.
 */
const answersWithoutConstant = (err: unknown): boolean => {
  const chain = errorChain(err);
  const [top, wrapped] = chain;
  const nodeReportedRevert = chain.some(
    (link) => propertyOf(link, 'code') === EXECUTION_REVERTED_RPC_CODE
  );

  if (chain.some((link) => VIEM_UNDECODABLE_RETURN.has(String(propertyOf(link, 'name'))))) {
    return true;
  }
  const viemRevert = chain.find(
    (link) => propertyOf(link, 'name') === 'ContractFunctionRevertedError'
  );
  if (viemRevert !== undefined) {
    return nodeReportedRevert;
  }

  const code = propertyOf(top, 'code');
  if (code === 'CALL_EXCEPTION') return wrapped === undefined || nodeReportedRevert;
  if (code === 'BAD_DATA') {
    return (
      carriesHex(propertyOf(top, 'value')) &&
      typeof propertyOf(propertyOf(top, 'info'), 'method') === 'string'
    );
  }
  return false;
};
