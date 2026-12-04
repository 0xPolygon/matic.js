import type { Hex } from '../adapter.js';

// Defined in the module the proof builder and the Plasma bridge also import;
// re-exported so every existing import of these names keeps working.
export type {
  CheckpointNotReachedReason,
  CheckpointStatus
} from '../internal/checkpoint-status.js';

/**
 * Why a deposit made on Ethereum has not yet arrived on Polygon.
 *
 * You read it from the `reason` field of a `DepositStatus` returned by
 * `pos.getDepositStatus(depositTxHash)`. `'pending'`: the deposit
 * transaction is in no block yet; wait for it to mine. `'not-synced'`: it
 * is mined and Polygon's state receiver has not reached its state id yet;
 * keep polling. `'delivery-failed'`: the state receiver reached it and holds
 * a failed record for it, because the Polygon-side call ran out of its
 * per-record gas limit or reverted; the deposit does not land until that
 * record is replayed with `pos.replayDeposit(depositTxHash)` (or
 * `pos.prepareReplayDeposit` to sign through a Safe or a batch).
 * @group Bridge status
 * @inline
 * @category Expanded in place
 */
export type DepositNotDeliveredReason = 'pending' | 'not-synced' | 'delivery-failed';

/**
 * Which form of a failed deposit delivery Polygon's state receiver stores.
 *
 * `'payload'` is the full `(receiver, data)`, recorded before the Uburu
 * fork; `'hash'` is only its keccak256 hash, recorded since. You read it
 * from the `record` field of a `DepositStatus` whose reason is
 * `'delivery-failed'`. It is informational: `pos.replayDeposit` reads it
 * and picks the matching replay call for you.
 * @group Bridge status
 * @inline
 * @category Expanded in place
 */
export type FailedStateSyncRecord = 'payload' | 'hash';

/**
 * Whether a deposit made on Ethereum has arrived on Polygon.
 *
 * Returned by `pos.getDepositStatus(depositTxHash)`. Poll it after a
 * deposit: `{ deposited: true }` means the tokens have landed on Polygon;
 * `{ deposited: false, reason }` says why not yet. When the reason is
 * `'delivery-failed'` the status also carries what `pos.replayDeposit`
 * needs to know, and replaying is the next step.
 *
 * The three shapes:
 *
 * - `{ deposited: true }`: the deposit has been applied on Polygon.
 * - `{ deposited: false, reason }` with `reason` `'pending'` (the deposit
 *   transaction is in no block yet) or `'not-synced'` (it is mined and
 *   Polygon has not reached it yet). Both resolve on their own; keep polling.
 * - `{ deposited: false, reason: 'delivery-failed', stateId, receiver, record, replayable }`:
 *   Polygon reached the deposit and its delivery failed, because the
 *   Polygon-side call ran out of its gas limit or reverted. The deposit does
 *   not land until it is replayed. `stateId` is the deposit's state id,
 *   `receiver` is the 0x-prefixed address of the Polygon contract the deposit
 *   is delivered to, and
 *   `record` says what Polygon stored for the failed delivery: `'payload'`
 *   (the full data) or `'hash'` (only its hash). `replayable` is `true` when
 *   the stored record is this deposit's own, so `pos.replayDeposit(depositTxHash)`
 *   can resend it; when it is `false`, `replayDeposit` refuses with a
 *   `DepositError` whose cause is `DepositNotReplayableError`. `replayable: true` does not promise the replay
 *   succeeds: the receiving contract can still revert.
 *
 * A deposit transaction carrying several `StateSynced` events is reported by
 * its first event only; every deposit this SDK builds emits exactly one.
 *
 * A deposit that was mined and reverted has no status: `pos.getDepositStatus`
 * rejects with a `BridgeStatusError` whose cause is
 * `StateSyncedEventNotFoundError`. Look at the transaction's status in a
 * block explorer, and send a new deposit only if it reverted.
 *
 * Example, the whole of `examples/deposit-status.ts`:
 *
 * {@includeCode ../../examples/deposit-status.ts}
 * @group Bridge status
 */
export type DepositStatus =
  | {
      /** The deposit has been applied on Polygon. */
      readonly deposited: true;
    }
  | {
      /** The deposit has not been applied on Polygon yet. */
      readonly deposited: false;
      /** Why not yet: `'pending'` or `'not-synced'`. Both resolve on their own; keep polling. */
      readonly reason: 'pending' | 'not-synced';
    }
  | {
      /** The deposit has not been applied on Polygon, and will not be until it is replayed. */
      readonly deposited: false;
      /**
       * The state receiver holds a failed record for this deposit. The fix is
       * `POSClient.replayDeposit` with the same `depositTxHash` (or
       * `POSClient.prepareReplayDeposit` to sign elsewhere): it resends the
       * record from the child-chain signer, paying the gas. Do that only while
       * `replayable` is `true`; when it is `false` the record is not this
       * deposit's and the SDK will refuse. The receiving contract may still
       * reject the replay, which reaches you as your client library's own
       * revert error, not as an SDK error.
       */
      readonly reason: 'delivery-failed';
      /** The deposit's state id, from its parent-chain `StateSynced` event. */
      readonly stateId: bigint;
      /** The child-chain contract the state receiver delivers to (`StateSynced.contractAddress`), lowercase. */
      readonly receiver: Hex;
      /**
       * What the state receiver stores for the failed delivery, which decides
       * the replay call `POSClient.replayDeposit` makes: `'payload'` is
       * the full `(receiver, data)`, recorded before the Uburu fork, replayed
       * with `replayFailedStateSync(stateId)`; `'hash'` is only
       * keccak256(abi.encode(receiver, data)), recorded since Uburu, replayed
       * with `replayFailedStateSyncWithData(stateId, receiver, data)`. You do
       * not pass either; the SDK picks.
       */
      readonly record: FailedStateSyncRecord;
      /**
       * True when the failed record the state receiver holds is this
       * deposit's own: its stored hash (or the hash of its stored payload)
       * equals keccak256(abi.encode(receiver, data)) of the deposit's own
       * `StateSynced` event, so `POSClient.replayDeposit` can resubmit
       * this deposit's data. It does NOT mean the replay will succeed: the
       * receiving contract may still revert, and a replay it rejects reverts
       * as a whole and leaves the record in place. False when a failed record
       * exists for the state id but with different content; `replayDeposit`
       * then refuses with a `DepositError` whose cause is
       * `DepositNotReplayableError`. A record that has been
       * cleared by a successful replay reads `{ deposited: true }`.
       */
      readonly replayable: boolean;
    };
