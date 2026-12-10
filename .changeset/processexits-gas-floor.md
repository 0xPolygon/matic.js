---
'@polygonlabs/maticjs': minor
---

Plasma `processExits` and `completeWithdraw` now default to a fixed gas limit of 1,100,000 plus 350,000 for each queued exit after the first (still capped at 16,000,000), instead of the node's estimate plus 350,000 per exit. After the Glamsterdam WithdrawManager upgrade the contract starts an exit only while `gasleft() > 800,000` and otherwise returns success without paying, and the node's estimate finds that cheap run. `getProcessExitsGasLimit` and `getCompleteWithdrawGasLimit` return the same new value.

A `gasLimit` you pass is now refused with `ExitGasLimitTooLowError` below 900,000 (`PROCESS_EXIT_GAS_LIMIT`, 800,000, plus `PRE_LOOP_GAS_ALLOWANCE`, now 100,000, a little above the roughly 847,500 the first paying call needs); the SDK no longer reads `ON_FINALIZE_GAS_LIMIT`, which stays at 300,000 and no longer bounds the loop. `PROCESS_EXITS_BASE_GAS` and `PROCESS_EXIT_GAS_LIMIT` are exported from `@polygonlabs/maticjs/plasma`.
