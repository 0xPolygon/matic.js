/**
 * EIP-2612 permit helpers for the staking entry.
 *
 * The SDK builds the typed data but never signs it: the `Adapter`
 * contract has no `signTypedData`, and a consumer that wants the
 * permit path already holds a wallet client that can sign (wagmi's
 * `signTypedData`, viem's `walletClient.signTypedData`, ethers'
 * `signer.signTypedData`). Keeping signing out of the SDK means the
 * permit flow needs no adapter change and works with any wallet.
 *
 * Flow: `pol.preparePermit(...)` → sign with your own client →
 * `splitSignature(sig)` → `validatorShare(addr).delegateWithPermit(...)`.
 */

import type { Hex } from '../adapter.js';

import { InvalidHexStringError } from '../errors.js';

// Exactly four fields: the deployed token's `eip712Domain()` reports
// `fields = 0x0f` (name, version, chainId, verifyingContract — no salt, no
// extensions), and a signer that adds or drops a field produces a different
// digest that `permit` rejects.
/**
 * The EIP-712 domain of the POL token, read from the token contract.
 *
 * You get it as the `domain` field of the {@link PermitTypedData} that
 * `StakingClient.pol.preparePermit` returns, and pass it to your wallet
 * unchanged. It has exactly the four fields the token signs over; adding or
 * removing a field produces a signature the token rejects.
 * @inline
 * @hidden
 */
export interface PermitDomain {
  /** Token name from the token's EIP-712 domain. */
  name: string;
  /** Domain version string from the token's EIP-712 domain. */
  version: string;
  // A `number`, not a `bigint`: older viem 2.x releases drop a `bigint`
  // chainId from the derived `EIP712Domain` type when `types` omits it,
  // hashing a domain without chainId, so the wallet signs a digest the
  // token rejects. A number hashes identically in viem and ethers v5/v6.
  /** Chain ID from the token's EIP-712 domain (1 for Ethereum, 11155111 for Sepolia), as a number. */
  chainId: number;
  /** Address of the POL token contract, which verifies the permit. */
  verifyingContract: Hex;
}

/**
 * The permit message a POL holder signs: who may spend how many of whose tokens, and until when.
 *
 * It is the `message` field of the {@link PermitTypedData} that
 * `StakingClient.pol.preparePermit` returns; you do not build it yourself.
 * Pass its `deadline` to `ValidatorShare.delegateWithPermit` along with the
 * signature.
 * @group Permit (EIP-2612)
 */
export interface PermitMessage {
  /** Address of the token holder who signs the permit (0x-prefixed). */
  owner: Hex;
  /** Address allowed to spend the tokens. It is the StakeManager proxy unless another spender was passed to `preparePermit`. */
  spender: Hex;
  /** Amount the spender may spend, in token base units (wei). */
  value: bigint;
  /** The owner's current permit nonce on the POL token, read when the typed data was built. */
  nonce: bigint;
  /** Unix time in seconds after which the permit expires. */
  deadline: bigint;
}

// `types` deliberately omits `EIP712Domain`: viem and ethers derive it from
// `domain` and ethers rejects a `types` map that includes it.
//
// `Permit` is a mutable tuple of literal fields: ethers v5 and v6 type
// their `types` argument as a mutable `TypedDataField[]`, which a
// `readonly` tuple cannot be passed to, while viem needs the literal
// `type` strings to infer the message shape. A mutable literal tuple
// satisfies both.
/**
 * EIP-712 typed data for a POL permit, ready to pass to your wallet for signing.
 *
 * Returned by `StakingClient.pol.preparePermit`. Sign it with your own
 * wallet client, for example viem's `walletClient.signTypedData` or ethers'
 * `signer.signTypedData`, which accept these fields directly. Then split the
 * signature with {@link splitSignature} and pass the parts to
 * `ValidatorShare.delegateWithPermit`, which delegates POL without a separate
 * approval transaction. `types` does not list `EIP712Domain`, because the
 * wallet libraries derive it from `domain`.
 *
 * Example, the whole of `examples/staking-permit.ts`:
 *
 * {@includeCode ../../examples/staking-permit.ts}
 * @group Permit (EIP-2612)
 */
export interface PermitTypedData {
  /** The POL token's EIP-712 domain: its name, version, chain id and contract address, read from the token. Pass it to your wallet unchanged. */
  domain: PermitDomain;
  /** The EIP-712 type definition of the permit being signed: the five fields `owner`, `spender`, `value`, `nonce` and `deadline` with their Solidity types. Pass it to your wallet unchanged. */
  types: {
    Permit: [
      { name: 'owner'; type: 'address' },
      { name: 'spender'; type: 'address' },
      { name: 'value'; type: 'uint256' },
      { name: 'nonce'; type: 'uint256' },
      { name: 'deadline'; type: 'uint256' }
    ];
  };
  /** The name of the struct being signed. Always `'Permit'`. */
  primaryType: 'Permit';
  /** The permit values being signed. */
  message: PermitMessage;
}

/**
 * The v, r and s parts of a permit signature, in the form the permit delegation call takes.
 *
 * Returned by {@link splitSignature}. Copy its three fields into the
 * {@link DelegateWithPermitParams} you pass to
 * `ValidatorShare.delegateWithPermit`.
 * @group Permit (EIP-2612)
 */
export interface PermitSignature {
  /** Recovery value; a raw 0 or 1 from the wallet is returned as 27 or 28. */
  v: number;
  /** First 32 bytes of the signature, as 0x-prefixed hex. */
  r: Hex;
  /** Second 32 bytes of the signature, as 0x-prefixed hex. */
  s: Hex;
}

/**
 * A fresh object per call: the returned typed data is mutable, so a
 * shared constant would let one consumer's edit change every later
 * permit's digest.
 */
function permitTypes(): PermitTypedData['types'] {
  return {
    Permit: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
}

/** Assemble EIP-2612 permit typed data from already-resolved inputs. */
export function buildPermitTypedData(params: {
  domain: PermitDomain;
  owner: Hex;
  spender: Hex;
  value: bigint;
  nonce: bigint;
  deadline: bigint;
}): PermitTypedData {
  return {
    domain: params.domain,
    types: permitTypes(),
    primaryType: 'Permit',
    message: {
      owner: params.owner,
      spender: params.spender,
      value: params.value,
      nonce: params.nonce,
      deadline: params.deadline
    }
  };
}

const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;

// The `v < 27` lift is the same normalisation the 3.x staking plugin applied.
/**
 * Splits a 65-byte permit signature into the v, r and s values the permit delegation call takes.
 *
 * Call it on the signature your wallet returns after signing the typed data
 * from `StakingClient.pol.preparePermit`, then pass the result's fields to
 * `ValidatorShare.delegateWithPermit`.
 * Some signers (hardware wallets, a few RPC providers) return `v` as a raw
 * recovery id of 0 or 1; the contract expects 27 or 28, so any `v` below 27
 * has 27 added. Throws `InvalidHexStringError` when the input is not exactly
 * 65 bytes of 0x-prefixed hex. The function makes no network call.
 *
 * Import it from `@polygonlabs/maticjs/staking`. Example, the whole of `examples/staking-permit.ts`:
 *
 * {@includeCode ../../examples/staking-permit.ts}
 * @param sig - The wallet's signature of the typed data `preparePermit` returned (your wallet's `signTypedData`): a 0x-prefixed hex string of 65 bytes (132 characters including `0x`).
 * @returns The signature's `v`, `r` and `s`, with `v` normalised to 27 or above.
 * @group Permit (EIP-2612)
 */
export function splitSignature(sig: Hex): PermitSignature {
  if (!SIGNATURE_PATTERN.test(sig)) {
    throw new InvalidHexStringError(
      'Permit signature must be a 65-byte 0x-prefixed hex string (r ‖ s ‖ v)',
      { info: { length: sig.length } }
    );
  }
  const body = sig.slice(2);
  const r: Hex = `0x${body.slice(0, 64)}`;
  const s: Hex = `0x${body.slice(64, 128)}`;
  const rawV = Number.parseInt(body.slice(128, 130), 16);
  return { v: rawV < 27 ? rawV + 27 : rawV, r, s };
}
