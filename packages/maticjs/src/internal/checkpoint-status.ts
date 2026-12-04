/**
 * The checkpoint status shared by every bridge that proves a child-chain
 * burn. It lives here, not in a bridge's own folder, because the proof
 * builder and both bridges' withdrawal statuses are built from it: the PoS
 * bridge re-exports it from `../pos/bridge-status.js`, the Plasma bridge
 * composes its own reason from it.
 */

/**
 * Why a burn on Polygon is not yet covered by a checkpoint on Ethereum.
 *
 * `'pending'` means the burn transaction is in no block yet, so there is
 * nothing to checkpoint; `'not-checkpointed'` means it is mined and waiting
 * for a checkpoint to cover its block. You read it from the `reason` field
 * of a `CheckpointStatus` or a `WithdrawStatus`. Neither value is a
 * failure: keep polling until the burn is checkpointed, then complete the
 * withdrawal on Ethereum.
 * @group Bridge status
 * @inline
 * @category Expanded in place
 */
export type CheckpointNotReachedReason = 'pending' | 'not-checkpointed';

/**
 * Whether the Polygon block holding a burn transaction is covered by a checkpoint on Ethereum.
 *
 * Returned by `pos.getCheckpointStatus(burnTxHash)`. Either
 * `{ checkpointed: true }`, or `{ checkpointed: false, reason }` where
 * `reason` is `'pending'` (the burn transaction is in no block yet) or
 * `'not-checkpointed'` (it is mined and waiting for a checkpoint to cover its
 * block). Neither is a failure: keep polling. A withdrawal can only be completed on
 * Ethereum once its burn is checkpointed, so poll this before building an
 * exit payload yourself.
 *
 * The status is about the block only. A transaction that was mined and
 * reverted is reported like any other, so `{ checkpointed: true }` does not
 * say that the burn succeeded.
 *
 * Example, the whole of `examples/checkpoint-status.ts`:
 *
 * {@includeCode ../../examples/checkpoint-status.ts}
 * @group Bridge status
 */
export type CheckpointStatus =
  | {
      /** The burn's block is covered by a checkpoint on Ethereum. */
      readonly checkpointed: true;
    }
  | {
      /** The burn's block is not covered by a checkpoint yet. */
      readonly checkpointed: false;
      /** Why not yet; neither value is a failure. */
      readonly reason: CheckpointNotReachedReason;
    };
