/**
 * ABI fragment for the withdraw manager's `processExits` gas gate.
 *
 * Kept out of the generated `WithdrawManager` ABI because the published
 * `@polygonlabs/meta` ABI predates the contract that declares it; a hand edit
 * there would be reverted by codegen. The upgraded `WithdrawManager` declares
 * `uint256 public constant PROCESS_EXIT_GAS_LIMIT = 800_000`, a getter with
 * selector `0x5ee6543e`. The upgraded implementation answers 800,000; the
 * Ethereum mainnet proxy does not use it yet. A deployment that predates the
 * constant answers this call with empty data (or a revert), which the SDK reads
 * as "no such constant". Fold this into the generated ABI once
 * `@polygonlabs/meta` publishes it.
 *
 * The same contract emits `ProcessExitsGasLimitReached` when the loop stops at
 * that gate before a due exit; the event fragment below is kept here for the
 * same reason. A contract without `PROCESS_EXIT_GAS_LIMIT` stops silently, with
 * no event.
 */
export const PlasmaProcessExitGasLimitABI = [
  {
    type: 'function',
    name: 'PROCESS_EXIT_GAS_LIMIT',
    inputs: [],
    outputs: [{ name: '', type: 'uint256', internalType: 'uint256' }],
    stateMutability: 'view'
  }
] as const;

/** The event the upgraded withdraw manager emits when its `processExits` loop stops at the gas gate. */
export const PlasmaProcessExitsGasLimitReachedABI = [
  {
    type: 'event',
    name: 'ProcessExitsGasLimitReached',
    inputs: [
      { name: 'token', type: 'address', indexed: true, internalType: 'address' },
      { name: 'exitId', type: 'uint256', indexed: true, internalType: 'uint256' },
      { name: 'gasLeft', type: 'uint256', indexed: false, internalType: 'uint256' }
    ],
    anonymous: false
  }
] as const;
