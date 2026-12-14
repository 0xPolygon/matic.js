/**
 * ABI fragment for the withdraw manager's `processExits` gas gate.
 *
 * Kept out of the generated `WithdrawManager` ABI because the published
 * `@polygonlabs/meta` ABI predates the contract that declares it; a hand edit
 * there would be reverted by codegen. The name `PROCESS_EXIT_GAS_LIMIT` and
 * the value 800,000 are stated in the public discussion of the matic.js
 * change that sizes `processExits` gas. The result is declared `uint256`, the
 * widest integer type, because an ABI-encoded integer is one 32-byte word
 * whatever its declared width, so a narrower return still decodes to the
 * same number. The contract's source and ABI are not yet published; check
 * this fragment against the published ABI when it is. A deployment that
 * predates the constant answers this call with empty data (or a revert),
 * which the SDK reads as "no such constant". Fold this into the generated ABI
 * once `@polygonlabs/meta` publishes it.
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
