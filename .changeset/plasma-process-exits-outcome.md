---
'@polygonlabs/maticjs': minor
---

Plasma `processExits` and `completeWithdraw` report what the transaction did to the exit queues: `confirmed()` resolves with the receipt plus `exits`.

## What `exits` holds

`exits.processed` lists the exits the transaction processed, each with its `exitId`, `exitor`, `token` and `amount`; an exit is processed when the contract records it as exited, which does not say the payout succeeded. `exits.gasGate` says whether the contract's loop stopped for lack of gas:

- `'reached'`: the loop stopped before a due exit, and `exits.stops` names each exit left queued with the gas that was left. The transaction succeeded, and a further call processes the rest.
- `'not-reached'`: the loop never stopped for gas, so every exit due in the queue at that block was processed.
- `'unknown'`: the contract does not report a stop for gas, so the receipt cannot tell. Read `getWithdrawStatus`. A `WithdrawManager` without `PROCESS_EXIT_GAS_LIMIT` is always `'unknown'` unless a stop is logged.

`confirmed()` rejects only as `TxResult.confirmed()` does and makes no extra network call: `exits` is read from the receipt's logs and from the gas-gate read the call already makes before sending. The new types `ProcessExitsTxResult`, `ProcessExitsReceipt`, `ProcessExitsOutcome`, `ProcessedExit` and `GasGateStop` are exported from `@polygonlabs/maticjs/plasma`.

## Receipts you did not send

`readProcessExitsOutcome({ receipt, withdrawManager, emitsGasGateEvent? })` reads the same outcome from any receipt, such as one from a wrapper contract or a `prepareProcessExits` transaction you sent yourself. It matches logs by the `WithdrawManager` that emitted them, never by the transaction's target, and never throws.
