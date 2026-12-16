/**
 * What a `processExits` transaction did to the exit queues, read from its
 * receipt logs: which exits the withdraw manager processed and whether its
 * loop stopped at the gas gate before a due exit.
 *
 * The topics are hard-coded and a unit test derives each from its event
 * fragment, so this module needs no hashing library at load time. The logs are
 * decoded by hand, as `startedExitsFromReceipt` does, and nothing here throws:
 * `confirmed()` must not reject for a transaction that succeeded.
 */
import type { Hex, Receipt, ReceiptLog, TxResult } from '../adapter.js';

import { addressOfTopic } from './exit-id.js';

/** `Withdraw(uint256,address,address,uint256)` of the withdraw manager. */
const WITHDRAW_TOPIC = '0xfeb2000dca3e617cd6f3a8bbb63014bb54a124aac6ccbf73ee7229b4cd01f120';
/** `ProcessExitsGasLimitReached(address,uint256,uint256)` of the upgraded withdraw manager. */
const GAS_GATE_TOPIC = '0x102a9fd6cc13aa99a7e61ee1437e3627f828948c616312bfcd9790ad69b3c47c';

/** The decoded topics of both events, for the unit test that checks them against their fragments. @hidden */
export const PROCESS_EXITS_EVENT_TOPICS = {
  withdraw: WITHDRAW_TOPIC,
  gasGateReached: GAS_GATE_TOPIC
} as const;

/**
 * An exit the withdraw manager processed in a `processExits` transaction, as
 * its `Withdraw` log shows.
 *
 * Processed is not paid: the contract records an exit as processed even when
 * its payout failed. `getWithdrawStatus` reads the same fact, `exited: true`.
 * @group Bridge status
 */
export interface ProcessedExit {
  /** Id of the exit. */
  readonly exitId: bigint;
  /** Lower-case address of the account the exit was started for. */
  readonly exitor: Hex;
  /** Lower-case address of the root token. */
  readonly token: Hex;
  /** Amount of the token, or the token id of an NFT. */
  readonly amount: bigint;
}

/**
 * A due exit the withdraw manager did not process because too little gas was
 * left to start it: it stays queued.
 * @group Bridge status
 */
export interface GasGateStop {
  /** Lower-case address of the root token whose queue the loop stopped in. */
  readonly token: Hex;
  /** Id of the due exit that was not processed. */
  readonly exitId: bigint;
  /** The gas the transaction had left when the loop stopped. */
  readonly gasLeft: bigint;
}

/**
 * What a `processExits` transaction did to the exit queues.
 *
 * `gasGate` says whether the contract's loop stopped for lack of gas:
 *
 * - `'reached'`: the loop stopped before a due exit because too little gas was
 *   left. `stops` names each exit left in its queue; a transaction that calls
 *   `processExits` several times can stop more than once, one entry per stop in
 *   log order. This is not a failure: the transaction succeeded, and a further
 *   call processes the exits that remain.
 * - `'not-reached'`: the loop never stopped for gas, so every exit due in these
 *   queues at that block was processed. `stops` is empty.
 * - `'unknown'`: the contract reports nothing when it stops for gas (a
 *   deployment without `PROCESS_EXIT_GAS_LIMIT`), or the logs could not be read. `stops` is
 *   empty. Read `getWithdrawStatus`.
 *
 * `processed` lists the exits the logs show were processed, whoever started
 * them; it is empty when none was due. It says nothing about an exit that is
 * not listed, because the queue is shared: filter it by `exitor` or `exitId`
 * to find yours, and read `getWithdrawStatus` for the status of an exit.
 * Processed is not paid: the contract records an exit as processed even when
 * its payout failed.
 * @group Bridge status
 */
export type ProcessExitsOutcome =
  | {
      readonly gasGate: 'reached';
      readonly stops: readonly [GasGateStop, ...GasGateStop[]];
      readonly processed: readonly ProcessedExit[];
    }
  | {
      readonly gasGate: 'not-reached' | 'unknown';
      readonly stops: readonly [];
      readonly processed: readonly ProcessedExit[];
    };

/**
 * The receipt of a `processExits` or `completeWithdraw` transaction, with what the
 * transaction did to the exit queues in `exits`.
 *
 * It is the `Receipt` plus `exits`, a {@link ProcessExitsOutcome}: the exits the
 * transaction processed and whether it stopped at the gas gate.
 * @group Transactions
 */
export type ProcessExitsReceipt = Receipt & { readonly exits: ProcessExitsOutcome };

/**
 * The result of a `processExits` or `completeWithdraw` transaction the SDK sent.
 *
 * It is a `TxResult` whose `confirmed()` resolves with a {@link ProcessExitsReceipt}.
 * @group Transactions
 */
export interface ProcessExitsTxResult extends TxResult {
  /**
   * Waits for the transaction to be mined and resolves with its receipt and
   * `exits`, what it did to the exit queues. It rejects exactly as
   * `TxResult.confirmed()` does and adds no rejection and no network call:
   * `exits` is read from the receipt's logs. Calling it more than once is safe.
   */
  confirmed(): Promise<ProcessExitsReceipt>;
}

const WORD = /^0x[0-9a-fA-F]{64}$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
/** One ABI word is 32 bytes: 64 hex characters after the `0x`. */
const WORD_HEX_LENGTH = 64;

const unreadable = (): ProcessExitsOutcome => ({ gasGate: 'unknown', stops: [], processed: [] });

/** Data word 0 as a number, or `undefined` when the data is not hex or holds no full word. */
const firstWord = (data: string): bigint | undefined =>
  DATA.test(data) && data.length >= 2 + WORD_HEX_LENGTH
    ? BigInt(`0x${data.slice(2, 2 + WORD_HEX_LENGTH)}`)
    : undefined;

/**
 * Reads what a `processExits` transaction did to the exit queues from its receipt.
 *
 * Use it for a receipt the SDK did not send: a wrapper contract that calls
 * the withdraw manager, or a transaction you sent from `prepareProcessExits`.
 * `processExits` and `completeWithdraw` already return the same outcome as
 * `exits` on `confirmed()`.
 *
 * Only logs emitted by `withdrawManager` count, matched by emitter and topic
 * and never by the transaction's `to`, so a wrapper's own events, including
 * any named like the withdraw manager's, are ignored. A transaction that
 * calls the withdraw manager several times aggregates: `processed` holds every
 * `Withdraw` log from it and `stops` one entry per stop, in log order.
 *
 * `gasGate` is `'reached'` whenever a `ProcessExitsGasLimitReached` log from the
 * withdraw manager is present, whatever `emitsGasGateEvent` says. Otherwise it
 * is `'not-reached'` only when you pass `emitsGasGateEvent: true`, which you may
 * do only when the contract is known to emit that event (it declares
 * `PROCESS_EXIT_GAS_LIMIT`), and `'unknown'` when you pass `false` or nothing:
 * a contract without that constant stops silently, and the SDK never reports
 * `'not-reached'` on a guess.
 *
 * It never throws. A log from the withdraw manager with either topic whose
 * shape does not match (the wrong number of topics, short data) makes the
 * whole outcome `{ gasGate: 'unknown', stops: [], processed: [] }`.
 * @param params - The `receipt` (only its `logs` are read), the `withdrawManager` address (any case) and whether the contract `emitsGasGateEvent`.
 * @returns The outcome; see {@link ProcessExitsOutcome}.
 * @group Bridge status
 */
export const readProcessExitsOutcome = ({
  receipt,
  withdrawManager,
  emitsGasGateEvent = false
}: {
  receipt: { logs: readonly ReceiptLog[] };
  withdrawManager: Hex;
  emitsGasGateEvent?: boolean;
}): ProcessExitsOutcome => {
  try {
    const manager = withdrawManager.toLowerCase();
    const stops: GasGateStop[] = [];
    const processed: ProcessedExit[] = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== manager) continue;
      const topic0 = log.topics[0]?.toLowerCase();
      if (topic0 !== WITHDRAW_TOPIC && topic0 !== GAS_GATE_TOPIC) continue;
      const [, first, second, third, ...rest] = log.topics;
      const value = firstWord(log.data);
      if (value === undefined || rest.length > 0) return unreadable();
      if (topic0 === GAS_GATE_TOPIC) {
        if (first === undefined || second === undefined || third !== undefined) return unreadable();
        if (!WORD.test(first) || !WORD.test(second)) return unreadable();
        stops.push({ token: addressOfTopic(first), exitId: BigInt(second), gasLeft: value });
      } else {
        if (first === undefined || second === undefined || third === undefined) return unreadable();
        if (!WORD.test(first) || !WORD.test(second) || !WORD.test(third)) return unreadable();
        processed.push({
          exitId: BigInt(first),
          exitor: addressOfTopic(second),
          token: addressOfTopic(third),
          amount: value
        });
      }
    }
    const [firstStop, ...otherStops] = stops;
    if (firstStop !== undefined) {
      return { gasGate: 'reached', stops: [firstStop, ...otherStops], processed };
    }
    return { gasGate: emitsGasGateEvent ? 'not-reached' : 'unknown', stops: [], processed };
  } catch {
    // A log the decoding above did not anticipate: the honest answer is that the
    // logs could not be read, never a rejection of a successful transaction.
    return unreadable();
  }
};

/**
 * Wraps the adapter's result so `confirmed()` resolves with the receipt plus
 * `exits`. Sits above the adapter, so custom adapters are untouched.
 *
 * A resolved receipt is kept, so the wrapped `confirmed()` calls the adapter's
 * once and every later call gets the same promise. A rejection is not kept:
 * the adapter's own `confirmed()` already decides what a second call gives (a
 * final outcome again, a transient failure a fresh wait), and a wrapper that
 * kept the rejection would turn a transient failure into a permanent one.
 * @hidden
 */
export const withProcessExitsOutcome = ({
  result,
  withdrawManager,
  emitsGasGateEvent
}: {
  result: TxResult;
  withdrawManager: Hex;
  emitsGasGateEvent: boolean;
}): ProcessExitsTxResult => {
  let memo: Promise<ProcessExitsReceipt> | undefined;
  return {
    hash: result.hash,
    confirmed: () => {
      memo ??= result.confirmed().then(
        (receipt) => ({
          ...receipt,
          exits: readProcessExitsOutcome({ receipt, withdrawManager, emitsGasGateEvent })
        }),
        (err: unknown) => {
          memo = undefined;
          throw err;
        }
      );
      return memo;
    }
  };
};
