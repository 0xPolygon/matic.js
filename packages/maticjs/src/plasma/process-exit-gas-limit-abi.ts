/**
 * ABI fragment for the withdraw manager's `processExits` gas gate.
 *
 * Kept out of the generated `WithdrawManager` ABI because the published
 * `@polygonlabs/meta` ABI predates the contract that declares it; a hand edit
 * there would be reverted by codegen. The upgraded `WithdrawManager` declares
 * `uint256 public constant PROCESS_EXIT_GAS_LIMIT = 800_000`, a getter with
 * selector `0x5ee6543e`, and the deployed implementation on Ethereum answers
 * 800,000. A deployment that predates the constant answers this call with
 * empty data (or a revert), which the SDK reads as "no such constant". Fold
 * this into the generated ABI once `@polygonlabs/meta` publishes it.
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
