---
'@polygonlabs/maticjs': minor
---

Plasma `processExits` and `completeWithdraw` report what the withdraw manager logged: `confirmed()` resolves with the receipt plus `exits`.

## What `exits` holds

`exits.processed` lists the exits the transaction processed, each with its `exitId`, `exitor`, `token` and `amount`. An exit is processed when the contract records it as exited, which does not say the payout succeeded. An empty `processed` does not mean no exit was due: a contract that does not log gas stops lists nothing when it runs short of gas too.

`exits.stops` lists the gas stops the contract logged, each with the `token`, the `exitId` and the `gasLeft` inside the withdraw manager call. A stop names the first exit left in a queue that stopped; later exits in that queue are left too and are not listed. A stop is not a failure: the transaction succeeded, and a further call with enough gas, sized by `getProcessExitsGasLimit`, processes more of the exits that remain. An empty `stops` means no stop was read from the logs: a withdraw manager log that cannot be read empties both lists.

The Ethereum mainnet contract does not log gas stops until it is upgraded, so `stops` there is always empty. Read `getWithdrawStatus` to see whether an exit was processed.

`confirmed()` rejects only as `TxResult.confirmed()` does and makes no extra network call: `exits` is read from the receipt's logs. The new types `ProcessExitsTxResult`, `ProcessExitsReceipt`, `ProcessExitsOutcome`, `ProcessedExit` and `GasGateStop` are exported from `@polygonlabs/maticjs/plasma`.

## Receipts you did not send

`readProcessExitsOutcome({ receipt, withdrawManager })` reads the same outcome from any receipt, such as one from a wrapper contract or a `prepareProcessExits` transaction you sent yourself. It matches logs by the `WithdrawManager` that emitted them, never by the transaction's target, and never throws.
