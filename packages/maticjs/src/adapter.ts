// Internal adapter contract — abstracts every read/write/gas/keccak primitive
// the SDK needs from a parent-chain RPC client.
//
// # Why this layer exists
//
// The 1.0 rewrite moves away from a single hard-coded provider class
// (`Web3SideChainClient`) and toward consumer-supplied parent clients —
// `viem`, `ethers v5`, or `ethers v6`. The high-level SDK code (bridge
// flows, proof generation, exit utilities) is written ONCE against this
// `Adapter` interface; three thin translators in `./adapters/` map each
// library's native shapes onto it. That keeps the bridge logic provider-
// agnostic without leaking three sets of types into every call site.
//
// # Why these specific shapes
//
// - **`bigint` everywhere a number could overflow `Number.MAX_SAFE_INTEGER`.**
//   ethers v5 returns `BigNumber`; ethers v6 returns native `bigint`; viem
//   returns native `bigint`. The adapter normalises all of these to
//   `bigint` so consumers never see a `BigNumber` leak. The v5 adapter is
//   the only place `BigNumber.from` / `.toBigInt()` lives.
// - **`TxResult = { hash, confirmed() }`** instead of returning a lazy
//   transaction-result object that conflates "submitted" and "confirmed".
//   The legacy SDK exposed an awaitable `Promise` that *sometimes* meant
//   "submitted, here's a hash" and *sometimes* meant "wait for the
//   receipt"; that ambiguity was a footgun. The new shape is explicit:
//   `await write(req)` resolves the moment the transaction is broadcast
//   (you get a hash); `await result.confirmed()` waits for the receipt.
//   `confirmed()` is idempotent — calling it twice returns equivalent
//   receipts; the underlying `wait` is memoised by each adapter so we
//   never poll the chain twice.
// - **Minimal `Receipt` shape.** Every adapter must produce the same
//   subset; viem's, ethers v5's and v6's native receipts each carry
//   library-specific extras that don't survive normalisation. The fields
//   here are the union of what the SDK's downstream code actually
//   reads (status check, log decoding, block number for proof
//   generation). Add fields here only when a real consumer needs them
//   and all three adapters can produce them.
// - **`abi` typed as `readonly unknown[] | unknown`** rather than
//   `viem.Abi` — the adapter file MUST NOT take a runtime dep on viem;
//   keeping the type loose at this boundary lets each adapter narrow
//   internally.

// Re-stated here (rather than imported from viem) so this file has zero
// runtime imports.
/**
 * A 0x-prefixed hexadecimal string, used for addresses, transaction hashes, calldata and log data.
 *
 * You get these from the SDK (a transaction hash on `TxResult.hash`, calldata
 * on `PreparedTx.data`) and you pass them wherever an address is expected,
 * such as `pos.parent.erc20(address)`.
 * @group Transactions
 * @inline
 * @category Expanded in place
 */
export type Hex = `0x${string}`;

// 'safe' / 'finalized' defend against reorg races on the parent chain — a
// checkpoint read at 'latest' can observe an un-finalised header that is
// reorged out before the exit payload reaches L1, producing a proof against
// a checkpoint that no longer exists.
/**
 * The block a contract read is made at: a named block or an exact block number.
 *
 * `'latest'` is the newest block, `'safe'` and `'finalized'` are blocks that are
 * unlikely or unable to be reorganised away, and a `bigint` is an exact block
 * number. You pass it as `rootChainDefaultBlock` in `POSClientConfig`, or as
 * `blockTag` on a read, when you need a read that cannot see a block that is
 * later dropped.
 * @group Transactions
 * @inline
 * @category Expanded in place
 */
export type BlockTag = 'safe' | 'finalized' | 'latest' | bigint;

// Mirrors the 90% case viem's `readContract` covers; ethers adapters
// translate to `Contract.callStatic`.
/**
 * A contract read call that the SDK asks an adapter to make.
 *
 * The SDK builds these itself and passes them to `Adapter.read`; you only
 * handle one when you implement your own {@link Adapter}.
 *
 * Example, the whole of `examples/custom-adapter.ts`:
 *
 * {@includeCode ../examples/custom-adapter.ts}
 * @group Advanced
 */
export interface ReadRequest {
  /** Address of the contract to call, 0x-prefixed. */
  address: Hex;
  /** ABI of the contract, in the JSON ABI format your web3 library accepts. */
  abi: readonly unknown[] | unknown;
  /** Name of the contract function to call. */
  functionName: string;
  /** Arguments to the function, in ABI order; omitted when the function takes none. */
  args?: readonly unknown[];
  /**
   * Block to read at. When omitted, the read uses your web3 library's
   * default, the latest block.
   */
  blockTag?: BlockTag;
}

// Numeric fields are `bigint` (never `number`/`string`) so callers never have
// to think about the wei/gwei conversion gotchas the legacy SDK suffered from.
/**
 * A contract write call that the SDK asks an adapter to send, estimate or encode.
 *
 * The SDK builds these itself from the token or bridge method you call and
 * passes them to `Adapter.write`, `Adapter.estimateGas` or
 * `Adapter.prepareWrite`; you only handle one when you implement your own
 * {@link Adapter}.
 *
 * Example, the whole of `examples/custom-adapter.ts`:
 *
 * {@includeCode ../examples/custom-adapter.ts}
 * @group Advanced
 */
export interface WriteRequest {
  /** Address of the contract to call, 0x-prefixed. */
  address: Hex;
  /** ABI of the contract, in the JSON ABI format your web3 library accepts. */
  abi: readonly unknown[] | unknown;
  /** Name of the contract function to call. */
  functionName: string;
  /** Arguments to the function, in ABI order; omitted when the function takes none. */
  args?: readonly unknown[];
  /** Address that sends the transaction, 0x-prefixed; required when your client has no default account. */
  from?: Hex;
  /** Amount of the chain's native currency to send with the call, in wei. */
  value?: bigint;
  /** Gas limit for the transaction, in gas units; estimated when omitted. */
  gasLimit?: bigint;
  /** EIP-1559 maximum total fee per gas, in wei. */
  maxFeePerGas?: bigint;
  /** EIP-1559 maximum priority fee (tip) per gas, in wei. */
  maxPriorityFeePerGas?: bigint;
  /** Transaction nonce; when omitted, the sending account's next nonce is used. */
  nonce?: number;
  /**
   * Chain ID the transaction must be signed for. The write is refused
   * before anything is sent if the signing wallet is on a different chain;
   * when omitted, the chain the adapter's client reads from is expected.
   */
  chainId?: number;
}

// `topics` and `data` are kept as 0x-hex strings (not pre-decoded) so the
// SDK's bridge-event decoders own the ABI mapping. `logIndex` is needed for
// proof generation, where the exit-payload references the specific log within
// the receipt.
/**
 * One event log from a transaction receipt, with its topics and data still ABI-encoded.
 *
 * You find these in `Receipt.logs`, from `TxResult.confirmed()` or
 * `Adapter.getTransactionReceipt`. Read them when you need to decode an event
 * the transaction emitted.
 * @group Transactions
 */
export interface ReceiptLog {
  /** Address of the contract that emitted the log, 0x-prefixed. */
  address: Hex;
  /** Indexed topics; the first is the event signature hash. */
  topics: readonly Hex[];
  /** ABI-encoded non-indexed event data, 0x-prefixed. */
  data: Hex;
  /** Position of the log as reported by the node (its index within the block). */
  logIndex: number;
}

// Intentionally smaller than each library's native receipt: only the fields
// all three adapters can produce and the SDK reads.
/**
 * The receipt of a mined transaction, in the same shape whichever web3 library you use.
 *
 * You get one from `TxResult.confirmed()` after a write, or from
 * `Adapter.getTransactionReceipt`. Use it to check the outcome and read the
 * transaction's event logs.
 * @group Transactions
 */
export interface Receipt {
  /** Hash of the transaction, 0x-prefixed. */
  transactionHash: Hex;
  /** `'success'` if the transaction executed, `'reverted'` if it failed on chain. */
  status: 'success' | 'reverted';
  /** Number of the block that includes the transaction. */
  blockNumber: bigint;
  /** Event logs the transaction emitted, in order. */
  logs: readonly ReceiptLog[];
}

// `confirmed()` is idempotent — adapters MUST memoise the underlying
// confirmation so repeated calls don't double-poll the chain.
/**
 * The result of a transaction the SDK sent: its hash now, and its receipt when it is mined.
 *
 * Every write method returns one, such as `deposit`, `approve`, `startWithdraw`
 * or `POSClient.depositEther`. It is returned as soon as the transaction is
 * broadcast. Call `confirmed()` when you need to wait for the transaction to
 * be mined and to know that it succeeded.
 * @group Transactions
 */
export interface TxResult {
  /**
   * Hash of the transaction as it was first sent, 0x-prefixed; available
   * immediately. Use it to show or record that something was sent. For
   * anything you do with the transaction later (a status read, the next step
   * of a withdrawal), use `transactionHash` of the receipt `confirmed()`
   * resolves with: after a re-send with higher fees, that is the hash of the
   * transaction that was mined, and this one is never mined.
   */
  hash: Hex;
  /**
   * Waits for the transaction to be mined and resolves with its receipt.
   * Calling it more than once is safe, and what a later call gives depends on
   * how the earlier one ended. A final outcome is kept: once it has resolved
   * with a receipt, or rejected because the transaction reverted or was
   * replaced, every later call gives that same receipt or error and does not
   * ask the chain again. A wait that fails for any other reason (the viem
   * time limit below, a network error) is not an outcome: the next call waits
   * again.
   *
   * With the viem adapter the wait gives up after three minutes: that is viem's
   * default for waiting on a receipt, and the SDK sets no other. `confirmed()`
   * then rejects with viem's `WaitForTransactionReceiptTimeoutError`. That
   * error says nothing about the transaction, which may still be mined: call
   * `confirmed()` again to keep waiting. Do not send it again. Until there is
   * a receipt, `hash` is the only hash you hold, so record it before you wait:
   * it is the hash to look the transaction up by later. If the transaction was
   * re-sent with a higher fee in the meantime, `hash` is never mined, and the
   * hash to use is the one the wallet or a block explorer shows for the mined
   * transaction. The ethers adapters set no limit on the wait.
   *
   * A re-send of the same call with higher fees (a wallet's "speed up")
   * counts as the original and resolves with the re-send's receipt, so a
   * resolved promise means the transaction, or a fee-bumped re-send of it,
   * succeeded. The receipt's `transactionHash` is then the re-send's hash and
   * differs from `hash`; keep the receipt's.
   *
   * What it rejects with depends on your web3 library. With ethers, a
   * reverted or replaced transaction rejects with ethers' own error
   * (`CALL_EXCEPTION`, `TRANSACTION_REPLACED`). With viem, it rejects with a
   * `ConfirmationError` whose cause is a `TransactionRevertedError` (the
   * transaction was mined and reverted) or a `TransactionReplacedError` (a
   * different transaction took its nonce). Find the cause with
   * `TransactionRevertedError.find(err)`; the receipt is on the found error's
   * `info.receipt`, not on the error you caught. With ethers v6 it can also
   * reject with a `ConfirmationError` whose cause is a
   * `TransactionNotFoundError`, when the wait ends without a receipt.
   *
   * @returns The receipt of the mined transaction, with `status` `'success'`.
   */
  confirmed(): Promise<Receipt>;
}

// Why `{ to, data, value? }` and not the full `WriteRequest`: gas, fee caps,
// nonce, and chain ID are routinely set by the wallet at signing time —
// letting them through here would invite consumers to pin values that the
// wallet then overrides. The minimal shape forces those decisions to live
// where they belong (the wallet client).
/**
 * An unsigned transaction, ready for you to sign and send with your own wallet.
 *
 * Every `prepare...` method returns one, such as `prepareDeposit`,
 * `prepareApprove` or `POSClient.prepareDepositEther`, except
 * `StakingToken.preparePermit`, which returns a permit message to sign; the
 * SDK does not send it. Use it with a smart-contract wallet (Safe, account-abstraction
 * bundlers), to batch several calls into one signature, to show the user what
 * will be sent, or to sign elsewhere. Gas, fees, nonce and chain are left for
 * your wallet to set; estimate gas with your own client if you need it.
 *
 * Example, the whole of `examples/prepare-and-send.ts`:
 *
 * {@includeCode ../examples/prepare-and-send.ts}
 * @group Transactions
 */
export interface PreparedTx {
  /** Address of the contract to send the transaction to, 0x-prefixed. */
  to: Hex;
  /** ABI-encoded calldata, 0x-prefixed. */
  data: Hex;
  /** Amount of native currency to send with the transaction, in wei; absent when none is sent. */
  value?: bigint;
}

// Implementations MUST:
// - return `bigint` for every numeric value they produce themselves, such
//   as a gas estimate (not `BigNumber`, not `number`, not decimal
//   strings). `read` is the exception: it returns the underlying
//   library's own decoded value (an ethers v5 `BigNumber`, a `number` for
//   a small integer), and the SDK's contract caller validates it against
//   the ABI and normalises it, so an adapter need not;
// - resolve `write()` as soon as the transaction is broadcast — never
//   wait for confirmation in `write()` itself;
// - memoise the confirmation inside the returned `TxResult` so
//   `confirmed()` is idempotent;
// - throw a named SDK error (see `errors.ts`) for protocol violations
//   rather than leaking native client errors directly.
/**
 * The connection to one chain that the client uses for every read, write and raw RPC call.
 *
 * You get one from an adapter factory for your web3 library (viemAdapter,
 * ethersV6Adapter or ethersV5Adapter, each from its own import path) and pass
 * one for Ethereum and one for Polygon to `POSClient.init` as `parent` and
 * `child`. You only implement this interface yourself to support another web3
 * library. An implementation must return `bigint` for numbers it produces
 * itself, resolve `write` as soon as the transaction is broadcast, and make
 * `confirmed()` safe to call more than once.
 *
 * Example, the whole of `examples/custom-adapter.ts`:
 *
 * {@includeCode ../examples/custom-adapter.ts}
 * @group Advanced
 */
export interface Adapter {
  /**
   * Reads the ID of the chain this adapter is connected to.
   *
   * @returns The chain ID, for example 1 for Ethereum mainnet or 137 for Polygon.
   */
  getChainId(): Promise<number>;

  /**
   * Calls a contract function without sending a transaction.
   *
   * @param req - The contract, function, arguments and block to read at.
   * @returns The function's return value as your web3 library decodes it: a `bigint`, a `number` or a decimal string for an integer, a 0x-prefixed string for an address or bytes, a boolean for a `bool`, and an array for an array or for a function with several outputs. The SDK checks the value against the ABI; when it does not fit, the call rejects with its operation error, whose cause is `AdapterResultMismatchError`.
   */
  read(req: ReadRequest): Promise<unknown>;

  /**
   * Signs and broadcasts a contract call, resolving as soon as the chain accepts it.
   *
   * @param req - The contract call and any transaction overrides.
   * @returns The transaction hash and a `confirmed()` function that waits for the receipt.
   */
  write(req: WriteRequest): Promise<TxResult>;

  /**
   * Encodes a contract call as an unsigned transaction without sending anything.
   *
   * @param req - The contract call; only the address, function, arguments and value are used.
   * @returns The unsigned transaction: target address, calldata and value.
   */
  prepareWrite(req: WriteRequest): Promise<PreparedTx>;

  /**
   * Estimates the gas a contract call would use.
   *
   * @param req - The contract call to estimate, with its sender and value.
   * @returns The estimated gas, in gas units.
   */
  estimateGas(req: WriteRequest): Promise<bigint>;

  /**
   * Fetches the receipt of a transaction.
   *
   * @param hash - Hash of the transaction to look up, 0x-prefixed: the SDK calls this with the hash its caller gave to a status or replay method, which is `transactionHash` of a receipt.
   * @returns The receipt, or `null` if the transaction is not mined yet.
   */
  getTransactionReceipt(hash: string): Promise<Receipt | null>;

  /**
   * Computes the keccak-256 hash of some data.
   *
   * @param data - The bytes to hash, as a `Uint8Array` or a hex string.
   * @returns The 32-byte hash as a 0x-prefixed hex string.
   */
  keccak256(data: Uint8Array | string): string;

  // The adapter abstracts over read/write/estimate, but the bridge's proof
  // builders need primitives the high-level surface doesn't model: the
  // bor-specific `bor_getRootHash` method, the legacy
  // `eth_getTransactionReceipt` shape with `cumulativeGasUsed`/
  // `transactionIndex`/`logsBloom` fields the slim Receipt drops, and
  // `eth_getBlockByNumber` with the full transaction list. Rather than adding
  // one Adapter method per RPC call (and forcing every adapter to know about
  // bor) we expose a single `request` primitive and let the bridge wrapper
  // build the higher-level shapes on top.
  /**
   * Sends a raw JSON-RPC request to the chain's node.
   *
   * The SDK uses it to build withdrawal proofs, which need RPC methods the
   * other adapter methods do not cover. Implementations forward it to the
   * library's raw RPC method; an adapter without JSON-RPC access cannot
   * support it.
   *
   * Name the type you expect as the type argument, as in
   * `request<string>('eth_chainId', [])`.
   *
   * @typeParam T - The type you expect the node's result to have. It is not checked: the result is returned as the node sent it.
   * @param method - The JSON-RPC method name, such as `eth_getBlockByNumber`.
   * @param params - The method's parameters, in order.
   * @returns The `result` field of the RPC response, typed as `T`.
   */
  request<T>(method: string, params: readonly unknown[]): Promise<T>;
}
