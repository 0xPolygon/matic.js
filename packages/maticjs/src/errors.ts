import { VError } from '@polygonlabs/verror';

import type { Hex, Receipt } from './adapter.js';
import type { ReplacementReason } from './internal/confirmation.js';
import type { Network } from './networks.js';
import type { DepositStatus } from './pos/bridge-status.js';

import { redactDeep, redactTokens, sanitiseError } from './adapters/sanitise.js';

/**
 * # Error model
 *
 * Every failure the SDK raises is a named `VError` subclass. There are two
 * families:
 *
 * - **Condition errors** say *what* went wrong (`TransactionRevertedError`,
 *   `BurnTxNotCheckpointedError`, …). Each carries a typed `info` payload.
 * - **Operation errors** say *which public SDK call* failed (`ExitError`,
 *   `DepositError`, …). Public methods throw one of these, with the condition
 *   error as its `cause`.
 *
 * Only conditions the SDK detects itself are raised this way. An error
 * thrown by the wallet, the RPC node or the client library (ethers, viem) is
 * not the SDK's: public methods and `confirmed()` rethrow it unchanged, the
 * same object, so the consumer handles it as that library documents.
 *
 * Recognise errors by `name` through the cause chain, never by `instanceof`:
 * a bundler that ends up with two copies of this package, or an error that
 * went through `JSON.stringify`, breaks `instanceof` but keeps `name`. That
 * is what the per-class `find` / `has` finders, {@link isMaticjsError} and
 * {@link rootCause} do.
 */

// ─── Names ──────────────────────────────────────────────────────────────────

// The name lists are values (not just a union type) so `MATICJS_ERROR_NAMES`
// can answer "is this one of ours?" at runtime for errors from another copy
// of the package, where `instanceof` cannot.
const CONDITION_NAMES = [
  'AllowedOnRootError',
  'AllowedOnChildError',
  'BurnTxNotCheckpointedError',
  'Eip1559NotSupportedError',
  'ProofApiNotSetError',
  'InvalidTokenTypeError',
  'ContractNotAvailableOnNetworkError',
  'TxOptionNotObjectError',
  'UnsupportedNetworkError',
  'Web3ClientNotInitializedError',
  'InvalidHexStringError',
  'NegativeBigNumberError',
  'InvalidNumericValueError',
  'BufferTypeRequiredError',
  'UnsupportedKeccakBitWidthError',
  'MerkleTreeRequiresLeavesError',
  'MerkleTreeDepthExceededError',
  'StateSyncedEventNotFoundError',
  'ProofNodeKeyMismatchError',
  'ReceiptsRootMismatchError',
  'TransactionHashRequiredError',
  'TransactionNotFoundError',
  'TransactionRevertedError',
  'TransactionReplacedError',
  'FeeEstimationFailedError',
  'HttpRequestFailedError',
  'BatchSizeLimitExceededError',
  'LogNotFoundInReceiptError',
  'NegativeIndexError',
  'IndexOutOfBoundsError',
  'BridgeEventDecodeFailedError',
  'AdapterResultMismatchError',
  'NullSpenderAddressError',
  'OnlyAllowedOnMainnetError',
  'PermitNotSupportedError',
  'UntrustedPredicateError',
  'CheckpointRangeInvalidError',
  'DepositNotReplayableError',
  'ExitNotStartedError',
  'ExitQueueEmptyError',
  'ExitGasLimitTooLowError',
  'NativeBurnValueMismatchError',
  'ChildBurnValueNotAllowedError'
] as const;

const OPERATION_NAMES = [
  'InitError',
  'AddressLookupError',
  'TokenReadError',
  'CheckpointReadError',
  'BridgeStatusError',
  'ProofBuildError',
  'ApproveError',
  'DepositError',
  'WithdrawStartError',
  'ExitError',
  'TransferError',
  'ConfirmationError',
  'StakingReadError',
  'StakingWriteError',
  'PermitError'
] as const;

/**
 * The name of any condition error class, the kind of error that says what went wrong.
 *
 * Use it to type a variable or a switch that holds the `name` of an error you received.
 * @group Errors
 * @category Checking errors
 */
export type MaticjsConditionName = (typeof CONDITION_NAMES)[number];
/**
 * The name of any operation error class, the kind of error that says which public method failed.
 *
 * Use it to type a variable or a switch that holds the `name` of an error you received.
 * @group Errors
 * @category Checking errors
 */
export type MaticjsOperationName = (typeof OPERATION_NAMES)[number];
/**
 * The name of any error class this package raises, condition or operation.
 *
 * Use it to type a variable or a switch that holds the `name` of an error you received.
 * @group Errors
 * @category Checking errors
 */
export type MaticjsErrorName = MaticjsConditionName | MaticjsOperationName;

/**
 * The set of every error class name this package raises, for checking a name at runtime.
 *
 * Test a name with `MATICJS_ERROR_NAMES.has(name)`, for example on an error read back from a log or from JSON, where you cannot use the class itself. To test an error object, use {@link isMaticjsError}, which also walks the cause chain.
 * @group Errors
 * @category Checking errors
 */
export const MATICJS_ERROR_NAMES: ReadonlySet<MaticjsErrorName> = new Set<MaticjsErrorName>([
  ...CONDITION_NAMES,
  ...OPERATION_NAMES
]);

// String-keyed twins of the sets above: `ReadonlySet<MaticjsErrorName>.has`
// only accepts the union, and the value being tested is any string.
const ALL_NAME_SET: ReadonlySet<string> = new Set<string>(MATICJS_ERROR_NAMES);
const OPERATION_NAME_SET: ReadonlySet<string> = new Set<string>(OPERATION_NAMES);

/**
 * The 3.x `ERROR_TYPE` strings, verbatim, because consumers that switch on
 * `err.type` must keep matching byte for byte. Only conditions the 4.0 SDK
 * can still raise are listed: the 3.x `allowed_on_non_native_token` condition
 * no longer exists. `transation_object_not_object` keeps its 3.x typo.
 * @hidden
 */
export type LegacyErrorType =
  | 'allowed_on_root'
  | 'allowed_on_child'
  | 'proof_api_not_set'
  | 'transation_object_not_object'
  | 'burn_tx_not_checkpointed'
  | 'eip-1559_not_supported'
  | 'null_spender_address'
  | 'allowed_on_mainnet'
  | 'bridge_adapter_address_not_passed';

// ─── Shared helpers ─────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * Yields `err` and then each `.cause` below it. Follows any object-valued
 * `cause`, not only `Error` ones, so a chain that went through
 * `JSON.parse(JSON.stringify(err))` (where every link is a plain object) is
 * walked the same way as a live one.
 */
function* causeChain(err: unknown): Generator<Record<string, unknown>> {
  const seen = new Set<unknown>();
  let node = err;
  while (isRecord(node) && !seen.has(node)) {
    seen.add(node);
    yield node;
    node = node['cause'];
  }
}

/**
 * Copy of `value` that `JSON.stringify` cannot throw on: a bigint (a
 * receipt in `info` carries them) becomes its decimal string, an `Error`
 * becomes a plain object of its name, message and own fields (a bare
 * `Error` serialises as `{}` and would hide them), and a reference back to
 * an enclosing object becomes `'[Circular]'`. Walks arrays, plain objects
 * and errors; other class instances are left to their own `toJSON`.
 */
const toJsonSafe = (value: unknown, ancestors: Set<object> = new Set()): unknown => {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object' || value === null) return value;
  if (ancestors.has(value)) return '[Circular]';
  const proto: unknown = Object.getPrototypeOf(value);
  const isPlain = proto === Object.prototype || proto === null;
  if (!isPlain && !Array.isArray(value) && !(value instanceof Error)) return value;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => toJsonSafe(entry, ancestors));
    const fields = Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, toJsonSafe(entry, ancestors)])
    );
    return value instanceof Error
      ? { name: value.name, message: value.message, ...fields }
      : fields;
  } finally {
    ancestors.delete(value);
  }
};

// ─── Shared plumbing ────────────────────────────────────────────────────────
//
// Every class extends VError directly and calls these helpers, rather than
// sharing a base class: a base would be one more type consumers could test
// with `instanceof`, which is exactly the check that breaks across package
// copies. Recognition goes through names only.

/**
 * The general shape of the info payload every error in this package carries: an object of named details.
 *
 * Each error class narrows it to its own type, so read `err.info` through the class's `find` to get typed fields.
 * @group Errors
 * @category Checking errors
 */
export type ErrorInfo = Record<string, unknown>;

/** Options a condition-error constructor takes.
 * @hidden
 */
export interface ErrorOptions<I extends ErrorInfo> {
  info?: I;
  cause?: Error;
}

/** Options for a condition error whose `info` is always present.
 * @hidden
 */
export interface RequiredInfoErrorOptions<I extends ErrorInfo> {
  info: I;
  cause?: Error;
}

/** Replaces an own property VError set, keeping its enumerability. */
const replaceOwn = ({ target, key, value }: { target: object; key: string; value: unknown }) => {
  const enumerable = Object.getOwnPropertyDescriptor(target, key)?.enumerable ?? false;
  Object.defineProperty(target, key, { value, enumerable, writable: true, configurable: true });
};

/**
 * Runs at the end of every constructor. Library messages, and the objects
 * libraries hang off their errors, often embed the RPC URL with its
 * `?token=` secret, and whatever the error holds is printed by
 * `console.error` (`util.inspect`), `VError.fullStack` and loggers. So the
 * error is made secret-free before anyone can see it: the cause is
 * replaced by a redacted copy (identity with the thrown object is given up
 * for this), the message, `shortMessage` and every string in `info` are
 * redacted, and the stack is recaptured so its header carries the redacted
 * message. `info` keeps its shape and bigints; only strings change.
 */
const sealMessage = ({
  error,
  constructorOpt,
  appendRootCause = false
}: {
  error: VError;
  constructorOpt: NewableFunction;
  appendRootCause?: boolean;
}): void => {
  if (error.cause !== undefined) {
    replaceOwn({ target: error, key: 'cause', value: sanitiseError(error.cause) });
  }
  error.message = redactTokens(error.message);
  if (appendRootCause) {
    error.message = withRootMessage({ message: error.message, cause: error.cause });
  }
  replaceOwn({ target: error, key: 'shortMessage', value: redactTokens(error.shortMessage) });
  const info = redactDeep(error.info);
  if (isRecord(info)) replaceOwn({ target: error, key: 'info', value: info });
  // V8-only API, absent in Safari and Firefox. Those engines' `stack` holds
  // frames only, never the message, so skipping the recapture there leaks
  // nothing.
  if ('captureStackTrace' in Error && typeof Error.captureStackTrace === 'function') {
    Error.captureStackTrace(error, constructorOpt);
  }
};

/**
 * Every class's `toJSON`. VError's own `toJSON` already emits `name`; this
 * adds the legacy `type` of this error and of each error below it, makes
 * the output safe to stringify (see `toJsonSafe`), and redacts `?token=`
 * in every nested string, including causes VError's URL sanitiser does not
 * recognise.
 *
 * The `type`s are copied from the live chain because, when the chain holds
 * an RPC fetch error, VError serialises plain-`Error` copies of every link
 * and those copies carry no `type`. Both chains follow `cause` one `Error`
 * at a time, so they line up link for link.
 */
const safeJSON = ({
  error,
  json
}: {
  error: Error;
  json: Record<string, unknown>;
}): Record<string, unknown> => {
  const out = toJsonSafe(json);
  if (!isRecord(out)) return json;
  const seen = new Set<unknown>();
  let live: unknown = error;
  let link: unknown = out;
  while (isRecord(live) && isRecord(link) && !seen.has(live)) {
    seen.add(live);
    const type = live['type'];
    if (typeof type === 'string' && link['type'] === undefined) link['type'] = type;
    live = live['cause'];
    link = link['cause'];
  }
  const safe = redactDeep(out);
  return isRecord(safe) ? safe : out;
};

// ─── Finders ────────────────────────────────────────────────────────────────

/** The instance shape every class in this module has. */
type MaticjsErrorInstance = Error & { readonly name: MaticjsErrorName; readonly info: ErrorInfo };

/**
 * The error a class's find method returns: the fields of the matching error in the cause chain, typed for that class.
 *
 * You get one from a static `find`, such as `BurnTxNotCheckpointedError.find(err)`, which returns it or `null`. The fields are the ones that survive a second copy of this package or a JSON round-trip, so it is safe to read from either.
 *
 * The type describes the live error. After a JSON round-trip every bigint
 * in `info` (a receipt's `blockNumber`, for example) is a decimal string,
 * because JSON has no bigint; convert with `BigInt(value)` when reading a
 * parsed error.
 *
 * Recognition is by name plus an object-valued `info`; for an operation
 * error, `info.operation` and `info.mode` must also be strings. Your own
 * error class with a condition error's name (`TransactionNotFoundError`)
 * that carries an `info` object is indistinguishable from this package's,
 * and every `VError` subclass carries one (`info` defaults to `{}`), so give
 * your own classes other names.
 * @group Errors
 * @category Checking errors
 */
export type FoundError<E extends MaticjsErrorInstance> = {
  /** The error class name, such as `BurnTxNotCheckpointedError`. */
  readonly name: E['name'];
  /** The error message. */
  readonly message: string;
  /** The class's typed info payload. */
  readonly info: E['info'];
  /** The short snake_case type code, such as `burn_tx_not_checkpointed`, on the classes that have one. */
  readonly type?: E extends { readonly type: infer T } ? T : undefined;
  /** The next error down the cause chain, if any. */
  readonly cause?: unknown;
};

/**
 * An operation error's `info` names the public call and its mode. Checked
 * because `@polygonlabs/verror` gives every instance `info = {}`, so an
 * object-valued `info` alone does not tell a consumer's own `DepositError`
 * apart from the SDK's.
 */
const hasOperationInfo = (info: unknown): boolean =>
  isRecord(info) && typeof info['operation'] === 'string' && typeof info['mode'] === 'string';

/**
 * The one shape test behind `find`, `has`, {@link isMaticjsError} and
 * `withOperation`'s collapse: one of this package's names, a string
 * message, an object-valued `info` and, for an operation name, the
 * operation fields in it. Every SDK error has these, live or read back
 * from JSON; requiring `info` is what keeps out library errors that share a
 * generic name, such as viem's own `TransactionNotFoundError`.
 */
const hasMaticjsShape = (value: Record<string, unknown>): boolean => {
  const name = value['name'];
  if (typeof name !== 'string' || !ALL_NAME_SET.has(name)) return false;
  if (typeof value['message'] !== 'string' || !isRecord(value['info'])) return false;
  return !OPERATION_NAME_SET.has(name) || hasOperationInfo(value['info']);
};

const isFound = <E extends MaticjsErrorInstance>(
  value: Record<string, unknown>,
  name: E['name']
): value is FoundError<E> => value['name'] === name && hasMaticjsShape(value);

/** `find` for one class: the first link in the cause chain with its name. */
const finderFor =
  <E extends MaticjsErrorInstance>(name: E['name']) =>
  (err: unknown): FoundError<E> | null => {
    for (const link of causeChain(err)) {
      if (isFound<E>(link, name)) return link;
    }
    return null;
  };

/** `has` for one class: exactly `find(err) !== null`. */
const hasFor = (name: MaticjsErrorName) => {
  const find = finderFor(name);
  return (err: unknown): boolean => find(err) !== null;
};

// ─── Condition errors ───────────────────────────────────────────────────────

/**
 * The result of JavaScript's typeof operator, recorded in an error's info when a value had the wrong type.
 *
 * You never create one; read it from fields such as `info.received` to see what kind of value the library got.
 * @group Errors
 * @category Error details
 */
export type TypeOfResult =
  | 'string'
  | 'number'
  | 'bigint'
  | 'boolean'
  | 'symbol'
  | 'undefined'
  | 'object'
  | 'function';

/**
 * The info payload of an error that carries no details: an empty object.
 * @group Errors
 * @category Error details
 */
export type EmptyInfo = Record<string, never>;

/**
 * Details of an AllowedOnRootError or AllowedOnChildError: which method was called on which token object.
 * @group Errors
 * @category Error details
 */
export type ChainSideInfo = {
  /** Name of the method that was called, such as `deposit` or `startWithdraw`. */
  action: string;
  /** True when the token object is for Ethereum, false when it is for Polygon. */
  isParent: boolean;
  /** Address of the token object's contract, 0x-prefixed. */
  tokenAddress: Hex;
};
/**
 * Details of a BurnTxNotCheckpointedError: the burn and how far the checkpoints on Ethereum have reached.
 * @group Errors
 * @category Error details
 */
export type BurnTxNotCheckpointedInfo = {
  /** Hash of the burn transaction on Polygon; present when the error comes from building an exit proof. */
  burnTxHash?: string;
  /** Last Polygon block number covered by a checkpoint, as a decimal string; present together with `burnTxHash`. */
  lastChildBlock?: string;
  /** Polygon block number that holds the burn; present together with `burnTxHash`. */
  txBlockNumber?: number;
  /** Polygon block number that was searched for among the checkpoints, as a decimal string; present when no checkpoint was found for it. */
  childBlockNumber?: string;
};
/**
 * Details of a TxOptionNotObjectError: which method got the bad options and what they were.
 * @group Errors
 * @category Error details
 */
export type TxOptionNotObjectInfo = {
  /** Name of the method whose options argument was invalid. */
  method: string;
  /** What was passed: its `typeof`, or `'null'` or `'array'`. */
  received: string;
};
/**
 * Details of an Eip1559NotSupportedError: the chain that does not take EIP-1559 fees.
 * @group Errors
 * @category Error details
 */
export type Eip1559NotSupportedInfo = {
  /** Chain id of the chain the write targeted. */
  chainId: number;
  /** True when that chain is Ethereum, false when it is Polygon. */
  isParent: boolean;
};
/**
 * Details of an InvalidTokenTypeError: the token that is not mapped on the PoS bridge.
 * @group Errors
 * @category Error details
 */
export type InvalidTokenTypeInfo = {
  /** Ethereum address of the token that was looked up, 0x-prefixed. */
  tokenAddress: string;
};
/**
 * Details of a ContractNotAvailableOnNetworkError: which contract is missing and for which call; every field is optional.
 * @group Errors
 * @category Error details
 */
export type ContractNotAvailableOnNetworkInfo = {
  /** Name of the method that needed the contract, such as `depositWithGas`; present when a token method needs the GasSwapper. */
  action?: string;
  /** Address of the ERC-1155 token, 0x-prefixed; present when no mintable predicate is configured for `approveAllForMintable`. */
  tokenAddress?: Hex;
  /** Name of the contract, such as `GasSwapper`; present when its address disappeared from the address index after `init`. */
  contract?: string;
  /** The network being initialised, `mainnet` or `amoy`; present when a client's `init` found contracts missing. */
  network?: Network;
  /** Names of the contracts the address index lacks; present together with `network`. */
  missing?: readonly string[];
};
/**
 * Details of an UnsupportedNetworkError: the chain the write needed and the chain the wallet is on.
 * @group Errors
 * @category Error details
 */
export type UnsupportedNetworkInfo = {
  /** Chain id the write targets. */
  expected: number;
  /** Chain id the signing wallet reported. */
  actual: number;
};
/**
 * Details of a Web3ClientNotInitializedError.
 * @group Errors
 * @category Error details
 */
export type Web3ClientNotInitializedInfo = {
  /** JSON-RPC method the call needed to send; present only when the ethers provider has no `send` method. */
  method?: string;
};
/**
 * Details of an InvalidHexStringError; which fields are present depends on the check that failed.
 * @group Errors
 * @category Error details
 */
export type InvalidHexStringInfo = {
  /** Length in characters of the offending string; present when its length was wrong. */
  length?: number;
  /** Name of the argument, such as `burnTxHash` or `confirmTxHash`, for a Plasma status check; for an internal hashing input, the string itself. */
  arg?: string;
  /** `typeof` the value; present when it was not a string at all. */
  received?: TypeOfResult;
  /** The offending string (the first 80 characters for a hash argument). */
  value?: string;
  /** JSON-RPC method whose response was malformed, such as `eth_getTransactionCount`; present only for a bad RPC response. */
  method?: string;
  /** That RPC response, as a string; present together with `method`. */
  response?: string;
};
/**
 * Details of a NegativeBigNumberError: the negative value.
 * @group Errors
 * @category Error details
 */
export type NegativeBigNumberInfo = {
  /** The value that was refused, as a decimal string. */
  value: string;
};
/**
 * Details of an InvalidNumericValueError; which fields are present depends on the check that failed.
 * @group Errors
 * @category Error details
 */
export type InvalidNumericValueInfo = {
  /** `typeof` the value; present when it was not a number at all. */
  received?: TypeOfResult;
  /** The number that was refused, such as a `chainIds` entry or a value decoded from a contract read. */
  value?: number;
  /** JSON-RPC method whose response was invalid, such as `eth_getBlockByNumber`; present only for a bad RPC response. */
  method?: string;
  /** That RPC response, as a string; present together with `method`. */
  response?: string;
  /** The ERC-721 index that was not an integer or was repeated. */
  index?: number;
  /** The `proofConcurrency` value from the client config; present when it was not a positive integer. */
  proofConcurrency?: number;
};
/**
 * Details of a BufferTypeRequiredError: what kind of value the byte conversion got.
 * @group Errors
 * @category Error details
 */
export type BufferTypeRequiredInfo = {
  /** `typeof` the value that could not be converted to bytes. */
  received: TypeOfResult;
};
/**
 * Details of an UnsupportedKeccakBitWidthError: the bit width that was asked for.
 * @group Errors
 * @category Error details
 */
export type UnsupportedKeccakBitWidthInfo = {
  /** The Keccak output size requested, in bits. */
  bits: number;
};
/**
 * Details of a MerkleTreeDepthExceededError: how deep the tree would have to be.
 * @group Errors
 * @category Error details
 */
export type MerkleTreeDepthExceededInfo = {
  /** Number of levels the Merkle tree would need. */
  depth: number;
};
/**
 * Details of a TransactionNotFoundError or StateSyncedEventNotFoundError: the transaction concerned.
 * @group Errors
 * @category Error details
 */
export type TransactionHashInfo = {
  /** Hash of the transaction, 0x-prefixed. */
  transactionHash: string;
};
/**
 * Details of a ProofNodeKeyMismatchError: the receipt the proof was built for.
 * @group Errors
 * @category Error details
 */
export type ProofNodeKeyMismatchInfo = {
  /** Position of the transaction within its block. */
  transactionIndex: number;
};
/**
 * Details of a ReceiptsRootMismatchError: the block and the two receipts roots that differ.
 * @group Errors
 * @category Error details
 */
export type ReceiptsRootMismatchInfo = {
  /** Number of the block whose receipts were checked. */
  blockNumber: number;
  /** Hash of that block, 0x-prefixed. */
  blockHash: string;
  /** Receipts root in the block header, 0x-prefixed. */
  expectedReceiptsRoot: string;
  /** Receipts root rebuilt from the receipts the RPC node returned, 0x-prefixed. */
  computedReceiptsRoot: string;
};
/**
 * Details of a TransactionHashRequiredError: the status check that was missing its hash.
 * @group Errors
 * @category Error details
 */
export type TransactionHashRequiredInfo = {
  /** Topic hash of the withdrawal event the status check looks for, 0x-prefixed. */
  eventSignature: string;
  /** The token index passed; present for `getWithdrawStatusOnIndex`. */
  index?: number;
  /** The token indices passed; present for the many-index status check. */
  indices?: readonly number[];
};
/**
 * Details of a TransactionRevertedError: the reverted transaction and its receipt.
 * @group Errors
 * @category Error details
 */
export type TransactionRevertedInfo = {
  /** Hash of the reverted transaction, 0x-prefixed. */
  transactionHash: Hex;
  /** Its receipt, with status `reverted`, block number and gas used. */
  receipt: Receipt;
};
/**
 * Details of a TransactionReplacedError: your transaction and the one that was mined at its nonce instead.
 * @group Errors
 * @category Error details
 */
export type TransactionReplacedInfo = {
  /** Hash of the transaction you sent, 0x-prefixed. */
  transactionHash: Hex;
  /** Hash of the transaction that was mined at its nonce, 0x-prefixed. */
  replacementHash: Hex;
  /** How it was replaced: `cancelled` or `replaced`. */
  reason: ReplacementReason;
  /** Receipt of the transaction that was mined at the nonce. */
  receipt: Receipt;
};
/**
 * Details of a FeeEstimationFailedError: the fee read that failed.
 * @group Errors
 * @category Error details
 */
export type FeeEstimationFailedInfo = {
  /** JSON-RPC method used to read the fee, `eth_maxPriorityFeePerGas`. */
  method: string;
  /** Chain id of the chain the write targets. */
  chainId: number;
  /** The node's malformed response, as a string; absent when the provider could not send the request at all. */
  response?: string;
};
/**
 * Details of an HttpRequestFailedError; which fields are present depends on where the request failed.
 * @group Errors
 * @category Error details
 */
export type HttpRequestFailedInfo = {
  /** The URL requested, with any `?token=` secret redacted. */
  url?: string;
  /** HTTP status code; present when the server answered with an error status or a body that is not JSON. */
  status?: number;
  /** HTTP status text; present when the server answered with an error status. */
  statusText?: string;
  /** The first 200 characters of the response body, redacted; present together with `status`. */
  bodySnippet?: string;
  /** The response's content type; present when the body was not JSON. */
  contentType?: string;
  /** Name of the proof API response field that was invalid, or `range` when the returned block range does not hold the burn. */
  field?: string;
  /** The invalid value of that field. */
  value?: string;
  /** First Polygon block of the block range the proof API returned, as a decimal string. */
  start?: string;
  /** Last Polygon block of that range, as a decimal string. */
  end?: string;
  /** Number of 32-byte words the proof API's fast Merkle proof should have had. */
  expectedWords?: number;
  /** The first 80 characters of the malformed Merkle proof. */
  proof?: string;
  /** The first 80 characters of the malformed exit payload. */
  payload?: string;
  /** The non-Error value thrown during a background refresh of the address index; present only in errors passed to `onAddressRefreshError`. */
  raw?: unknown;
};
/**
 * Details of a BatchSizeLimitExceededError: how many items were given and how many are allowed.
 * @group Errors
 * @category Error details
 */
export type BatchSizeLimitExceededInfo = {
  /** Number of token ids or indices passed. */
  count: number;
  /** Least number allowed, 1; present for index lists. */
  min?: number;
  /** Most allowed in one call, 20. */
  max: number;
};
/**
 * Details of a LogNotFoundInReceiptError: the event that was looked for and the transaction searched.
 * @group Errors
 * @category Error details
 */
export type LogNotFoundInReceiptInfo = {
  /** Topic hash of the event the library looked for, 0x-prefixed. */
  eventSignature: string;
  /** Hash of the burn transaction whose receipt was searched, 0x-prefixed. */
  transactionHash: string;
};
/**
 * Details of a NegativeIndexError: the index that was refused.
 * @group Errors
 * @category Error details
 */
export type NegativeIndexInfo = {
  /** The negative index passed. */
  index: number;
};
/**
 * Details of an IndexOutOfBoundsError: the index passed and how many tokens the burn holds.
 * @group Errors
 * @category Error details
 */
export type IndexOutOfBoundsInfo = {
  /** The index passed. */
  index: number;
  /** Number of matching token logs in the burn transaction; valid indices are 0 to this minus one. */
  available: number;
};
/**
 * Details of a BridgeEventDecodeFailedError; which fields are present depends on what failed to decode.
 * @group Errors
 * @category Error details
 */
export type BridgeEventDecodeFailedInfo = {
  /** Name of the value that was out of range, such as `eip712Domain.chainId` of the staking token. */
  field?: string;
  /** Path of the address-index entry that was missing or not an address. */
  key?: string;
  /**
   * An ABI type the library could not encode.
   * @hidden
   */
  type?: string;
  /**
   * Comma-separated ABI types that were passed to an encoder that does not support them.
   * @hidden
   */
  types?: string;
  /** Number or hash of a block the RPC node did not return. */
  blockNumberOrHash?: string;
  /**
   * Number of parameters passed to an encoder that expected a different number.
   * @hidden
   */
  count?: number;
  /**
   * Length of the data that could not be decoded: elements of a contract result, or hex characters.
   * @hidden
   */
  length?: number;
  /**
   * Least length the decoder expected, when it records one.
   * @hidden
   */
  minLength?: number;
  /**
   * Number of values passed to the ABI encoder; present together with `typeCount`.
   * @hidden
   */
  valueCount?: number;
  /**
   * Number of ABI types passed to the ABI encoder.
   * @hidden
   */
  typeCount?: number;
  /** `typeof` a value that had the wrong type, such as the address index body or an entry in it. */
  received?: TypeOfResult;
  /**
   * `typeof` a decoded value, when the decoder records one.
   * @hidden
   */
  valueType?: TypeOfResult;
  /**
   * `typeof` a RootChain checkpoint result that was neither an array nor an object.
   * @hidden
   */
  resultType?: TypeOfResult;
  /**
   * `typeof` an argument the internal hash could not pack.
   * @hidden
   */
  argType?: TypeOfResult;
  /**
   * `typeof` the first of two bytes32 values that should have been strings.
   * @hidden
   */
  a?: TypeOfResult;
  /**
   * `typeof` the second of those two values.
   * @hidden
   */
  b?: TypeOfResult;
};
/**
 * Details of an AdapterResultMismatchError: which contract output did not match the ABI, and how.
 * @group Errors
 * @category Error details
 */
export type AdapterResultMismatchInfo = {
  /** The contract method that was read. */
  method: string;
  /** The output, as `method.<output name>` or `method.<index>` (an array element adds `[i]`). */
  field: string;
  /** The ABI type the output declares, such as `bool`, `uint256` or `address[]`. */
  expectedType: string;
  /** `typeof` the value the adapter returned. */
  receivedType: TypeOfResult;
  /** Length of the returned array; present only when the ABI declares an array or tuple of a size the result did not have. */
  length?: number;
  /** Least length the ABI requires; present together with `length`. */
  minLength?: number;
};
/**
 * Details of a NullSpenderAddressError: the Polygon token the call was made on.
 * @group Errors
 * @category Error details
 */
export type NullSpenderAddressInfo = {
  /** Address of the token on Polygon, 0x-prefixed. */
  tokenAddress: Hex;
};
/**
 * Details of an OnlyAllowedOnMainnetError: the chain the Ethereum side is on.
 * @group Errors
 * @category Error details
 */
export type OnlyAllowedOnMainnetInfo = {
  /** Chain id the Ethereum-side adapter reported; the method needs 1. */
  chainId: number;
};
/**
 * Details of a PermitNotSupportedError: the token and the method that needed a permit.
 * @group Errors
 * @category Error details
 */
export type PermitNotSupportedInfo = {
  /** Name of the staking token, `MaticToken` or `PolToken`. */
  token: string;
  /** The method that needed permit support, `preparePermit` or `getNonce`. */
  method: string;
};
/**
 * Details of an UntrustedPredicateError: the token and the predicate address that was refused.
 * @group Errors
 * @category Error details
 */
export type UntrustedPredicateInfo = {
  /** Ethereum address of the token, 0x-prefixed. */
  tokenAddress: string;
  /** The predicate address the RootChainManager returned, which the address index does not list. */
  predicate: string;
};
/**
 * Why a checkpoint's block range cannot hold the burn; when several checks fail, the first in this order is reported.
 *
 * The values are: `inverted`, the range ends before it starts; `not-containing`, the burn's block is outside the range; `too-large`, the range spans more than 65,536 blocks, more than any real checkpoint.
 * @group Errors
 * @category Error details
 */
export type CheckpointRangeInvalidReason = 'inverted' | 'not-containing' | 'too-large';
/**
 * Details of a CheckpointRangeInvalidError: the checkpoint's block range and the burn block it should hold.
 * @group Errors
 * @category Error details
 */
export type CheckpointRangeInvalidInfo = {
  /** First Polygon block of the checkpoint, as a decimal string. */
  start: string;
  /** Last Polygon block of the checkpoint, as a decimal string. */
  end: string;
  /** Polygon block number that holds the burn. */
  txBlockNumber: number;
  /** Which check failed. */
  reason: CheckpointRangeInvalidReason;
};
/**
 * Details of a DepositNotReplayableError: the deposit and the status the library read before refusing to replay it.
 * @group Errors
 * @category Error details
 */
export type DepositNotReplayableInfo = {
  /** Hash of the deposit transaction on Ethereum, 0x-prefixed. */
  transactionHash: string;
  /** The deposit's status, the same shape `getDepositStatus` returns; branch on it as you would there. */
  status: DepositStatus;
};
// Plasma bridge: the five errors only a Plasma call raises, and their info
// types. They stay in this file so the name arrays above and
// `isMaticjsError` keep one source of truth; the `./plasma` entry is where
// they are exported.

/**
 * Why the confirm transaction passed to a Plasma status check is not this burn's confirm.
 *
 * The values are: `no-exit-started-log`, its receipt has no exit-start log from the withdraw manager; `burn-block-mismatch`, the exit it started belongs to a burn in a different block; `exitor-mismatch`, the exit was started for a different account than the one that burned; `branch-mask-mismatch`, the exit is for a different transaction in the same block.
 * @group Errors
 * @category Error details
 */
export type ExitNotStartedReason =
  | 'no-exit-started-log'
  | 'burn-block-mismatch'
  | 'exitor-mismatch'
  | 'branch-mask-mismatch';
/**
 * Details of an ExitNotStartedError: the burn, the confirm transaction given for it, and why they do not match.
 * @group Errors
 * @category Error details
 */
export type ExitNotStartedInfo = {
  /** Hash of the burn transaction on Polygon, 0x-prefixed. */
  burnTxHash: string;
  /** Hash of the confirm transaction on Ethereum that was passed, 0x-prefixed. */
  confirmTxHash: string;
  /** Which check failed. */
  reason: ExitNotStartedReason;
};
/**
 * Details of an ExitQueueEmptyError: the tokens whose exit queues were empty.
 * @group Errors
 * @category Error details
 */
export type ExitQueueEmptyInfo = {
  /** Ethereum addresses of the tokens that were checked, one per token named; empty when none was given. */
  tokens: readonly string[];
};
/**
 * Details of an ExitGasLimitTooLowError: the gas limit passed and the least one accepted.
 * @group Errors
 * @category Error details
 */
export type ExitGasLimitTooLowInfo = {
  /** The gas limit passed, in gas units. */
  gasLimit: bigint;
  /** The least gas limit the library accepts for processing exits, in gas units. */
  minimum: bigint;
};
/**
 * Details of a NativeBurnValueMismatchError: the burn amount and the different value passed with it.
 * @group Errors
 * @category Error details
 */
export type NativeBurnValueMismatchInfo = {
  /** The amount being burned, in wei. */
  amount: bigint;
  /** The `options.value` passed, in wei. */
  value: bigint;
};
/**
 * Details of a ChildBurnValueNotAllowedError: the value that was refused.
 * @group Errors
 * @category Error details
 */
export type ChildBurnValueNotAllowedInfo = {
  /** The non-zero `options.value` passed, in wei. */
  value: bigint;
};

/**
 * A method that only works on Ethereum was called on a token object for
 * Polygon.
 *
 * What to do: Call the method on the token's Ethereum object, from
 * `client.parent.erc20(address)` (or `erc721` / `erc1155`), using the token's
 * Ethereum address. `info.action` names the method you called.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class AllowedOnRootError extends VError {
  override readonly name = 'AllowedOnRootError' as const;
  readonly type = 'allowed_on_root' as const;
  declare readonly info: ChainSideInfo;
  static readonly find = finderFor<AllowedOnRootError>('AllowedOnRootError');
  static readonly has = hasFor('AllowedOnRootError');
  constructor(message: string, options: RequiredInfoErrorOptions<ChainSideInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A method that only works on Polygon was called on a token object for
 * Ethereum.
 *
 * What to do: Call the method on the token's Polygon object, from
 * `client.child.erc20(address)` (or `erc721` / `erc1155`), using the token's
 * Polygon address. `info.action` names the method you called.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class AllowedOnChildError extends VError {
  override readonly name = 'AllowedOnChildError' as const;
  readonly type = 'allowed_on_child' as const;
  declare readonly info: ChainSideInfo;
  static readonly find = finderFor<AllowedOnChildError>('AllowedOnChildError');
  static readonly has = hasFor('AllowedOnChildError');
  constructor(message: string, options: RequiredInfoErrorOptions<ChainSideInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The burn transaction's Polygon block is not yet in a checkpoint on
 * Ethereum, so the withdrawal cannot be completed yet.
 *
 * What to do: Wait and retry: poll `getCheckpointStatus` (or the token's
 * `getWithdrawExitStatus`) until the burn is checkpointed, then call the exit
 * method again.
 *
 * Cause: none.
 *
 * It is raised while the exit proof is built, by the `completeWithdraw`
 * family and by `buildExitPayload`, wrapped in an `ExitError` or
 * `ProofBuildError`.
 * @group Errors
 * @category Condition errors
 */
export class BurnTxNotCheckpointedError extends VError {
  override readonly name = 'BurnTxNotCheckpointedError' as const;
  readonly type = 'burn_tx_not_checkpointed' as const;
  declare readonly info: BurnTxNotCheckpointedInfo;
  static readonly find = finderFor<BurnTxNotCheckpointedError>('BurnTxNotCheckpointedError');
  static readonly has = hasFor('BurnTxNotCheckpointedError');
  constructor(message: string, options?: ErrorOptions<BurnTxNotCheckpointedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * EIP-1559 fee options were passed for a write on a chain that the library
 * does not treat as supporting EIP-1559.
 *
 * What to do: Remove `maxFeePerGas` and `maxPriorityFeePerGas` from the
 * call's options and send it without them. `info.chainId` is the chain that
 * refused them.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class Eip1559NotSupportedError extends VError {
  override readonly name = 'Eip1559NotSupportedError' as const;
  readonly type = 'eip-1559_not_supported' as const;
  declare readonly info: Eip1559NotSupportedInfo;
  static readonly find = finderFor<Eip1559NotSupportedError>('Eip1559NotSupportedError');
  static readonly has = hasFor('Eip1559NotSupportedError');
  constructor(message: string, options: RequiredInfoErrorOptions<Eip1559NotSupportedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A fast-exit method was called on a client that has no proof generation API
 * URL configured.
 *
 * What to do: Set `proofGenerationApiUrl` in the client config, or call the
 * method without the fast path (for example `completeWithdraw` instead of
 * `completeWithdrawFast`).
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class ProofApiNotSetError extends VError {
  override readonly name = 'ProofApiNotSetError' as const;
  readonly type = 'proof_api_not_set' as const;
  declare readonly info: EmptyInfo;
  static readonly find = finderFor<ProofApiNotSetError>('ProofApiNotSetError');
  static readonly has = hasFor('ProofApiNotSetError');
  constructor(message: string, options?: ErrorOptions<EmptyInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The token address is not mapped on the PoS bridge, so there is no predicate
 * contract to approve or deposit through.
 *
 * What to do: Check that you passed the Ethereum address of a token that is
 * mapped to Polygon on the PoS bridge. `info.tokenAddress` is the address
 * that was looked up.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class InvalidTokenTypeError extends VError {
  override readonly name = 'InvalidTokenTypeError' as const;
  declare readonly info: InvalidTokenTypeInfo;
  static readonly find = finderFor<InvalidTokenTypeError>('InvalidTokenTypeError');
  static readonly has = hasFor('InvalidTokenTypeError');
  constructor(message: string, options: RequiredInfoErrorOptions<InvalidTokenTypeInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A contract the call needs has no address on the selected network, such as
 * the GasSwapper or a staking or Plasma contract.
 *
 * What to do: Call a method the network supports, or select a network that
 * has the contract. If you point the client at your own address index with
 * `addressIndexUrl`, add the contracts named in `info.missing`.
 *
 * Cause: none.
 *
 * It is raised by `depositWithGas` and `depositEtherWithGas` when the network
 * has no GasSwapper, by the ERC-1155 `approveAllForMintable` methods when no
 * mintable predicate is configured, and by `init` of the Plasma and staking
 * clients when the address index lacks their contracts.
 *
 * Its `type` string, `bridge_adapter_address_not_passed`, is a fixed
 * identifier and does not describe this condition. Recognise the error by its
 * class with `ContractNotAvailableOnNetworkError.has(err)`.
 * @group Errors
 * @category Condition errors
 */
export class ContractNotAvailableOnNetworkError extends VError {
  override readonly name = 'ContractNotAvailableOnNetworkError' as const;
  readonly type = 'bridge_adapter_address_not_passed' as const;
  declare readonly info: ContractNotAvailableOnNetworkInfo;
  static readonly find = finderFor<ContractNotAvailableOnNetworkError>(
    'ContractNotAvailableOnNetworkError'
  );
  static readonly has = hasFor('ContractNotAvailableOnNetworkError');
  constructor(message: string, options?: ErrorOptions<ContractNotAvailableOnNetworkInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A method's options argument was not a plain object, for example null, an
 * array or a string.
 *
 * What to do: Pass an object such as `{ from }`, or leave the argument out.
 * `info.method` names the method and `info.received` says what was passed.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class TxOptionNotObjectError extends VError {
  override readonly name = 'TxOptionNotObjectError' as const;
  readonly type = 'transation_object_not_object' as const;
  declare readonly info: TxOptionNotObjectInfo;
  static readonly find = finderFor<TxOptionNotObjectError>('TxOptionNotObjectError');
  static readonly has = hasFor('TxOptionNotObjectError');
  constructor(message: string, options: RequiredInfoErrorOptions<TxOptionNotObjectInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The signing wallet is connected to a different chain than the one the write
 * targets, so the transaction was not sent.
 *
 * What to do: Switch the wallet to chain `info.expected`, or use a wallet
 * connected to it, and call the method again.
 *
 * Cause: none.
 *
 * The wallet's chain is checked right before every write, so a user who
 * switches networks in their wallet between two calls can trigger this.
 * @group Errors
 * @category Condition errors
 */
export class UnsupportedNetworkError extends VError {
  override readonly name = 'UnsupportedNetworkError' as const;
  declare readonly info: UnsupportedNetworkInfo;
  static readonly find = finderFor<UnsupportedNetworkError>('UnsupportedNetworkError');
  static readonly has = hasFor('UnsupportedNetworkError');
  constructor(message: string, options: RequiredInfoErrorOptions<UnsupportedNetworkInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The adapter is missing something the call needs: a signer or account for a
 * write, or a JSON-RPC provider for bridge calls.
 *
 * What to do: For writes, pass `signer` to the ethers adapter or `wallet` to
 * the viem adapter (with viem, also `account`, or `from` on the call, when
 * the wallet has none), and connect an ethers signer to a provider. Building a
 * withdrawal proof sends raw JSON-RPC requests, so with ethers the adapter's
 * provider must have a `send` method: `JsonRpcProvider` and `BrowserProvider`
 * have one, `FallbackProvider` does not.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class Web3ClientNotInitializedError extends VError {
  override readonly name = 'Web3ClientNotInitializedError' as const;
  declare readonly info: Web3ClientNotInitializedInfo;
  static readonly find = finderFor<Web3ClientNotInitializedError>('Web3ClientNotInitializedError');
  static readonly has = hasFor('Web3ClientNotInitializedError');
  constructor(message: string, options?: ErrorOptions<Web3ClientNotInitializedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A value that must be a 0x-prefixed hex string was not one or had the wrong
 * length, such as a transaction hash or a permit signature.
 *
 * What to do: Check the hashes and signatures you passed: a transaction hash
 * is 0x and 64 hex digits, a permit signature 0x and 130. If `info.method` is
 * set, the RPC node returned a malformed response instead; pass `nonce` in
 * the options to skip that read.
 *
 * Cause: the hex parser's error when a hex string could not be converted to
 * bytes; none for the other checks.
 * @group Errors
 * @category Condition errors
 */
export class InvalidHexStringError extends VError {
  override readonly name = 'InvalidHexStringError' as const;
  declare readonly info: InvalidHexStringInfo;
  static readonly find = finderFor<InvalidHexStringError>('InvalidHexStringError');
  static readonly has = hasFor('InvalidHexStringError');
  constructor(message: string, options?: ErrorOptions<InvalidHexStringInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A negative number was given where the contract expects an unsigned integer,
 * such as an amount or a token id.
 *
 * What to do: Pass a value of zero or more. `info.value` is the value that
 * was refused.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class NegativeBigNumberError extends VError {
  override readonly name = 'NegativeBigNumberError' as const;
  declare readonly info: NegativeBigNumberInfo;
  static readonly find = finderFor<NegativeBigNumberError>('NegativeBigNumberError');
  static readonly has = hasFor('NegativeBigNumberError');
  constructor(message: string, options: RequiredInfoErrorOptions<NegativeBigNumberInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A number was invalid: a client config value, an ERC-721 index, or a numeric
 * value read from the chain.
 *
 * What to do: Fix the value named in `info`: `proofConcurrency` and
 * `chainIds` must be positive integers, and ERC-721 indices must be distinct
 * integers. If `info.method` or `info.response` is set, the RPC node returned
 * the bad value; for a nonce, pass `nonce` in the options.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class InvalidNumericValueError extends VError {
  override readonly name = 'InvalidNumericValueError' as const;
  declare readonly info: InvalidNumericValueInfo;
  static readonly find = finderFor<InvalidNumericValueError>('InvalidNumericValueError');
  static readonly has = hasFor('InvalidNumericValueError');
  constructor(message: string, options?: ErrorOptions<InvalidNumericValueInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A value the library was converting to bytes is not bytes, hex, a number or
 * a bigint.
 *
 * What to do: This points at malformed data from the RPC node or a bug in the
 * library: retry against another RPC endpoint, and report it if it persists.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class BufferTypeRequiredError extends VError {
  override readonly name = 'BufferTypeRequiredError' as const;
  declare readonly info: BufferTypeRequiredInfo;
  static readonly find = finderFor<BufferTypeRequiredError>('BufferTypeRequiredError');
  static readonly has = hasFor('BufferTypeRequiredError');
  constructor(message: string, options: RequiredInfoErrorOptions<BufferTypeRequiredInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The library asked its Keccak hash for a bit width other than 224, 256, 384
 * or 512.
 *
 * What to do: This is a bug in the library: report it with the error's
 * message.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class UnsupportedKeccakBitWidthError extends VError {
  override readonly name = 'UnsupportedKeccakBitWidthError' as const;
  declare readonly info: UnsupportedKeccakBitWidthInfo;
  static readonly find = finderFor<UnsupportedKeccakBitWidthError>(
    'UnsupportedKeccakBitWidthError'
  );
  static readonly has = hasFor('UnsupportedKeccakBitWidthError');
  constructor(message: string, options: RequiredInfoErrorOptions<UnsupportedKeccakBitWidthInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The library tried to build a Merkle tree with no leaves while building a
 * proof.
 *
 * What to do: The proof inputs were empty: retry the call, and report it if
 * it persists.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class MerkleTreeRequiresLeavesError extends VError {
  override readonly name = 'MerkleTreeRequiresLeavesError' as const;
  declare readonly info: EmptyInfo;
  static readonly find = finderFor<MerkleTreeRequiresLeavesError>('MerkleTreeRequiresLeavesError');
  static readonly has = hasFor('MerkleTreeRequiresLeavesError');
  constructor(message: string, options?: ErrorOptions<EmptyInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A proof needed a Merkle tree deeper than the library supports, because the
 * block range it covers was too large.
 *
 * What to do: The block range comes from the checkpoint read on Ethereum, so
 * retry against another RPC endpoint, and report it if it persists.
 * `info.depth` is the depth that was needed.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class MerkleTreeDepthExceededError extends VError {
  override readonly name = 'MerkleTreeDepthExceededError' as const;
  declare readonly info: MerkleTreeDepthExceededInfo;
  static readonly find = finderFor<MerkleTreeDepthExceededError>('MerkleTreeDepthExceededError');
  static readonly has = hasFor('MerkleTreeDepthExceededError');
  constructor(message: string, options: RequiredInfoErrorOptions<MerkleTreeDepthExceededInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The deposit transaction's receipt has no complete StateSynced event, so it
 * is not a PoS bridge deposit the library can track.
 *
 * What to do: Look at the transaction's status in a block explorer. If it
 * reverted, the hash is right and nothing was deposited: only in that case
 * send the deposit again. If it succeeded, check that you passed the hash of
 * the deposit transaction on Ethereum, not of another transaction or of one
 * on Polygon.
 *
 * Cause: none.
 *
 * It is raised by `getDepositStatus`, `replayDeposit` and
 * `prepareReplayDeposit`. A deposit that was mined and reverted raises it,
 * because a reverted transaction's receipt has no logs; so does a hash that
 * is not a deposit.
 * @group Errors
 * @category Condition errors
 */
export class StateSyncedEventNotFoundError extends VError {
  override readonly name = 'StateSyncedEventNotFoundError' as const;
  declare readonly info: TransactionHashInfo;
  static readonly find = finderFor<StateSyncedEventNotFoundError>('StateSyncedEventNotFoundError');
  static readonly has = hasFor('StateSyncedEventNotFoundError');
  constructor(message: string, options: RequiredInfoErrorOptions<TransactionHashInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The receipt proof could not be built because the transaction's receipt was
 * not where expected in the block's receipts trie.
 *
 * What to do: The RPC node returned inconsistent block data: retry, ideally
 * against another Polygon endpoint, and report it if it persists.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class ProofNodeKeyMismatchError extends VError {
  override readonly name = 'ProofNodeKeyMismatchError' as const;
  declare readonly info: ProofNodeKeyMismatchInfo;
  static readonly find = finderFor<ProofNodeKeyMismatchError>('ProofNodeKeyMismatchError');
  static readonly has = hasFor('ProofNodeKeyMismatchError');
  constructor(message: string, options: RequiredInfoErrorOptions<ProofNodeKeyMismatchInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The receipts the RPC node returned for a block do not rebuild that block's
 * receipts root, so no valid proof can be made.
 *
 * What to do: The node served incomplete or wrong receipts: retry against
 * another Polygon RPC endpoint.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class ReceiptsRootMismatchError extends VError {
  override readonly name = 'ReceiptsRootMismatchError' as const;
  declare readonly info: ReceiptsRootMismatchInfo;
  static readonly find = finderFor<ReceiptsRootMismatchError>('ReceiptsRootMismatchError');
  static readonly has = hasFor('ReceiptsRootMismatchError');
  constructor(message: string, options: RequiredInfoErrorOptions<ReceiptsRootMismatchInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A withdrawal status check was called with an empty transaction hash.
 *
 * What to do: Pass the hash of the burn transaction on Polygon (and, for a
 * Plasma status check, a non-empty `confirmTxHash` if you pass one).
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class TransactionHashRequiredError extends VError {
  override readonly name = 'TransactionHashRequiredError' as const;
  declare readonly info: TransactionHashRequiredInfo;
  static readonly find = finderFor<TransactionHashRequiredError>('TransactionHashRequiredError');
  static readonly has = hasFor('TransactionHashRequiredError');
  constructor(message: string, options: RequiredInfoErrorOptions<TransactionHashRequiredInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The RPC node has no record or no receipt of the transaction, or the
 * transaction is not mined yet.
 *
 * What to do: Check the hash and that it belongs to the chain being queried.
 * If the transaction was just sent, wait for it to be mined and retry. From
 * `confirmed()`, it can mean the transaction was dropped or replaced.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class TransactionNotFoundError extends VError {
  override readonly name = 'TransactionNotFoundError' as const;
  declare readonly info: TransactionHashInfo;
  static readonly find = finderFor<TransactionNotFoundError>('TransactionNotFoundError');
  static readonly has = hasFor('TransactionNotFoundError');
  constructor(message: string, options: RequiredInfoErrorOptions<TransactionHashInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The transaction was mined but reverted, so it had no effect.
 *
 * What to do: Read `info.receipt` for the block and gas used, and check the
 * call's arguments, balance and allowance before sending it again.
 *
 * Cause: none.
 *
 * It is raised by `confirmed()` on the result of a write method, wrapped in a
 * `ConfirmationError`, when the client uses the viem adapter. With an ethers
 * adapter a mined revert reaches you as ethers' own `CALL_EXCEPTION` error
 * instead, and this error is not raised.
 * @group Errors
 * @category Condition errors
 */
export class TransactionRevertedError extends VError {
  override readonly name = 'TransactionRevertedError' as const;
  declare readonly info: TransactionRevertedInfo;
  static readonly find = finderFor<TransactionRevertedError>('TransactionRevertedError');
  static readonly has = hasFor('TransactionRevertedError');
  constructor(message: string, options: RequiredInfoErrorOptions<TransactionRevertedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Another transaction was mined at this transaction's nonce, so this one will
 * never execute.
 *
 * What to do: Look up `info.replacementHash` to see what ran instead; if the
 * action is still needed, send it again.
 *
 * Cause: none.
 *
 * It is raised by `confirmed()`, wrapped in a `ConfirmationError`, when the
 * client uses the viem adapter; with an ethers adapter you get ethers' own
 * `TRANSACTION_REPLACED` error instead. `info.reason` is `cancelled` or
 * `replaced` on this error. The third value of that type, `repriced`, never
 * appears here: a wallet speed-up that re-sends the same call with a higher
 * fee is not an error, and `confirmed()` resolves with the new transaction's
 * receipt.
 * @group Errors
 * @category Condition errors
 */
export class TransactionReplacedError extends VError {
  override readonly name = 'TransactionReplacedError' as const;
  declare readonly info: TransactionReplacedInfo;
  static readonly find = finderFor<TransactionReplacedError>('TransactionReplacedError');
  static readonly has = hasFor('TransactionReplacedError');
  constructor(message: string, options: RequiredInfoErrorOptions<TransactionReplacedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The ethers adapter could not read a priority fee from the RPC node to price
 * an EIP-1559 transaction.
 *
 * What to do: Pass `maxPriorityFeePerGas` in the call's options, or use a
 * JSON-RPC provider that answers eth_maxPriorityFeePerGas.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class FeeEstimationFailedError extends VError {
  override readonly name = 'FeeEstimationFailedError' as const;
  declare readonly info: FeeEstimationFailedInfo;
  static readonly find = finderFor<FeeEstimationFailedError>('FeeEstimationFailedError');
  static readonly has = hasFor('FeeEstimationFailedError');
  constructor(message: string, options: RequiredInfoErrorOptions<FeeEstimationFailedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A request to the proof generation API or the address index failed, or its
 * response could not be used.
 *
 * What to do: Check `proofGenerationApiUrl` and `addressIndexUrl` in the
 * client config and that the service is reachable, then retry. `info.status`
 * and `info.bodySnippet` show what the server answered.
 *
 * Cause: the error that stopped the request, with any ?token= secret
 * redacted: the network failure, or the error from parsing the URL, the JSON
 * body or a numeric field; none when the server answered with an error status
 * or a response with missing or invalid fields.
 *
 * A failed background refresh of the address index is not thrown: it is
 * passed to the `onAddressRefreshError` callback in the client config, or
 * logged as a warning when there is none.
 * @group Errors
 * @category Condition errors
 */
export class HttpRequestFailedError extends VError {
  override readonly name = 'HttpRequestFailedError' as const;
  declare readonly info: HttpRequestFailedInfo;
  static readonly find = finderFor<HttpRequestFailedError>('HttpRequestFailedError');
  static readonly has = hasFor('HttpRequestFailedError');
  constructor(message: string, options?: ErrorOptions<HttpRequestFailedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * An ERC-721 batch call was given more than 20 token ids, or an index list
 * that was empty or longer than 20.
 *
 * What to do: Split the tokens into batches of at most `info.max` and make
 * one call per batch.
 *
 * Cause: none.
 *
 * It is raised by `depositMany`, `startWithdrawMany` (and their prepare
 * forms) and `getWithdrawExitStatusOnIndices`.
 * @group Errors
 * @category Condition errors
 */
export class BatchSizeLimitExceededError extends VError {
  override readonly name = 'BatchSizeLimitExceededError' as const;
  declare readonly info: BatchSizeLimitExceededInfo;
  static readonly find = finderFor<BatchSizeLimitExceededError>('BatchSizeLimitExceededError');
  static readonly has = hasFor('BatchSizeLimitExceededError');
  constructor(message: string, options: RequiredInfoErrorOptions<BatchSizeLimitExceededInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The burn transaction's receipt has no log of the event the withdrawal
 * expects, so no exit can be built from it.
 *
 * What to do: Look at the transaction's status in a block explorer. If it
 * reverted, the hash is right and nothing was burned: there is nothing to
 * withdraw, and only in that case send the burn again. If it succeeded,
 * check that the hash is the burn transaction on Polygon and that you call
 * the method on the matching token type (ERC-20, ERC-721 or ERC-1155).
 *
 * Cause: none.
 *
 * It is raised by the withdrawal status reads, the exit-payload builders and
 * `completeWithdraw`, and by the Plasma `confirmWithdraw` and
 * `getWithdrawStatus`. A burn that was mined and reverted raises it, because
 * a reverted transaction's receipt has no logs; so does a hash that is not a
 * burn of that token type.
 * @group Errors
 * @category Condition errors
 */
export class LogNotFoundInReceiptError extends VError {
  override readonly name = 'LogNotFoundInReceiptError' as const;
  declare readonly info: LogNotFoundInReceiptInfo;
  static readonly find = finderFor<LogNotFoundInReceiptError>('LogNotFoundInReceiptError');
  static readonly has = hasFor('LogNotFoundInReceiptError');
  constructor(message: string, options: RequiredInfoErrorOptions<LogNotFoundInReceiptInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A negative index was passed to a method that picks one token out of a burn
 * transaction.
 *
 * What to do: Pass an index of 0 or more.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class NegativeIndexError extends VError {
  override readonly name = 'NegativeIndexError' as const;
  declare readonly info: NegativeIndexInfo;
  static readonly find = finderFor<NegativeIndexError>('NegativeIndexError');
  static readonly has = hasFor('NegativeIndexError');
  constructor(message: string, options: RequiredInfoErrorOptions<NegativeIndexInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The index passed is past the last token burned in the transaction.
 *
 * What to do: Pass an index below `info.available`, the number of tokens the
 * burn transaction holds.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class IndexOutOfBoundsError extends VError {
  override readonly name = 'IndexOutOfBoundsError' as const;
  declare readonly info: IndexOutOfBoundsInfo;
  static readonly find = finderFor<IndexOutOfBoundsError>('IndexOutOfBoundsError');
  static readonly has = hasFor('IndexOutOfBoundsError');
  constructor(message: string, options: RequiredInfoErrorOptions<IndexOutOfBoundsInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Data from the chain or the address index did not have the expected shape,
 * or a block the library needed was not found.
 *
 * What to do: If `info.key` is set, the address index is malformed: check
 * `addressIndexUrl`. Otherwise the RPC node returned unexpected data: retry
 * against another endpoint, and report it if it persists.
 *
 * Cause: none.
 *
 * `info` can carry further diagnostic values besides the fields listed. When
 * you report the problem, include the whole `info`.
 * @group Errors
 * @category Condition errors
 */
export class BridgeEventDecodeFailedError extends VError {
  override readonly name = 'BridgeEventDecodeFailedError' as const;
  declare readonly info: BridgeEventDecodeFailedInfo;
  static readonly find = finderFor<BridgeEventDecodeFailedError>('BridgeEventDecodeFailedError');
  static readonly has = hasFor('BridgeEventDecodeFailedError');
  constructor(message: string, options?: ErrorOptions<BridgeEventDecodeFailedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A contract read through the adapter returned a value that does not match
 * the type the contract's ABI declares.
 *
 * What to do: With a custom adapter, fix its `read()` so it returns what viem
 * or ethers produce for that output. With the viem, ethers v5 or ethers v6
 * adapter this should not happen on valid data: report it as an issue against
 * `@polygonlabs/maticjs`.
 *
 * Cause: none.
 *
 * Examples are a string where the ABI declares a `bool`, an array of the
 * wrong length, or a number outside the declared integer range. viem and
 * ethers return a `bigint`, `number` or decimal string for an integer, a `0x`
 * string for an address or bytes, a boolean for a `bool`, and an array for a
 * tuple or array.
 * @group Errors
 * @category Condition errors
 */
export class AdapterResultMismatchError extends VError {
  override readonly name = 'AdapterResultMismatchError' as const;
  declare readonly info: AdapterResultMismatchInfo;
  static readonly find = finderFor<AdapterResultMismatchError>('AdapterResultMismatchError');
  static readonly has = hasFor('AdapterResultMismatchError');
  constructor(message: string, options: { info: AdapterResultMismatchInfo }) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * An ERC-20 approval or allowance read on a Polygon token was called without
 * a spender address.
 *
 * What to do: Pass `spenderAddress` in the options. On Polygon there is no
 * bridge contract to use as the default spender.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class NullSpenderAddressError extends VError {
  override readonly name = 'NullSpenderAddressError' as const;
  readonly type = 'null_spender_address' as const;
  declare readonly info: NullSpenderAddressInfo;
  static readonly find = finderFor<NullSpenderAddressError>('NullSpenderAddressError');
  static readonly has = hasFor('NullSpenderAddressError');
  constructor(message: string, options: RequiredInfoErrorOptions<NullSpenderAddressInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A deposit that swaps for gas was called on a network other than Ethereum
 * mainnet, the only network where it is available.
 *
 * What to do: Use `deposit` or `depositEther` instead; `depositWithGas` and
 * `depositEtherWithGas` work only when the Ethereum side is chain 1.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class OnlyAllowedOnMainnetError extends VError {
  override readonly name = 'OnlyAllowedOnMainnetError' as const;
  readonly type = 'allowed_on_mainnet' as const;
  declare readonly info: OnlyAllowedOnMainnetInfo;
  static readonly find = finderFor<OnlyAllowedOnMainnetError>('OnlyAllowedOnMainnetError');
  static readonly has = hasFor('OnlyAllowedOnMainnetError');
  constructor(message: string, options: RequiredInfoErrorOptions<OnlyAllowedOnMainnetInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A permit was requested for a staking token that does not implement EIP-2612
 * permit.
 *
 * What to do: Approve the stake manager with `approveStakeManager` and use a
 * method that does not need a permit. `info.token` names the token.
 *
 * Cause: none.
 *
 * It is raised by the staking token's `preparePermit` and `getNonce`.
 * @group Errors
 * @category Condition errors
 */
export class PermitNotSupportedError extends VError {
  override readonly name = 'PermitNotSupportedError' as const;
  declare readonly info: PermitNotSupportedInfo;
  static readonly find = finderFor<PermitNotSupportedError>('PermitNotSupportedError');
  static readonly has = hasFor('PermitNotSupportedError');
  constructor(message: string, options: RequiredInfoErrorOptions<PermitNotSupportedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The RootChainManager named a predicate contract that is not in the address
 * index, so no approval was sent to it.
 *
 * What to do: Do not approve that address yourself. Check that the client
 * points at the right network and address index, and report it if it does.
 *
 * Cause: none.
 * @group Errors
 * @category Condition errors
 */
export class UntrustedPredicateError extends VError {
  override readonly name = 'UntrustedPredicateError' as const;
  declare readonly info: UntrustedPredicateInfo;
  static readonly find = finderFor<UntrustedPredicateError>('UntrustedPredicateError');
  static readonly has = hasFor('UntrustedPredicateError');
  constructor(message: string, options: RequiredInfoErrorOptions<UntrustedPredicateInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The checkpoint read from Ethereum for the burn does not contain the burn's
 * block, is inverted, or is too large to prove.
 *
 * What to do: The RPC node returned an inconsistent checkpoint: retry,
 * ideally against another Ethereum endpoint, and report it if it persists.
 *
 * Cause: none.
 *
 * `info.reason` says which check failed; its values are explained with the field.
 * @group Errors
 * @category Condition errors
 */
export class CheckpointRangeInvalidError extends VError {
  override readonly name = 'CheckpointRangeInvalidError' as const;
  declare readonly info: CheckpointRangeInvalidInfo;
  static readonly find = finderFor<CheckpointRangeInvalidError>('CheckpointRangeInvalidError');
  static readonly has = hasFor('CheckpointRangeInvalidError');
  constructor(message: string, options: RequiredInfoErrorOptions<CheckpointRangeInvalidInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

// Plasma bridge errors (info types above).

/**
 * The confirm transaction given for a Plasma withdrawal did not start an exit
 * for that burn.
 *
 * What to do: Pass the hash of the mined confirm transaction for this burn
 * (`transactionHash` of the receipt from `confirmWithdraw(…).confirmed()`)
 * as `confirmTxHash`; if none was sent yet, call `confirmWithdraw` first.
 *
 * Cause: none.
 *
 * It is raised by the Plasma `getWithdrawStatus`. `info.reason` says which
 * check failed; its values are explained with the field.
 *
 * The error's `message` ends with the sentence "Pass the transaction
 * confirmWithdraw returned for this burn." The hash it means is the one named
 * under What to do: `transactionHash` of the receipt of the mined confirm.
 * The `hash` field of the result `confirmWithdraw` returned holds that same
 * value unless the confirm was re-sent with a higher fee; after such a
 * re-send the hash in that field is never mined, and only the receipt's
 * `transactionHash` names the confirm.
 * @group Errors
 * @category Condition errors
 */
export class ExitNotStartedError extends VError {
  override readonly name = 'ExitNotStartedError' as const;
  declare readonly info: ExitNotStartedInfo;
  static readonly find = finderFor<ExitNotStartedError>('ExitNotStartedError');
  static readonly has = hasFor('ExitNotStartedError');
  constructor(message: string, options: RequiredInfoErrorOptions<ExitNotStartedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A Plasma exit was to be processed but nothing is queued for the tokens
 * named, so the transaction would process nothing.
 *
 * What to do: Read `getWithdrawStatus` before retrying: another caller may
 * already have processed the exit. If no tokens were given, pass the token
 * whose exit you started.
 *
 * Cause: none.
 *
 * It is raised by `completeWithdraw`, `processExits`, their prepare forms and
 * the gas-limit methods `getCompleteWithdrawGasLimit` and
 * `getProcessExitsGasLimit`.
 * @group Errors
 * @category Condition errors
 */
export class ExitQueueEmptyError extends VError {
  override readonly name = 'ExitQueueEmptyError' as const;
  declare readonly info: ExitQueueEmptyInfo;
  static readonly find = finderFor<ExitQueueEmptyError>('ExitQueueEmptyError');
  static readonly has = hasFor('ExitQueueEmptyError');
  constructor(message: string, options: RequiredInfoErrorOptions<ExitQueueEmptyInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * The gas limit passed to process Plasma exits is below the least limit the
 * library accepts.
 *
 * What to do: Leave `gasLimit` out and let the library size it, or pass at
 * least `info.minimum`.
 *
 * Cause: none.
 *
 * The withdraw manager stops processing without reverting when gas runs low,
 * so a limit that does not get its exit loop started succeeds on chain and
 * processes nothing. `info.minimum` is a lower bound, not a sufficient limit:
 * with `PROCESS_EXIT_GAS_LIMIT` it is that value plus 50,000, just below the
 * smallest limit that pays one exit (about 852,167 at an 800,000 gate), and
 * with only `ON_FINALIZE_GAS_LIMIT` it is that value plus 30,000. A limit
 * between `info.minimum` and about 852,000 is sent as given and completes
 * without processing anything, and a higher one can still process nothing:
 * read `getWithdrawStatus` to learn whether the exit completed. When you
 * pass no `gasLimit` and the contract's gas gate is so high that the
 * automatic cap (16,000,000) falls below `info.minimum`, it is raised with
 * that cap as `info.gasLimit`, and nothing is sent. It is raised by
 * `completeWithdraw`, `processExits` and their prepare forms.
 * @group Errors
 * @category Condition errors
 */
export class ExitGasLimitTooLowError extends VError {
  override readonly name = 'ExitGasLimitTooLowError' as const;
  declare readonly info: ExitGasLimitTooLowInfo;
  static readonly find = finderFor<ExitGasLimitTooLowError>('ExitGasLimitTooLowError');
  static readonly has = hasFor('ExitGasLimitTooLowError');
  constructor(message: string, options: RequiredInfoErrorOptions<ExitGasLimitTooLowInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A Plasma withdrawal of a non-native Polygon token was given a non-zero
 * value to send with the burn.
 *
 * What to do: Leave `options.value` out when calling `startWithdraw` or
 * `prepareStartWithdraw`.
 *
 * Cause: none.
 *
 * That token's withdraw function is payable and keeps any value sent with it,
 * so the library refuses the burn before anything is estimated, sent or
 * prepared.
 * @group Errors
 * @category Condition errors
 */
export class ChildBurnValueNotAllowedError extends VError {
  override readonly name = 'ChildBurnValueNotAllowedError' as const;
  declare readonly info: ChildBurnValueNotAllowedInfo;
  static readonly find = finderFor<ChildBurnValueNotAllowedError>('ChildBurnValueNotAllowedError');
  static readonly has = hasFor('ChildBurnValueNotAllowedError');
  constructor(message: string, options: RequiredInfoErrorOptions<ChildBurnValueNotAllowedInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A Plasma withdrawal of Polygon's native token was given a value that
 * differs from the amount being burned.
 *
 * What to do: Leave `options.value` out and the library attaches `amount`, or
 * pass a value equal to `amount`.
 *
 * Cause: none.
 *
 * The contract's burn requires the attached value to equal the amount, so the
 * transaction would revert; the library refuses it before sending. It is
 * raised by `startWithdraw` and `prepareStartWithdraw`.
 * @group Errors
 * @category Condition errors
 */
export class NativeBurnValueMismatchError extends VError {
  override readonly name = 'NativeBurnValueMismatchError' as const;
  declare readonly info: NativeBurnValueMismatchInfo;
  static readonly find = finderFor<NativeBurnValueMismatchError>('NativeBurnValueMismatchError');
  static readonly has = hasFor('NativeBurnValueMismatchError');
  constructor(message: string, options: RequiredInfoErrorOptions<NativeBurnValueMismatchInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A deposit replay was requested for a deposit that is not in a replayable
 * state.
 *
 * What to do: Branch on `info.status`, which has the shape `getDepositStatus`
 * returns: wait while the deposit is pending, do nothing if it was delivered,
 * and check the transaction hash if the failed record belongs to another
 * deposit. The message says which case applies.
 *
 * Cause: none.
 *
 * It is raised by `replayDeposit` and `prepareReplayDeposit`.
 * @group Errors
 * @category Condition errors
 */
export class DepositNotReplayableError extends VError {
  override readonly name = 'DepositNotReplayableError' as const;
  declare readonly info: DepositNotReplayableInfo;
  static readonly find = finderFor<DepositNotReplayableError>('DepositNotReplayableError');
  static readonly has = hasFor('DepositNotReplayableError');
  constructor(message: string, options: RequiredInfoErrorOptions<DepositNotReplayableInfo>) {
    super(message, options);
    sealMessage({ error: this, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

// ─── Root cause ─────────────────────────────────────────────────────────────

// How it walks: follows `.cause` to the deepest `Error`, or to an
// object-valued non-`Error` cause below it (a wallet's bare JSON-RPC error
// body), which is always the last link. Then it hops structurally from that
// link: to its object-valued `info.error`, else to its object-valued
// `error`, and repeats on whatever it lands on until neither is present. The
// hops exist because ethers never sets `.cause`: v6 keeps the raw provider
// error at `info.error` (`ACTION_REJECTED`, `CALL_EXCEPTION`) or at `error`
// (`UNKNOWN_ERROR`), and v5 keeps it at `error`, where over an HTTP provider
// it is v5's own `SERVER_ERROR`, which holds the node's error one `error`
// further down (`UNPREDICTABLE_GAS_LIMIT` -> `SERVER_ERROR` -> `{ code: 3 }`).
// The hops are decided by shape, not by library or error name, so they work
// the same on a second copy of any library.
/**
 * Returns the error at the bottom of an error's cause chain, such as the network failure or parse error under one of this package's errors.
 *
 * Pass any caught error. Use it to reach the underlying failure, for example
 * the network error that an `HttpRequestFailedError` keeps as its cause. Errors from the wallet, the RPC node or the
 * client library are not wrapped by this package, so read their fields
 * (`code`, `4001`) on the thrown error itself; given such an error,
 * `rootCause` still walks into it and returns the library's own nested
 * error, such as the raw JSON-RPC error body that ethers keeps inside its
 * errors.
 * @param err - The error to unwrap, usually one you caught.
 * @returns The deepest error found, which can be a plain object (a JSON-RPC error body) rather than an `Error`; `null` when `err` is not an `Error`.
 * @group Errors
 * @category Checking errors
 */
export const rootCause = (err: unknown): unknown => {
  if (!(err instanceof Error)) return null;
  const seen = new Set<object>([err]);
  let deepest: object = err;
  while (deepest instanceof Error) {
    const next: unknown = deepest.cause;
    if (!isRecord(next) || seen.has(next)) break;
    seen.add(next);
    deepest = next;
  }
  return hopToLibraryError(deepest);
};

/**
 * Most hops `rootCause` makes below the cause chain. The deepest nesting
 * observed is two (ethers v5 over HTTP); the cap leaves room for a wrapper
 * or two more while bounding the walk on a structure that mints a fresh
 * object on every read, which the cycle check alone cannot stop.
 */
const MAX_LIBRARY_HOPS = 8;

const hopToLibraryError = (link: object): unknown => {
  const seen = new Set<object>([link]);
  let node: object = link;
  for (let hop = 0; hop < MAX_LIBRARY_HOPS; hop++) {
    const info: unknown = 'info' in node ? node.info : undefined;
    const raw: unknown = 'error' in node ? node.error : undefined;
    const next: unknown = isRecord(info) && isRecord(info['error']) ? info['error'] : raw;
    if (!isRecord(next) || seen.has(next)) break;
    seen.add(next);
    node = next;
  }
  return node;
};

/**
 * Tells whether an error, or any error in its cause chain, was raised by this package.
 *
 * Pass any caught error to tell this package's errors apart from those of
 * the wallet, the RPC node or the client library. A `true` answer means one of
 * this package's error classes is in the chain; a `false` answer
 * means the failure is your library's, wallet's or node's own, to be handled
 * as that library documents. It still answers correctly when your bundle holds
 * two copies of the package, and for an error that was turned into JSON and
 * read back.
 *
 * Do not give an error class of your own the name of one of this package's
 * condition errors: such an error is reported as this package's.
 * @param err - The value to test, usually a caught error.
 * @returns True when this package raised `err` or an error in its cause chain.
 * @group Errors
 * @category Checking errors
 */
export const isMaticjsError = (err: unknown): boolean => {
  for (const link of causeChain(err)) {
    if (hasMaticjsShape(link)) return true;
  }
  return false;
};

// ─── Operation errors ───────────────────────────────────────────────────────

/**
 * The kind of public call an operation error came from, recorded in the mode field of its info.
 *
 * The values are: `write`, a method that sends a transaction; `prepare`, a method that builds a transaction for you to sign elsewhere; `read`, a method that only reads; `confirm`, the `confirmed()` wait on a sent transaction; `init`, a client's `init`.
 * @group Errors
 * @category Checking errors
 */
export type OperationMode = 'write' | 'prepare' | 'read' | 'confirm' | 'init';

/**
 * The info payload of every operation error: which public method failed and what it was working on.
 *
 * Read it from `err.info` on an operation error such as `ExitError`; only the fields that apply to the method are present.
 * @group Errors
 * @category Checking errors
 */
export type OperationInfo = {
  /** The public method that failed, e.g. `completeWithdraw`. */
  operation: string;
  /** The kind of call that method is. */
  mode: OperationMode;
  /** Address of the token the method was called on, 0x-prefixed; present for token methods. */
  tokenAddress?: string;
  /** Address of the contract the call targeted, where it is already known (e.g. a validator's share contract). */
  contractAddress?: string;
  /** Chain id of the chain the call ran on, when the operation records one. */
  chainId?: number;
  /** Hash of the transaction the call concerns: the deposit for deposit status and replay, the sent transaction for `confirmed()`. */
  transactionHash?: string;
  /** Hash of the burn transaction on Polygon; present for withdrawal status, exit and proof methods. */
  burnTxHash?: string;
  /** The contract method the call invokes, such as `approve` or `swapAndBridge`. */
  method?: string;
  /** True when the fast exit path, which uses the proof generation API, was requested. */
  isFast?: boolean;
  /** Index of the token within the burn transaction; present for the on-index methods. */
  index?: number;
};

/** Options every operation-error constructor takes.
 * @hidden
 */
export interface OperationErrorOptions {
  info: OperationInfo;
  cause?: Error;
}

/**
 * Appends the root message below an operation's condition when the cause
 * chain's own messages left it out, so the reason the call failed is always
 * in the top-level message. Both sides are compared redacted, so a
 * token-bearing root message is not appended a second time.
 */
const withRootMessage = ({ message, cause }: { message: string; cause: unknown }): string => {
  const root = rootCause(cause);
  const rootMessage = isRecord(root) ? root['message'] : undefined;
  if (typeof rootMessage !== 'string' || rootMessage === '') return message;
  const safeMessage = redactTokens(message);
  const safeRoot = redactTokens(rootMessage);
  return safeMessage.includes(safeRoot) ? safeMessage : `${safeMessage}; root cause: ${safeRoot}`;
};

/** The cause's own one-line summary (`shortMessage`), when it has one. */
const causeShortMessage = (cause: Error | undefined): string | undefined => {
  const short: unknown =
    cause !== undefined && 'shortMessage' in cause ? cause.shortMessage : undefined;
  return typeof short === 'string' && short !== '' ? short : undefined;
};

/**
 * What an operation error passes to `VError`. When the cause has a
 * `shortMessage` (an SDK condition's own message, without its causes'),
 * the message is built from it and the cause is attached afterwards by
 * `sealOperationMessage`, so the condition's cause chain is not repeated in
 * full; `withRootMessage` then adds the root's text once. Without a
 * `shortMessage`, VError appends the cause chain's messages as usual.
 */
const operationSuperArgs = (
  options: OperationErrorOptions
): [message: string, options: OperationErrorOptions] => {
  const failed = `${options.info.operation} failed`;
  const short = causeShortMessage(options.cause);
  return short === undefined ? [failed, options] : [`${failed}: ${short}`, { info: options.info }];
};

/**
 * Operation errors are what public methods throw. The message is
 * `<operation> failed: <cause summary>`, where the summary is the cause's
 * `shortMessage` or else its cause chain's messages, plus the root message
 * when that left it out (see `withRootMessage`); the SDK condition that
 * stopped the call is the `cause`.
 */
const sealOperationMessage = ({
  error,
  options,
  constructorOpt
}: {
  error: VError;
  options: OperationErrorOptions;
  constructorOpt: NewableFunction;
}): void => {
  if (error.cause === undefined && options.cause !== undefined) {
    // Non-enumerable, as VError itself sets it.
    Object.defineProperty(error, 'cause', {
      value: options.cause,
      writable: true,
      configurable: true,
      enumerable: false
    });
  }
  replaceOwn({ target: error, key: 'shortMessage', value: `${options.info.operation} failed` });
  sealMessage({ error, constructorOpt, appendRootCause: true });
};

/**
 * Creating a client with POSClient.init, PlasmaClient.init or
 * StakingClient.init failed.
 *
 * What to do: Read the cause, for example `HttpRequestFailedError` when the
 * address index could not be loaded or `InvalidNumericValueError` for a bad
 * config value, fix the config or retry, and call `init` again.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `POSClient.init`, `PlasmaClient.init` and
 * `StakingClient.init`.
 * @group Errors
 * @category Operation errors
 */
export class InitError extends VError {
  override readonly name = 'InitError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<InitError>('InitError');
  static readonly has = hasFor('InitError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Looking up a contract address failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the clients' `getAddresses`,
 * `POSClient.getPredicateAddress` and the staking contracts' `getAddress`.
 * @group Errors
 * @category Operation errors
 */
export class AddressLookupError extends VError {
  override readonly name = 'AddressLookupError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<AddressLookupError>('AddressLookupError');
  static readonly has = hasFor('AddressLookupError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Reading a token's balance, allowance, approval or ownership failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the token reads such as `getBalance`, `getAllowance`,
 * `isApproved`, `isApprovedAll`, `getTokensCount`, `getTokenIdAtIndexForUser`
 * and `getAllTokens`.
 * @group Errors
 * @category Operation errors
 */
export class TokenReadError extends VError {
  override readonly name = 'TokenReadError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<TokenReadError>('TokenReadError');
  static readonly has = hasFor('TokenReadError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Reading checkpoint data from the RootChain contract on Ethereum failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the RootChain contract's `getLastChildBlock` and
 * `findRootBlockFromChild`.
 * @group Errors
 * @category Operation errors
 */
export class CheckpointReadError extends VError {
  override readonly name = 'CheckpointReadError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<CheckpointReadError>('CheckpointReadError');
  static readonly has = hasFor('CheckpointReadError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A bridge status check failed: deposit, checkpoint, withdrawal or exit
 * status.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `getDepositStatus`, `getCheckpointStatus`,
 * `getWithdrawStatus` and `getWithdrawStatusOnIndex`, the tokens'
 * `getWithdrawExitStatus` methods and the Plasma `getWithdrawStatus`.
 * @group Errors
 * @category Operation errors
 */
export class BridgeStatusError extends VError {
  override readonly name = 'BridgeStatusError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<BridgeStatusError>('BridgeStatusError');
  static readonly has = hasFor('BridgeStatusError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Building an exit payload or a block proof failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `buildExitPayload`, `buildExitPayloadOnIndex`,
 * `buildExitPayloads` and `getBlockProof`.
 * @group Errors
 * @category Operation errors
 */
export class ProofBuildError extends VError {
  override readonly name = 'ProofBuildError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<ProofBuildError>('ProofBuildError');
  static readonly has = hasFor('ProofBuildError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A token approval failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `approve`, `approveMax`, `approveAll`,
 * `approveAllForMintable` and their prepare forms.
 * @group Errors
 * @category Operation errors
 */
export class ApproveError extends VError {
  override readonly name = 'ApproveError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<ApproveError>('ApproveError');
  static readonly has = hasFor('ApproveError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A deposit from Ethereum to Polygon failed, or replaying a failed deposit
 * did.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the tokens' `deposit`, `depositMany` and `depositWithGas`,
 * by `depositEther`, `depositEtherWithGas` and `replayDeposit`, and by their
 * prepare forms.
 * @group Errors
 * @category Operation errors
 */
export class DepositError extends VError {
  override readonly name = 'DepositError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<DepositError>('DepositError');
  static readonly has = hasFor('DepositError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Starting a withdrawal, the burn on Polygon, failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `startWithdraw`, `startWithdrawMany`,
 * `startWithdrawWithMetaData` and their prepare forms.
 * @group Errors
 * @category Operation errors
 */
export class WithdrawStartError extends VError {
  override readonly name = 'WithdrawStartError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<WithdrawStartError>('WithdrawStartError');
  static readonly has = hasFor('WithdrawStartError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Completing a withdrawal on Ethereum failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the `completeWithdraw` family (including the fast, many and
 * on-index forms), the Plasma `confirmWithdraw`, `completeWithdraw` and
 * `processExits` methods and their gas-limit reads, the RootChainManager
 * `exit`, and their prepare forms.
 * @group Errors
 * @category Operation errors
 */
export class ExitError extends VError {
  override readonly name = 'ExitError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<ExitError>('ExitError');
  static readonly has = hasFor('ExitError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A token transfer failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `transfer` and `prepareTransfer`.
 * @group Errors
 * @category Operation errors
 */
export class TransferError extends VError {
  override readonly name = 'TransferError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<TransferError>('TransferError');
  static readonly has = hasFor('TransferError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Waiting for a sent transaction to be confirmed failed.
 *
 * What to do: Read the cause: `TransactionRevertedError` (it reverted),
 * `TransactionReplacedError` (another transaction took its nonce) or
 * `TransactionNotFoundError` (no receipt). `info.transactionHash` is the
 * transaction you sent.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `confirmed()` on the result of a write method. A failure of
 * the wallet or RPC node while waiting is rethrown unchanged instead, and the
 * next `confirmed()` call waits again.
 * @group Errors
 * @category Operation errors
 */
export class ConfirmationError extends VError {
  override readonly name = 'ConfirmationError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<ConfirmationError>('ConfirmationError');
  static readonly has = hasFor('ConfirmationError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A staking read failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the reads of the staking client's stake manager, validator
 * share and staking token contracts.
 * @group Errors
 * @category Operation errors
 */
export class StakingReadError extends VError {
  override readonly name = 'StakingReadError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<StakingReadError>('StakingReadError');
  static readonly has = hasFor('StakingReadError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * A staking write failed.
 *
 * What to do: Find the condition error in its cause chain with that class's
 * `find` (for example `BurnTxNotCheckpointedError.find(err)`) and follow its
 * advice; `info.operation` names the method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by the staking writes, such as `delegate`, `undelegate`,
 * `restakeRewards`, `withdrawRewards`, `stakeFor` and `approveStakeManager`,
 * and their prepare forms.
 * @group Errors
 * @category Operation errors
 */
export class StakingWriteError extends VError {
  override readonly name = 'StakingWriteError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<StakingWriteError>('StakingWriteError');
  static readonly has = hasFor('StakingWriteError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

/**
 * Preparing an EIP-2612 permit for the staking token failed.
 *
 * What to do: Read the cause: `PermitNotSupportedError` means the token has
 * no permit, so approve the stake manager instead. `info.operation` names the
 * method you called.
 *
 * Cause: the condition error that stopped the call.
 *
 * It is raised by `preparePermit`.
 * @group Errors
 * @category Operation errors
 */
export class PermitError extends VError {
  override readonly name = 'PermitError' as const;
  declare readonly info: OperationInfo;
  static readonly find = finderFor<PermitError>('PermitError');
  static readonly has = hasFor('PermitError');
  constructor(options: OperationErrorOptions) {
    super(...operationSuperArgs(options));
    sealOperationMessage({ error: this, options, constructorOpt: new.target });
  }
  override toJSON(): Record<string, unknown> {
    return safeJSON({ error: this, json: super.toJSON() });
  }
}

// ─── Boundary wrapping ──────────────────────────────────────────────────────

/** A concrete operation-error class, as `withOperation` takes it. */
export type OperationErrorClass = new (options: OperationErrorOptions) => Error;

type OperationErrorLike = Error & { info: OperationInfo };

// The same test `find` / `has` use, so a public method collapses exactly the
// errors a consumer's `DepositError.has(err)` would call operation errors.
const isOperationErrorLike = (err: unknown): err is OperationErrorLike =>
  err instanceof Error && OPERATION_NAME_SET.has(err.name) && isRecord(err) && hasMaticjsShape(err);

/**
 * A message for a thrown non-`Error`: its own `message` when it has one,
 * else `String(value)`. Never throws, because it runs while an error is
 * already being reported: `String` throws on a null-prototype object or a
 * throwing `toString`, and that would replace the real failure.
 */
export const thrownValueMessage = (value: unknown): string => {
  try {
    if (isRecord(value) && typeof value['message'] === 'string') return value['message'];
    return String(value);
  } catch {
    return 'non-Error value thrown';
  }
};

/**
 * True when `err` itself is an error this package raised (a condition or an
 * operation error, from any copy of the package). Only these are wrapped by
 * `withOperation`; everything else is someone else's error.
 */
const isSdkError = (err: unknown): err is Error & { info: ErrorInfo } =>
  err instanceof Error && isRecord(err) && hasMaticjsShape(err);

/**
 * Runs `run` and rethrows an SDK error from it as `error`, the operation
 * error of the public method being called. `run` is invoked inside the
 * `try`, so a synchronous throw also becomes a rejection.
 *
 * Anything else, an error from the wallet, the RPC node or the client
 * library, or a thrown non-`Error`, is rethrown unchanged by identity. Those
 * are the consumer's own library's errors, already documented by that
 * library; wrapping them would hide the codes (`4001`, `CALL_EXCEPTION`)
 * consumers already branch on.
 *
 * An operation error thrown from inside (a public method calling another)
 * is collapsed rather than nested: its `info` is merged under ours and its
 * cause kept, so the consumer sees one operation layer, named after the
 * method they called.
 */
export const withOperation = async <T>({
  error,
  info,
  run
}: {
  error: OperationErrorClass;
  info: OperationInfo;
  run: () => T | Promise<T>;
}): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    if (!isSdkError(err)) throw err;
    if (isOperationErrorLike(err)) {
      const inner: unknown = err.cause;
      // An outer key left `undefined` (an optional field the caller did not
      // know) must not erase what the inner operation recorded.
      const merged: OperationInfo = { ...err.info };
      for (const [key, value] of Object.entries(info)) {
        if (value !== undefined) Reflect.set(merged, key, value);
      }
      throw new error({ info: merged, cause: inner instanceof Error ? inner : undefined });
    }
    throw new error({ info, cause: err });
  }
};
