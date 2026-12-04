import type { CheckpointNotReachedReason } from '../internal/checkpoint-status.js';

// A caller that polls a withdrawal needs to tell "not mined yet" and "wait
// for the checkpoint" from "ready to exit", and a thrown error is the wrong
// carrier for that: neither is a failure.
/**
 * Why a withdrawal from Polygon has not yet been completed on Ethereum.
 *
 * You read it from the `reason` field of a `WithdrawStatus`. `'pending'`:
 * the burn transaction is in no block yet. `'not-checkpointed'`: it is
 * mined and waiting for a checkpoint on Ethereum; keep polling.
 * `'not-exited'`: it is checkpointed and ready, so call `completeWithdraw`
 * on the Ethereum token handle. None of these is a failure.
 * @group Bridge status
 * @inline
 * @category Expanded in place
 */
export type WithdrawNotExitedReason = CheckpointNotReachedReason | 'not-exited';

/**
 * Where a withdrawal from Polygon stands on its way to Ethereum.
 *
 * Returned by `getWithdrawExitStatus` on a token handle and by
 * `pos.getWithdrawStatus`. Poll it after `startWithdraw`: `exited: true`
 * means Ethereum has processed the exit and the withdrawal is done.
 * Otherwise `reason` says whether the burn is in no block yet
 * (`'pending'`), is mined and waiting for its checkpoint
 * (`'not-checkpointed'`), or is checkpointed and ready for
 * `completeWithdraw` (`'not-exited'`).
 *
 * A burn that was mined and reverted has no status: the methods that return
 * this reject with a `BridgeStatusError` whose cause is
 * `LogNotFoundInReceiptError`. Look at the transaction's status in a block
 * explorer, and send a new burn only if it reverted.
 *
 * Example, the whole of `examples/withdraw-status.ts`:
 *
 * {@includeCode ../../examples/withdraw-status.ts}
 * @group Bridge status
 */
export type WithdrawStatus =
  | {
      /** Ethereum has processed the exit; the withdrawal is complete. */
      readonly exited: true;
    }
  | {
      /** The withdrawal has not been completed on Ethereum yet. */
      readonly exited: false;
      /** Why not yet, and what to do next. */
      readonly reason: WithdrawNotExitedReason;
    };
