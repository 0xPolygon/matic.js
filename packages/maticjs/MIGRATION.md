# Migration: 3.x → 4.0

`@polygonlabs/maticjs` 4.0 is a clean break from the
`@maticnetwork/maticjs` 3.x line. The bridge protocol it speaks
hasn't changed; the SDK around it has been rewritten to remove the
plugin layer, drop legacy big-number types, and surface configuration
errors at construction time. This guide walks every breaking change in
the order most consumers will hit them.

If you are starting a new integration, skip this file and read the
package [README](./README.md).

## Package scope: `@maticnetwork/maticjs` → `@polygonlabs/maticjs`

The package keeps its name and moves to the official `@polygonlabs`
npm scope: versions up to 3.x remain published as
`@maticnetwork/maticjs`, and 4.0 onwards ships as
`@polygonlabs/maticjs`. The package is also narrowed to what it
actually covers today — the Polygon **PoS bridge** and **PoS staking**
(staking moves in from the separate 3.x staking plugin; see "Staking"
below). The zkEVM bridge surface the 3.x line also shipped is gone, because the zkEVM
network has reached end of life (see "zkEVM" at the bottom of this
guide).

Update the install:

```diff
-pnpm remove @maticnetwork/maticjs @maticnetwork/maticjs-ethers @maticnetwork/maticjs-web3
+pnpm add @polygonlabs/maticjs
+# plus your existing peer:
+pnpm add viem      # or ethers (v5 or v6)
```

And every import:

```diff
-import { POSClient, use } from '@maticnetwork/maticjs';
-import { Web3ClientPlugin } from '@maticnetwork/maticjs-web3';
+import { POSClient } from '@polygonlabs/maticjs';
```

`@polygonlabs/maticjs` no longer ships any `*-web3` / `*-ethers`
companion packages; the parent-chain client is configured directly on
`POSClient.init` (see "Plugin removal" below).

### ESM-only (no CommonJS build)

The legacy package shipped CommonJS (plus a UMD browser bundle); 4.0
ships **ES modules only**, because its own dependencies are ESM-only —
a `.cjs` artifact could never actually load them. 4.0 requires Node
22.12 or later and is tested on Node 22, 24 and 26; Node 20 is
end-of-life and no longer supported. From a CommonJS project:

```js
// CJS file (CommonJS has no top-level await):
async function main() {
  const { POSClient } = await import('@polygonlabs/maticjs');
  // ...
}
main();

// or require() of ES modules, which every supported Node runs natively:
const { POSClient } = require('@polygonlabs/maticjs');
```

There is no UMD/script-tag bundle; browser consumers use a bundler
(Vite, webpack, esbuild), which handles ESM natively.

## Plugin removal: pass clients directly to `POSClient.init`

The 3.x SDK required calling `use(Plugin)` at module load time to
register a global EVM-library implementation, then passing raw provider
objects into a generic `init(...)`. That design forced every consumer
to mutate global state during application boot, made multi-version
co-existence impossible (you can only `use` one plugin), and hid the
parent/child wiring in implementation detail.

4.0 replaces the plugin with **per-library adapter factories** imported
from a subpath. The consumer constructs their own viem / ethers client,
wraps it with the matching factory, and passes the result as `parent` /
`child`. There is no global state, no plugin to register, and the main
entry pulls in no web3 library — you import only the adapter for the
library you actually use, so the bundle stays minimal and statically
analysable.

```diff
-import { POSClient, use } from '@maticnetwork/maticjs';
-import { Web3ClientPlugin } from '@maticnetwork/maticjs-web3';
-
-use(Web3ClientPlugin);
-const client = new POSClient();
-await client.init({
-  network: 'testnet',
-  version: 'amoy',
-  parent: { provider: parentWeb3Provider, defaultConfig: { from } },
-  child:  { provider: childWeb3Provider,  defaultConfig: { from } }
-});

+import { POSClient } from '@polygonlabs/maticjs';
+import { viemAdapter } from '@polygonlabs/maticjs/viem';
+
+const pos = await POSClient.init({
+  network: 'amoy',
+  parent: viemAdapter({ public: parentPublic, wallet: parentWallet }),
+  child:  viemAdapter({ public: childPublic,  wallet: childWallet  })
+});
```

The factory lives at a library-specific subpath:

| Your client library | Import                           | Factory call                            |
| ------------------- | -------------------------------- | --------------------------------------- |
| viem                | `@polygonlabs/maticjs/viem`      | `viemAdapter({ public, wallet })`       |
| ethers v5           | `@polygonlabs/maticjs/ethers-v5` | `ethersV5Adapter({ provider, signer })` |
| ethers v6           | `@polygonlabs/maticjs/ethers-v6` | `ethersV6Adapter({ provider, signer })` |

`POSClientConfig.parent` / `.child` are typed as the SDK's `Adapter`
interface (exported from the main entry for consumers who want to type
their own wiring). There is no `kind` discriminator and no
`ParentClientConfig` union — those existed in an interim design and
were removed before 4.0 in favour of the factory pattern, which keeps
viem and ethers as fully optional peers (importing the SDK never
references a library you didn't install).

`POSClient.init` is the only public constructor — the class
constructor itself is private so misuse (skipping the address-index
validation, forgetting to inject the bridge helpers) cannot happen.

## bigint everywhere

Every numeric parameter and return value is now native `bigint`. The
3.x SDK accepted any of `string | number | BN | BaseBigNumber`,
threaded values through a runtime `Converter`, and returned big-number
wrappers (`BN` from web3, `BigNumber` from ethers v5). 4.0 demands the
boundary be drawn at the consumer:

```diff
-import BN from 'bn.js';
-await erc20.deposit(new BN('1000000'), userAddress);
-
-import { BigNumber } from 'ethers';
-await erc20.approve(BigNumber.from('1000000'));

+await pos.parent.erc20(token).deposit(1_000_000n, userAddress);
+await pos.parent.erc20(token).approve(1_000_000n);
```

If you are still on ethers v5 in the rest of your application, convert
`BigNumber` at the SDK boundary:

```ts
const balance: BigNumber = await someEthersV5Call();
await pos.parent.erc20(token).deposit(balance.toBigInt(), userAddress);
```

ethers v5 has exposed `BigNumber.toBigInt()` since 5.6.0; the SDK's
peer-dep range requires `^5.6.0 || ^6.0.0`.

## Method renames

The 3.x bridge surface mixed verb-noun and noun-verb conventions
(`withdrawStart` next to `getCheckpoint`). 4.0 normalises everything
to verb-noun:

| 3.x                                          | 4.0                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------- |
| `erc20.withdrawStart(amount)`                | `erc20.startWithdraw(amount)`                                              |
| `erc721.withdrawStart(tokenId)`              | `erc721.startWithdraw(tokenId)`                                            |
| `erc1155.withdrawStart(id, amount)`          | `erc1155.startWithdraw(id, amount)`                                        |
| `erc20.withdrawExit(burnTxHash)`             | `erc20.completeWithdraw(burnTxHash)`                                       |
| `erc20.withdrawExitFaster(burnTxHash)`       | `erc20.completeWithdrawFast(burnTxHash)`                                   |
| `erc721.withdrawStartWithMetaData(tokenId)`  | `erc721.startWithdrawWithMetaData(tokenId)`                                |
| `erc721.withdrawStartMany(tokenIds)`         | `erc721.startWithdrawMany(tokenIds)`                                       |
| `erc1155.withdrawStartMany(ids, amounts)`    | `erc1155.startWithdrawMany(ids, amounts)`                                  |
| `erc721.withdrawExit(burnTxHash)`            | `erc721.completeWithdraw(burnTxHash)`                                      |
| `erc721.withdrawExitOnIndex(burnTxHash, i)`  | `erc721.completeWithdrawOnIndex(burnTxHash, i)`                            |
| `erc721.withdrawExitFaster(burnTxHash)`      | `erc721.completeWithdrawFast(burnTxHash)`                                  |
| `erc1155.withdrawExit(burnTxHash)`           | `erc1155.completeWithdraw(burnTxHash)`                                     |
| `erc1155.withdrawExitFaster(burnTxHash)`     | `erc1155.completeWithdrawFast(burnTxHash)`                                 |
| `erc1155.withdrawExitMany(burnTxHash)`       | `erc1155.completeWithdrawMany(burnTxHash)`                                 |
| `erc1155.withdrawExitFasterMany(burnTxHash)` | `erc1155.completeWithdrawFastMany(burnTxHash)`                             |
| `client.etheriumSha3(...)`                   | _removed_ — call `Adapter.keccak256(bytes)` or use viem/ethers' own helper |
| `client.encode(value, type)`                 | _removed_ — vendor your own ABI helper or use viem/ethers' own coder       |

`completeWithdraw` accepts `{ isFast: true }` as an option, so the
`completeWithdrawFast` method is just a shorthand. The legacy SDK
returned a different shape from the two paths; 4.0 returns the same
`TxResult` for both.

## Error handling

The 3.x SDK threw plain `{ message, type }` objects assembled by an
`ErrorHelper`, where `type` carried a lowercase-snake `ERROR_TYPE`
string (e.g. `'burn_tx_not_checkpointed'`). The thrown value was not
even an `Error` instance, so stack traces and `instanceof` checks were
unavailable. Errors from the wallet, RPC node or client library were
rethrown as they were.

That last part is unchanged in 4.0. SDK errors are errors from this SDK;
errors from ethers, viem, your wallet or your RPC transport are rethrown
exactly as they came, the same object, and the SDK never wraps them and
never uses them as causes. Keep handling those the way you did in 3.x.

For conditions the SDK detects itself, 4.0 replaces the 3.x error object
and its `ERROR_TYPE` strings with named `Error` classes, all extending
[`VError`][verror]. There are two kinds:

- **Condition errors** say what went wrong, such as
  `BurnTxNotCheckpointedError` or `TransactionRevertedError`, with typed
  details on `info`.
- **Operation errors** say which public call failed. A public method wraps
  each condition it detects in one, such as `ExitError` from
  `completeWithdraw` or `ConfirmationError` from `confirmed()`. Its
  message starts with the method name: `completeWithdraw failed: …`.

The operation error's `cause` is the condition error. A condition's own
`cause`, when it has one, is the SDK's own fetch or parser error, as a copy
with RPC `?token=` values redacted. Recognise SDK errors by name anywhere in
that chain, with each class's static finders:

- `XxxError.find(err)` returns the first error in the chain with that
  name, with `info` typed for the class, or `null`.
- `XxxError.has(err)` returns whether there is one.
- `isMaticjsError(err)` returns `true` when any error in the chain came
  from the SDK.

They match by name rather than with `instanceof`, so they keep working
when a bundle holds two copies of the package, or on an error read back
from JSON.

The classes for conditions 3.x already reported carry the exact 3.x string
(typos included) on `type`. The thrown error is now the operation error,
though, so `err.type` on it is `undefined`. Test for the condition class
instead:

```diff
-if (err.type === 'burn_tx_not_checkpointed') {
+if (BurnTxNotCheckpointedError.has(err)) {
   // wait, then retry: the checkpoint hasn't landed yet
 }
```

`BurnTxNotCheckpointedError.find(err)?.type` still reads
`'burn_tx_not_checkpointed'`, and the exported `LegacyErrorType` union
lists every 3.x string the SDK still raises.

```ts
import {
  BurnTxNotCheckpointedError,
  isMaticjsError,
  ProofApiNotSetError
} from '@polygonlabs/maticjs';

try {
  await pos.parent.erc20(token).completeWithdrawFast(burnTxHash);
} catch (err) {
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 4001) {
    // the wallet's own rejection, rethrown unchanged as in 3.x
  } else if (BurnTxNotCheckpointedError.has(err)) {
    // wait, then retry: the checkpoint hasn't landed yet
  } else if (ProofApiNotSetError.has(err)) {
    // misconfiguration: set `proofGenerationApiUrl` on POSClient.init
  } else if (isMaticjsError(err)) {
    // any other SDK failure; the message names the method that failed
  }
  // anything else is your wallet's, node's or library's own error
  throw err;
}
```

Argument guard failures (a missing `spenderAddress`, a call on the wrong
chain, an oversized batch) surface as rejected promises, never as
synchronous throws, so `.catch()` handles them. The exception is an
adapter's synchronous `keccak256`, which throws `InvalidHexStringError`
directly for odd-length or non-hex input.

### Condition errors

| Class                                | Raised when                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Legacy 3.x `type`                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `AllowedOnRootError`                 | A parent-chain-only method was called on a child-chain token (`deposit` on child, etc.)                                                                                                                                                                                                                                                                                                                                                                                   | `allowed_on_root`                   |
| `AllowedOnChildError`                | A child-chain-only method was called on a parent-chain token (`startWithdraw` on parent, etc.)                                                                                                                                                                                                                                                                                                                                                                            | `allowed_on_child`                  |
| `BurnTxNotCheckpointedError`         | `completeWithdraw` ran before the burn transaction's block was checkpointed on the parent chain                                                                                                                                                                                                                                                                                                                                                                           | `burn_tx_not_checkpointed`          |
| `Eip1559NotSupportedError`           | EIP-1559 fee fields were supplied for a chain without EIP-1559                                                                                                                                                                                                                                                                                                                                                                                                            | `eip-1559_not_supported`            |
| `ProofApiNotSetError`                | `completeWithdrawFast` or another fast-exit path ran without `proofGenerationApiUrl` configured                                                                                                                                                                                                                                                                                                                                                                           | `proof_api_not_set`                 |
| `InvalidTokenTypeError`              | The token is not registered with the RootChainManager, so it has no predicate                                                                                                                                                                                                                                                                                                                                                                                             | —                                   |
| `ContractNotAvailableOnNetworkError` | A call needs a contract that has no address on the active network: `depositEtherWithGas` / `depositWithGas` where no `GasSwapper` exists, `approveAllForMintable` where the index has no mintable-ERC-1155 predicate, or a staking contract missing from the address index                                                                                                                                                                                                | `bridge_adapter_address_not_passed` |
| `TxOptionNotObjectError`             | Transaction options were passed as something other than an object (including `null` or an array), as 3.x also rejected                                                                                                                                                                                                                                                                                                                                                    | `transation_object_not_object`      |
| `UnsupportedNetworkError`            | The signing wallet reports a different chain than the write expects; `info` carries `expected` and `actual`                                                                                                                                                                                                                                                                                                                                                               | —                                   |
| `Web3ClientNotInitializedError`      | A write went through an adapter with no signer or wallet, or a bridge flow needed a JSON-RPC `send` the provider lacks                                                                                                                                                                                                                                                                                                                                                    | —                                   |
| `InvalidHexStringError`              | A hex helper received a value that isn't `0x`-prefixed hex, or `keccak256` / `hexToBytes` got odd-length or non-hex input                                                                                                                                                                                                                                                                                                                                                 | —                                   |
| `NegativeBigNumberError`             | A negative bigint reached a code path that requires unsigned values                                                                                                                                                                                                                                                                                                                                                                                                       | —                                   |
| `InvalidNumericValueError`           | A numeric argument or response was not a valid number                                                                                                                                                                                                                                                                                                                                                                                                                     | —                                   |
| `BufferTypeRequiredError`            | An internal helper expected a `Uint8Array` and got something else                                                                                                                                                                                                                                                                                                                                                                                                         | —                                   |
| `UnsupportedKeccakBitWidthError`     | The keccak helper was called with a width other than 256                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                   |
| `MerkleTreeRequiresLeavesError`      | The Merkle-proof builder was given zero leaves                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                   |
| `MerkleTreeDepthExceededError`       | The Merkle-proof depth exceeded the protocol's maximum                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                   |
| `StateSyncedEventNotFoundError`      | `getDepositStatus` couldn't find the `StateSynced` event in the deposit receipt                                                                                                                                                                                                                                                                                                                                                                                                | —                                   |
| `ProofNodeKeyMismatchError`          | An internal proof-tree consistency check failed                                                                                                                                                                                                                                                                                                                                                                                                                           | —                                   |
| `ReceiptsRootMismatchError`          | The receipts trie built for an exit proof does not reproduce the block's `receiptsRoot` (the proof would be rejected on-chain); `info` carries the block number, block hash and both roots                                                                                                                                                                                                                                                                                | —                                   |
| `TransactionHashRequiredError`       | A bridge call was made without the burn transaction hash                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                   |
| `TransactionNotFoundError`           | A referenced transaction has no receipt yet (not mined, or an unknown hash). Usually transient; retry after the transaction lands. With ethers v6, `confirmed()` also raises it when the wait ends with no receipt because the transaction was replaced or dropped                                                                                                                                                                                                        | —                                   |
| `TransactionRevertedError`           | `confirmed()` saw the transaction mine but revert. `info.receipt` carries the full receipt and `info.transactionHash` the hash of the transaction that mined (for a fee-bumped re-send that reverted, the re-send's hash)                                                                                                                                                                                                                                                 | —                                   |
| `TransactionReplacedError`           | `confirmed()` saw another transaction take the nonce (a wallet cancel or a different call). `info.reason` is `'cancelled'` or `'replaced'`; `info.replacementHash` and `info.receipt` describe the other transaction                                                                                                                                                                                                                                                      | —                                   |
| `FeeEstimationFailedError`           | A write without `maxPriorityFeePerGas` could not price its fee: the node's `eth_maxPriorityFeePerGas` answer was not a quantity the SDK could parse (ethers v5; ethers v6 only after ethers' own fee data also failed), or, under ethers v5, no JSON-RPC provider was available to ask. A node error during the lookup is the node's own error, rethrown unchanged. Pass `maxPriorityFeePerGas` to skip the lookup. viem prices with its own estimate and never raises it | —                                   |
| `HttpRequestFailedError`             | An HTTP fetch (address index, proof API) failed: a network error, a non-2xx status, or a non-JSON body. `info` carries the URL, status and a body snippet                                                                                                                                                                                                                                                                                                                 | —                                   |
| `BatchSizeLimitExceededError`        | An ERC-721 `depositMany` / `startWithdrawMany` (or its `prepare*` variant) was given more than 20 token ids, the bridge contracts' per-transaction limit. ERC-1155 batch calls are not size-checked client-side                                                                                                                                                                                                                                                           | —                                   |
| `LogNotFoundInReceiptError`          | The receipt didn't contain the log the bridge decoder expected                                                                                                                                                                                                                                                                                                                                                                                                            | —                                   |
| `NegativeIndexError`                 | A negative index was passed to a positional helper                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                   |
| `IndexOutOfBoundsError`              | An index was past the end of the matching logs                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                   |
| `BridgeEventDecodeFailedError`       | On-chain or HTTP data didn't decode into the expected shape                                                                                                                                                                                                                                                                                                                                                                                                               | —                                   |
| `AdapterResultMismatchError`         | A contract read returned a value that does not match the ABI: fix a custom adapter's `read()`, or report it if the adapter is viem, ethers v5 or ethers v6                                                                                                                                                                                                                                                                                                                | —                                   |
| `NullSpenderAddressError`            | `approve` or `getAllowance` ran on a child-chain token without an explicit `spenderAddress`                                                                                                                                                                                                                                                                                                                                                                               | `null_spender_address`              |
| `OnlyAllowedOnMainnetError`          | A mainnet-only call (e.g. `depositEtherWithGas`) was made on a testnet                                                                                                                                                                                                                                                                                                                                                                                                    | `allowed_on_mainnet`                |
| `PermitNotSupportedError`            | A permit helper was called on a staking token without EIP-2612 `permit`                                                                                                                                                                                                                                                                                                                                                                                                   | —                                   |
| `UntrustedPredicateError`            | A default-spender approval was refused because the predicate the RootChainManager reported is not in the address index                                                                                                                                                                                                                                                                                                                                                    | —                                   |
| `CheckpointRangeInvalidError`        | A checkpoint range from the chain does not contain the burn's block, is inverted, or spans more than 65,536 blocks                                                                                                                                                                                                                                                                                                                                                        | —                                   |
| `DepositNotReplayableError`          | `replayDeposit` / `prepareReplayDeposit` was asked to replay a deposit whose status is not `delivery-failed` with `replayable: true`; `info.status` is the status the SDK read | — |
| `ExitNotStartedError`                | The transaction given as a Plasma withdrawal's confirm did not start an exit for that burn. Pass the transaction `confirmWithdraw` returned for this burn; if none was sent yet, call `confirmWithdraw` first                                                                                                                                                                                                                                                             | —                                   |
| `ExitQueueEmptyError`                | A Plasma `completeWithdraw` / `processExits` found nothing queued for the tokens named, so a transaction would spend gas and process nothing. Another caller may already have processed the exit: read `getWithdrawStatus` before retrying                                                                                                                                                                                                                                | —                                   |
| `ExitGasLimitTooLowError`            | The `gasLimit` passed to a Plasma `processExits` / `completeWithdraw` is below the least limit the SDK accepts, `info.minimum` (the contract's `PROCESS_EXIT_GAS_LIMIT` plus 50,000 where it declares one, else its `ON_FINALIZE_GAS_LIMIT` plus 30,000). It is a lower bound: with `PROCESS_EXIT_GAS_LIMIT` it sits just below the smallest limit that pays an exit (about 852,167 at an 800,000 gate), so no limit that pays is refused, while one between the floor and about 852,000 completes without processing anything. Omit `gasLimit` and let the SDK size it; a limit at or above `info.minimum` is sent as given and can still process nothing, so read `getWithdrawStatus` to learn whether the exit completed                                                                                 | —                                   |
| `NativeBurnValueMismatchError`       | A Plasma `startWithdraw` / `prepareStartWithdraw` on the child chain's native token was given an `options.value` different from `amount`. The burn requires the value attached to equal the amount, so the SDK refuses it before sending; omit `options.value` and the SDK attaches `amount`                                                                                                                                                                              | —                                   |
| `ChildBurnValueNotAllowedError`      | A Plasma `startWithdraw` / `prepareStartWithdraw` on a child token other than the native one was given a non-zero `options.value`. That token's `withdraw` is payable and keeps any value sent with it, so the SDK refuses the burn before anything is estimated, sent or prepared; omit `options.value`                                                                                                                                                                  | —                                   |

`ExitNotStartedError`, `ExitQueueEmptyError`, `ExitGasLimitTooLowError`,
`NativeBurnValueMismatchError` and `ChildBurnValueNotAllowedError` are raised only
by the Plasma bridge and are exported from `@polygonlabs/maticjs/plasma`.

The 3.x type `allowed_on_non_native_token` is never raised by 4.0. Only
the zkEVM bridge raised it, and 4.0 does not include the zkEVM bridge (see
[zkEVM](#zkevm)), so there is no class for it.

Not every failed exit is an SDK condition. Exits are enabled per token by
the bridge, and `RootChainManager.exit` reverts with `EXIT_DISABLED`
for USDT burns. If `completeWithdraw` (or a `prepareCompleteWithdraw`
payload you send yourself) fails with this revert, check whether exits
are enabled for that token; do not retry.

### Status reads return a reason instead of throwing

In 3.x `isWithdrawExited` threw "Burn transaction has not been checkpointed
as yet" for a burn that was not checkpointed, and `isCheckPointed` and
`isDeposited` returned a bare boolean. 4.0 has one method per question, and
it returns the answer together with the reason, as data. It never throws the
condition it asks about, and there is no boolean twin to call beside it (two
calls can disagree, and an object is always truthy, so a status read is never
named `is*`).

| 3.x                                       | 4.0                                                    | Returns                                                                      |
| ----------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `isWithdrawExited(burnTx)` (per token)    | `getWithdrawExitStatus(burnTx)`                        | `{ exited: true }` or `{ exited: false, reason: 'pending' \| 'not-checkpointed' \| 'not-exited' }` |
| `isWithdrawExitedOnIndex(burnTx, i)`      | `erc721.getWithdrawExitStatusOnIndex(burnTx, i)`       | the same, for the n-th token                                                 |
| `isWithdrawExitedMany(burnTx)` (ERC-1155) | `erc1155.getWithdrawExitStatusMany(burnTx)`            | the same, for the batch transfer                                             |
| _(new)_                                   | `erc721.getWithdrawExitStatusOnIndices(burnTx, [i…])`  | one status per index                                                         |
| `pos.isWithdrawn(burnTx, sig)`            | `pos.getWithdrawStatus(burnTx, sig)`                   | `WithdrawStatus`                                                             |
| `pos.isWithdrawnOnIndex(burnTx, sig, i)`  | `pos.getWithdrawStatusOnIndex(burnTx, sig, i)`         | `WithdrawStatus`                                                             |
| `pos.isCheckPointed(burnTx)`              | `pos.getCheckpointStatus(burnTx)`                      | `{ checkpointed: true }` or `{ checkpointed: false, reason: 'pending' \| 'not-checkpointed' }` |
| `pos.isDeposited(depositTx)`              | `pos.getDepositStatus(depositTx)`                      | `{ deposited: true }` or `{ deposited: false, reason: 'pending' \| 'not-synced' }` or `{ deposited: false, reason: 'delivery-failed', stateId, receiver, record, replayable }` |

Replace `if (await isWithdrawExited(tx))` with
`(await getWithdrawExitStatus(tx)).exited`, and remove any `catch` that
treated the 3.x error as "not exited yet": the reason is the answer.
Errors remain for invalid input, a transaction that does not exist, and
failures of your own library, wallet or RPC; `completeWithdraw` and
`buildExitPayload` still reject with `BurnTxNotCheckpointedError`. Reads that
ask about a plain chain fact with no reason (`isApproved`, `isApprovedAll`,
`isExitProcessed`, `isLocked`) keep their names and resolve a boolean.

### Operation errors

| Class                 | Thrown by                                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InitError`           | `POSClient.init`, `StakingClient.init`, `PlasmaClient.init`                                                                                                                      |
| `AddressLookupError`  | `getAddresses` (including `PlasmaClient.getAddresses`), `getPredicateAddress`, and the staking contracts' `getAddress`                                                           |
| `BridgeStatusError`   | `getWithdrawStatus` (PoS and Plasma), `getWithdrawStatusOnIndex`, `getCheckpointStatus`, `getDepositStatus`, the tokens' `getWithdrawExitStatus*` reads, `RootChainManager.isExitProcessed` |
| `ProofBuildError`     | `buildExitPayload`, `buildExitPayloadOnIndex`, `buildExitPayloads`, `getBlockProof`                                                                                              |
| `CheckpointReadError` | `RootChain.getLastChildBlock`, `RootChain.findRootBlockFromChild`                                                                                                                |
| `TokenReadError`      | Token reads: `getBalance`, `getAllowance`, `getTokensCount`, `getTokenIdAtIndexForUser`, `getAllTokens`, `isApproved`, `isApprovedAll`                                           |
| `ApproveError`        | `approve`, `approveMax`, `approveAll`, `approveAllForMintable` and their `prepare*` siblings                                                                                     |
| `DepositError`        | `deposit`, `depositMany`, `depositWithGas`, `depositEther`, `depositEtherWithGas` and their `prepare*` siblings, `replayDeposit`, `prepareReplayDeposit`                                                                  |
| `WithdrawStartError`  | `startWithdraw`, `startWithdrawMany`, `startWithdrawWithMetaData` and their `prepare*` siblings                                                                                  |
| `ExitError`           | `completeWithdraw`, `completeWithdrawFast`, `completeWithdrawOnIndex`, `completeWithdrawMany`, `completeWithdrawFastMany`, `RootChainManager.exit`, and on the Plasma bridge `confirmWithdraw`, `confirmWithdrawFast`, `PlasmaClient.processExits`, `getProcessExitsGasLimit` and `getCompleteWithdrawGasLimit`, all with their `prepare*` siblings where they have one |
| `TransferError`       | `transfer`, `prepareTransfer`                                                                                                                                                    |
| `ConfirmationError`   | `TxResult.confirmed()`                                                                                                                                                           |
| `StakingReadError`    | Staking reads                                                                                                                                                                    |
| `StakingWriteError`   | Staking writes and their `prepare*` siblings                                                                                                                                     |
| `PermitError`         | `StakingToken.preparePermit`                                                                                                                                                     |

A public method that calls another public method still throws one
operation error, named for the method you called: `completeWithdrawFast`
rejects with a single `ExitError` whose `info.operation` is
`'completeWithdrawFast'`. Besides `operation`, `info` carries `mode`
(`'write'`, `'prepare'`, `'read'`, `'confirm'` or `'init'`) and whatever
the call knew, such as the token address, chain id or transaction hash.

The operation error's message includes the reason the call failed: the
condition's one-line summary. When the condition's own cause carries text
its message leaves out, the SDK appends it as `; root cause: <text>`.

### Wallet and library errors

As in 3.x, a wallet rejection, a node error or a library error reaches your
`catch` as that library's own error, the very object it threw: the SDK
does not wrap it, copy it or change its message. A check for the wallet's
numeric `code` of `4001`, viem's `UserRejectedRequestError`, or ethers'
`ACTION_REJECTED` / `CALL_EXCEPTION` codes works on the thrown value
exactly as it did:

```ts
try {
  await erc20.approve(amount);
} catch (err) {
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 4001) {
    // the user rejected the request in their wallet
  }
  throw err;
}
```

That includes `confirmed()` under ethers: a mined revert rejects with
ethers' `CALL_EXCEPTION`, a cancelled or replaced transaction with its
`TRANSACTION_REPLACED`. viem reports neither, so there the SDK detects
them from the receipt and raises `TransactionRevertedError` /
`TransactionReplacedError` under a `ConfirmationError`.

`rootCause(err)` is a utility for reaching the cause inside an SDK
condition: it follows `cause` to the deepest error, then steps into that
error's `info.error` or `error` while there is one, which is where ethers
keeps the provider's raw error. Applied to an ethers error you caught, it
reaches the node's own `{ code, message }` (ethers v5 over HTTP nests it
inside its own `SERVER_ERROR`). The result is typed `unknown` because
those steps can land on a plain JSON-RPC error object, so check its shape
before reading fields. It is `null` when `err` is not an `Error`.

Known gap: when the wallet's message contains "user denied", ethers v5
throws its own `ACTION_REJECTED` error and discards the wallet's error,
so no `4001` is available; check for `code === 'ACTION_REJECTED'` too.

### Structured `info`

Every error carries structured debug data on `info` (token addresses,
transaction hashes, chain ids). This is the inherited `info` field from
[`VError`][verror]. Loggers that walk own enumerable properties on
`Error` instances (pino, winston, Sentry's default scrubber, …) see
`info` in the JSON serialization. Use `VError.info(err)` (or the
standalone `info(err)` helper) to get the merged set across the full
cause chain.

## `parent` / `child` namespaces

Token operations were previously routed through a single overloaded
factory — `client.erc20(addr, isParent?)` — with a boolean argument
disambiguating which chain you meant. 4.0 splits the factory in two:

```diff
-const goerliErc20 = client.erc20(parentToken, true);   // parent
-const polygonErc20 = client.erc20(childToken);          // child (default)

+const parentErc20 = pos.parent.erc20(parentToken);
+const childErc20  = pos.child.erc20(childToken);
```

The `isParent` boolean is gone everywhere, including ERC-721 and
ERC-1155. The two namespaces share no state — calling
`pos.parent.erc20(addr)` returns a fresh wrapper bound to the parent
adapter, `pos.child.erc20(addr)` to the child adapter; both are cheap
to construct.

## ETH deposits hoisted to `POSClient`

Native-ETH deposits used to live as `_depositEther` on every ERC-20
instance, which was vestigial — they didn't read any ERC-20 state and
the receiver-token concept doesn't apply to native ETH. 4.0 hoists
them to the top-level client where they belong:

```diff
-await client.erc20(parentToken, true).depositEther(amount, userAddress);
-await client.erc20(parentToken, true).depositEtherWithGas(amount, userAddress, swapEthAmount, swapCallData);

+await pos.depositEther(amount, userAddress);
+await pos.depositEtherWithGas(amount, userAddress, swapEthAmount, swapCallData);
```

`depositEtherWithGas` is mainnet-only, because the `GasSwapper`
contract is only deployed on Ethereum mainnet. On a network whose
address index carries no GasSwapper (Amoy), it rejects with a
`DepositError` caused by `ContractNotAvailableOnNetworkError`; the
`OnlyAllowedOnMainnetError` guard fires when a GasSwapper address exists
but the connected parent chain isn't mainnet (e.g. a custom `addresses`
override on a fork).

## Unsigned transactions: `prepareXxx()` for smart wallets, batchers, off-chain signers

Every public write on the SDK has a sibling `prepareXxx` method that returns
`{ to, data, value? }` instead of broadcasting. This replaces the legacy
`option.returnTransaction` flag (which was clumsy: same return type meaning
two different things depending on a boolean) with two distinct, statically-
typed methods.

```ts
// Default — broadcast.
const result = await pos.parent.erc20(addr).approve(1_000n);
await result.confirmed();

// Same call, prepared (not broadcast). Forward to a smart-contract wallet,
// batch with other operations, sign offline, etc.
const tx = await pos.parent.erc20(addr).prepareApprove(1_000n);
//   tx.to    — the contract to call
//   tx.data  — encoded calldata
//   tx.value — wei to attach (omitted when zero)

await safeClient.proposeTransaction({
  to: tx.to,
  data: tx.data,
  value: tx.value ?? 0n
});
```

Every write method gets a `prepareXxx` sibling: `prepareApprove`,
`prepareApproveMax`, `prepareDeposit`, `prepareDepositWithGas`,
`prepareStartWithdraw`, `prepareCompleteWithdraw`, `prepareCompleteWithdrawFast`,
`prepareCompleteWithdrawOnIndex` (ERC721), `prepareTransfer`, etc., plus
`prepareDepositEther` and `prepareDepositEtherWithGas` on `POSClient` for
ETH deposits.

The prepared path is pure — no chain-id lookup, no gas estimation, no fee-cap
guard. The wallet that eventually signs the transaction fills those in. If
you need a pre-computed gas estimate, call your own client's `estimateGas`
against the prepared `to`/`data`/`value`. The one exception is
`prepareReplayDeposit`, which reads the deposit's receipt and the state
receiver's failed record to build its calldata; it still estimates no gas and
checks no chain id.
The Plasma exit prepares (`prepareConfirmWithdraw`, `prepareCompleteWithdraw`,
`prepareProcessExits`) also read the chain; see the
[README](./README.md#plasma-bridge).

## Direct access to bridge helpers (`buildExitPayload`, `getCheckpointStatus`, …)

The 3.x SDK exposed `pos.client.exitUtil` directly, which several services
relied on for non-token use cases — exit payloads for sync block events,
custom bridge events, etc. (Plasma exit payloads are built by the Plasma client; see
[Plasma](#plasma-from-maticnetworkmaticjs-plasma).) The new SDK exposes those helpers
as flat methods on `POSClient`:

| 3.x                                                            | 4.0                                                                                                                                                                                                                              |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pos.exitUtil.buildPayloadForExit(burnTx, sig, fast)`          | `pos.buildExitPayload(burnTx, sig, fast?)`                                                                                                                                                                                       |
| `pos.exitUtil.buildPayloadForExit(burnTx, sig, fast, i)`       | `pos.buildExitPayloadOnIndex(burnTx, sig, i, fast?)`                                                                                                                                                                             |
| `pos.exitUtil.buildMultiplePayloadsForExit(burnTx, sig, fast)` | `pos.buildExitPayloads(burnTx, sig, fast?)` → `string[]`                                                                                                                                                                         |
| `pos.isCheckPointed(burnTx)`                                   | `pos.getCheckpointStatus(burnTx)`                                                                                                                                                                                                   |
| `pos.isDeposited(depositTx)`                                   | `pos.getDepositStatus(depositTx)` — now also reports `'delivery-failed'`                                                                                                                                                                                                   |
| — (no 3.x equivalent)                                          | `pos.replayDeposit(depositTx)` / `pos.prepareReplayDeposit(depositTx)` — resend a delivery that failed on the child chain |
| `pos.exitUtil.getBlockProof(blockNum, { start, end })`         | `pos.getBlockProof(blockNum, { start, end })`                                                                                                                                                                                    |
| `pos.exitUtil.rootChain.getLastChildBlock()`                   | `pos.rootChain.getLastChildBlock()`                                                                                                                                                                                              |
| `pos.exitUtil.rootChain.findRootBlockFromChild(n)`             | `pos.rootChain.findRootBlockFromChild(n)`                                                                                                                                                                                        |
| `erc20.isWithdrawExited(burnTx)` (per token class)             | `erc20.getWithdrawExitStatus(burnTx)` — or flat `pos.getWithdrawStatus(burnTx, sig)` with an explicit event signature                                                                                                                       |
| `erc721.isWithdrawExitedOnIndex(burnTx, i)`                    | `erc721.getWithdrawExitStatusOnIndex(burnTx, i)` — or flat `pos.getWithdrawStatusOnIndex(burnTx, sig, i)`                                                                                                                                   |
| _(internal)_ predicate lookup inside the token classes         | `pos.getPredicateAddress(token)` — now public                                                                                                                                                                                    |
| `pos.exitUtil.getExitHash(burnTx, i, sig)`                     | _dropped_ — `pos.getWithdrawStatus` / `getWithdrawStatusOnIndex` cover the exit-status check the hash fed; consumers needing the raw hash compute `keccak256(solidityPack(blockNumber, receiptPathNibbles, logIndex))` with their own client |

The token classes (`pos.parent.erc20(...).completeWithdraw(...)`, etc.)
still wrap these helpers for the 95% case; reach for the flat methods only
when you need to build exit data outside the standard flows.

To check whether the tokens of an ERC-721 `startWithdrawMany` burn have
exited, call `erc721.getWithdrawExitStatusOnIndices(burnTx, indices)` (or
`erc721.getWithdrawExitStatusOnIndex(burnTx, i)` per token). Each token in a
batch burn is exited through its own `Transfer` log
(`completeWithdrawOnIndex`) and recorded under that log's index. 3.x's
`erc721.isWithdrawExitedMany` is gone — see
[Dropped methods](#erc721iswithdrawexitedmanyburntxhash).

`getDepositStatus(depositTxHash)` reports whether a deposit has been processed on the
child chain, and if not whether it is `'pending'`, `'not-synced'` or
`'delivery-failed'` (it reads the child `StateReceiver.lastStateId()` and compares
it to the `StateSynced` event in the parent-chain deposit receipt, then checks
the receiver's failed-record slots for that state id) — the
standard "has my deposit landed on Polygon yet?" poll. `buildExitPayloads`
(plural) returns every exit payload for a burn tx that emitted multiple
matching logs, the equivalent of the old `buildMultiplePayloadsForExit`.

**Deliveries can fail on the child chain.** Since the Uburu fork (November 2026)
each state-sync delivery on Polygon PoS runs under a per-record gas limit read
from an on-chain gas oracle: 160,000 gas on mainnet at the time of writing
(November 2026), changeable by the oracle's owner. A deposit whose child-side
processing needs more than that is committed as failed: the tokens stay locked
on the parent chain and nothing is minted on the child chain. Enumerable
ERC-721 child tokens exceed the cap today. Deliveries also failed before the fork, when the child-side call reverted; those are reported too. `getDepositStatus` reports this as
`{ deposited: false, reason: 'delivery-failed', stateId, receiver, record, replayable }`.
The SDK reports the condition; it cannot prevent it. The check needs a child chain whose `StateReceiver` has the Uburu fork's failed-record store, as Polygon mainnet and Amoy do; on an older child chain the read rejects with your client library's call error. Failed deliveries are read from both records the `StateReceiver` keeps: `record` is `'payload'` for a delivery that failed before the Uburu fork (the receiver stores the full receiver and data, in its published `failedStateSyncs` mapping) and `'hash'` for one that failed since (it stores only a hash). `replayable` is `true`
when the failed record the `StateReceiver` holds is this deposit's own
`(receiver, data)`, so a replay can be attempted with this deposit's data. It
does not mean the replay will succeed: the receiving contract may still revert.
To recover, call `pos.replayDeposit(depositTx)` from the child-chain signer, or
`pos.prepareReplayDeposit(depositTx)` to get the unsigned `{ to, data }` for another signer.
The SDK re-reads the deposit, refuses with `DepositNotReplayableError` (under `DepositError`)
unless the status is `delivery-failed` with `replayable: true`, and picks the call from
`record`: `replayFailedStateSync(stateId)` for `'payload'`, `replayFailedStateSyncWithData(stateId, receiver, data)`
for `'hash'`, both on the child chain's `StateReceiver` (`0x0000000000000000000000000000000000001001`).
Anyone may replay; the replay runs with your transaction's gas, not the per-record limit that
failed the delivery. A replay the receiving contract rejects reverts as a whole and leaves the
record in place: without `gasLimit` that surfaces as your client library's `eth_estimateGas`
error before anything is sent. Once a replay succeeds, the deposit reads `{ deposited: true }`.
If someone else's replay clears the record between the SDK's read and your send, the
`StateReceiver` itself reverts `!found`; that is your client library's error too, and
`getDepositStatus` then reads `{ deposited: true }`.
The same calls can be made by hand with any client, using the `receiver` and `data` of the
deposit's `StateSynced` event for `'hash'`. `replayFailedStateSync` is published source
(PIP-36); `replayFailedStateSyncWithData` and its calling convention
were confirmed by the protocol team, while the post-Uburu contract source itself
remains unpublished.
If one deposit transaction emitted several `StateSynced` logs, the status
reports the first. Deliveries that failed before PIP-36 (the Ahmedabad upgrade
of the child chain's node software) are kept in no mapping, so the SDK cannot
detect them and such a deposit reads as delivered.

**Renamed after 4.0.0-pre.2:** `DepositNotSyncedReason` (exported by
4.0.0-pre.2) is now `DepositNotDeliveredReason`. Replace the import; the union now has a third
member, `'delivery-failed'`, so an exhaustive `switch` needs a new case.
`DepositStatus` is unchanged in name.

## Calling unwrapped contract methods (replaces `.method(...)`)

The 3.x SDK let you reach arbitrary contract methods via
`rootChain.method(name, ...args)` / `rootChainManager.method(...)`. 4.0
drops that string-dispatch accessor. Since you already bring your own
viem / ethers client, the idiomatic replacement is to call the contract
with that client directly — the SDK just hands you the two things it
owns that you'd otherwise have to reproduce: the **resolved address**
(`pos.getAddresses()`, served from the same stale-while-revalidate cache
the bridge flows use) and the **vendored ABI** (exported from the
`@polygonlabs/maticjs/abi` subpath).

```ts
import { RootChainManagerABI } from '@polygonlabs/maticjs/abi';

const { RootChainManager } = await pos.getAddresses();
const value = await parentPublicClient.readContract({
  address: RootChainManager,
  abi: RootChainManagerABI,
  functionName: 'someMethodTheSdkDoesNotWrap',
  args: [
    /* ... */
  ]
});
```

The same recipe with ethers — the `as const` ABI modules are accepted
by `new Contract(...)` directly (v5 and v6):

```ts
import { Contract } from 'ethers';

import { RootChainABI } from '@polygonlabs/maticjs/abi';

const { RootChain } = await pos.getAddresses();
const rootChain = new Contract(RootChain, RootChainABI, provider);
const headerBlock = await rootChain['headerBlocks'](headerSlot);
```

This is fully typed by your own client (viem infers argument and return
types straight from the `as const` ABI), needs no SDK-specific call
surface, and the addresses still track index redeployments within the
TTL window. Reuse a provider/client you already hold for these reads —
don't construct one per call. `getAddresses()` returns your `config.addresses` override
verbatim when one was supplied.

## TxResult: `result.confirmed()` not `result.getReceipt()`

```diff
-const tx = await erc20.approve(amount);
-const hash    = await tx.getTransactionHash();   // sometimes lazy, sometimes not
-const receipt = await tx.getReceipt();           // separately memoised

+const result = await pos.parent.erc20(token).approve(amount);
+const hash    = result.hash;                      // always available immediately
+const receipt = await result.confirmed();         // memoised; safe to call repeatedly
```

The legacy `ITransactionWriteResult` exposed `getTransactionHash()` /
`getReceipt()` lazily and the same call sometimes returned a hash and
sometimes a receipt depending on a `returnTransaction` option. 4.0
makes the shape unconditional: `hash` is a property (synchronously
available the moment the RPC accepts the broadcast), `confirmed()`
is the only way to wait for the receipt, and it is idempotent — call
it twice and the underlying `wait` is reused.

> **A reverted transaction rejects.** If the transaction is mined but
> reverts, `confirmed()` rejects, with any adapter. It does not resolve
> with a `status: 'reverted'` receipt. 3.x `getReceipt()` also rejected on
> revert, so code that treats "`confirmed()` resolved" as success stays
> correct. What the rejection is depends on who reported the revert:
>
> - **ethers v5 / v6** reject their own `wait()` with `CALL_EXCEPTION`,
>   and `confirmed()` rethrows that ethers error unchanged, as 3.x did. The
>   receipt is on its `receipt` property.
> - **viem** resolves the receipt and raises nothing, so the SDK detects
>   the revert and rejects with a `ConfirmationError` whose cause is a
>   `TransactionRevertedError`. The receipt is on that condition's
>   `info.receipt`, and its `info.transactionHash` holds the hash of the
>   transaction that mined (for a fee-bumped re-send that reverted, the
>   re-send's hash, not `result.hash`).
>
> Calling `confirmed()` again rejects with the same error, without
> polling the chain a second time.
>
> A transaction that never mines because another one took its nonce
> rejects too. If the wallet cancelled it, or sent a different
> transaction at the same nonce, ethers rejects with its own
> `TRANSACTION_REPLACED` (rethrown unchanged; `reason`, `replacement` and
> `receipt` are on it), and under viem the SDK raises a
> `TransactionReplacedError` instead, whose `info.reason` is
> `'cancelled'` or `'replaced'`, `info.replacementHash` names the other
> transaction, and `info.receipt` holds its receipt. A fee-bumped re-send
> of the same call (a wallet's speed-up) counts as the original:
> `confirmed()` resolves with the re-send's receipt, and rejects if the
> re-send reverted. So a resolved `confirmed()` means the transaction, or
> a fee-bumped re-send of it, succeeded.
>
> ```ts
> try {
>   await result.confirmed();
> } catch (err) {
>   const reverted = TransactionRevertedError.find(err);
>   if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'CALL_EXCEPTION') {
>     // ethers reported the revert; its receipt is on `err.receipt`
>   } else if (reverted !== null) {
>     const receipt = reverted.info.receipt; // the full receipt, status 'reverted'
>   }
>   throw err;
> }
> ```
>
> To read a receipt without any throw, call the adapter you passed to
> `POSClient.init`: `await adapter.getTransactionReceipt(result.hash)`.
> It resolves with the receipt whatever its `status`, or `null` if the
> transaction is not mined yet. It does not wait, so call it after the
> transaction has landed.

## Address resolution

4.0 resolves bridge contract addresses from the **same CDN index files
the 3.x SDK reads** (`static.polygon.technology/network/mainnet/v1/…`
and `network/testnet/amoy/…`, in their existing nested layout, taking
the live `*Proxy` entries) — so there is no new infrastructure and no
divergence from what 3.9.x consumers resolve. What changes is the
lifecycle: 3.x fetched once at `init`; 4.0 caches for 1 hour and serves
stale-while-revalidate, so a long-running service picks up contract
redeployments without a restart. The 3.x `network`/`version` config
pair (`'testnet'`+`'amoy'`) collapses into the single `network` value
(`'amoy'`) — the SDK owns the path mapping.

```ts
const pos = await POSClient.init({
  network: 'amoy',
  parent: /* ... */,
  child:  /* ... */,
  // Optional overrides:
  addressIndexUrl: 'https://my-mirror.example/network',
  addressTTLMs: 30 * 60_000,
  onAddressRefreshError: (err) => myLogger.warn({ err }, 'address refresh failed')
});
```

An `addressIndexUrl` mirror must either replicate the CDN's layout and
nested JSON shape, or serve a pre-flattened `NetworkAddresses` object —
the SDK's parser accepts both.

One scoping note on the refresh: contract **addresses** track the index
live, but contract **availability** is fixed at `init` — whether the
network has a `GasSwapper` or a mintable-ERC-1155 predicate is decided
from the index fetched during `init`, so a network _gaining_ one of
those optional contracts later requires a re-`init` to pick up. (Their
addresses, once present at init, do refresh live.)

For air-gapped deployments, supply addresses directly:

```ts
const pos = await POSClient.init({
  network: 'amoy',
  parent: /* ... */,
  child:  /* ... */,
  addresses: {
    RootChainManager: '0x...',
    ERC20Predicate:   '0x...',
    // ...
  }
});
```

When `addresses` is provided the SDK never reaches the CDN; you are
responsible for keeping these addresses current across protocol
redeployments.

Forks and devnets whose chain ids differ from the `network` preset declare
them the same way, with `chainIds: { parent, child }` (positive integers).
They come from your code, never from the RPC, so an RPC that reports any
other chain is still refused with `UnsupportedNetworkError` before anything
is signed.

Two checks keep a hostile RPC from steering a write. Every bridge write is
checked against the chain ids pinned for `network` (`1` / `137` on mainnet,
`11155111` / `80002` on `amoy`) rather than the id your RPC reports, and
rejects with an `UnsupportedNetworkError` cause on a mismatch; pass `chainId`
in the write options to override it for a fork. Default-spender approvals
(`approve`, `approveMax` and the ERC-721 and ERC-1155 `approveAll`) are sent
only to a predicate the address index publishes (including the mintable
ones), and reject with an `UntrustedPredicateError` cause otherwise.

## Fast exits: `proofGenerationApiUrl` replaces `setProofApi()`

The 3.x SDK enabled the fast-exit path through a global
`setProofApi(url)` mutation; fast exits were opt-in and threw if you
never called it. 4.0 keeps fast exits opt-in but moves the URL into
the constructor config — no global state:

```diff
-import { setProofApi } from '@maticnetwork/maticjs';
-setProofApi('https://proof-generator.polygon.technology');

+const pos = await POSClient.init({
+  network: 'mainnet',
+  parent: /* ... */,
+  child:  /* ... */,
+  proofGenerationApiUrl: 'https://proof-generator.polygon.technology'
+});
```

`proofGenerationApiUrl` is optional and has **no default** — set it to
opt into fast exits (`completeWithdrawFast`, `buildExitPayload(..., true)`,
`buildExitPayloads(..., true)`). When it is unset, those methods reject
with an error caused by `ProofApiNotSetError`, and every payload is built locally
from RPC, exactly as in 3.x. (4.0 also fixes a latent 3.x bug where the
proof-API network segment was hardcoded to `matic`, so fast exits only
worked on mainnet; the segment is now derived from `network`.)

There is no injectable proof-API client object — the old SDK never
exposed one either. The SDK builds its own client from the URL, and
`pos.getProofApi()` returns the configured URL (or `undefined`),
mirroring the 3.x accessor of the same name.

Behavioural notes, both fail-safe:

- **Fast exits degrade, never dead-end**: if the proof API is
  configured but errors, the SDK logs a warning and falls back to
  local payload construction — a proof-API outage turns fast exits
  into slow ones, matching 3.x's fallback.
- **The slow path gets faster when the URL is set**: local
  construction consults the API for two sub-steps (checkpoint lookup
  and block proof) with the same fall-back-to-local behaviour. In 3.x
  the `isFast=false` path never touched the API; if you need strictly
  RPC-only construction (e.g. an air-gapped verifier), simply don't
  configure `proofGenerationApiUrl`.

## Reorg safety: `rootChainDefaultBlock`

Checkpoint and root-block reads default to the `'safe'` block tag to
avoid a reorg race (reading an un-finalised header that is reorged out
before the exit payload reaches L1). This restores the 3.x
`rootChainDefaultBlock` behaviour. Override it per client:

```ts
const pos = await POSClient.init({
  network: 'amoy',
  parent: /* ... */,
  child:  /* ... */,
  rootChainDefaultBlock: 'finalized' // 'safe' (default) | 'finalized' | 'latest'
});
```

## Dropped configuration fields

These all silently no-op'd or made things worse and are not accepted
by `POSClient.init`:

- **`version`** — the `'pos' | 'mintable' | 'amoy'` selector is gone.
  Mintable variants are addressed via dedicated helpers (e.g.
  `ERC1155.approveAllForMintable`); the network selector is now just
  `network: 'mainnet' | 'amoy'`.
- **`log: true`** — pass a real `Logger` instance via the optional
  `logger` field. The structural `Logger` interface accepts any
  pino-shaped logger (`(obj, msg)` call convention) including raw
  `pino`, `bunyan`, [`@polygonlabs/logger`][polylogger], custom
  wrappers, and test stubs. Omit the field entirely for the no-op
  default.

[polylogger]: https://www.npmjs.com/package/@polygonlabs/logger

- **`option.returnTransaction`** — every write returns a `TxResult`.
  For unsigned transaction data, call the `prepareXxx()` sibling of the
  write (`prepareApprove`, `prepareDeposit`, …) — it returns the
  encoded `{ to, data, value? }` without broadcasting. See "Unsigned
  transactions" above.
- **`resolution`** — the legacy SDK accepted an UnstoppableDomains
  resolver here. Address resolution (ENS, UD, anything human-readable)
  is a consumer concern; the SDK takes raw `0x`-addresses.
- **`parent.defaultConfig.from` / `child.defaultConfig.from`** — gone,
  and nothing replaces it because nothing needs it: reads carry no
  sender, and a write's `from` is the signer/account inside the adapter
  you constructed. Read-only consumers (proof services, indexers) simply
  drop the field and pass an adapter with no signer.
- **Per-contract address overrides** (`rootChainManager`, `rootChain`,
  `gasSwapper`, `erc1155.mintablePredicate` under the old client
  config) — replaced by the single `addresses: NetworkAddresses`
  override, which supplies the full set at once and disables the CDN
  fetch entirely. There is no per-contract override: mixing one pinned
  address with live resolution for the rest silently breaks whenever a
  redeployment moves the pinned contract's counterparties.
- **`requestConcurrency`** — renamed `proofConcurrency`, and it now
  bounds only the receipt fetches of local proof construction. The
  default changed from unlimited to `4`: Polygon blocks can carry 280+
  transactions and firing every receipt fetch at once trips public-RPC
  rate limits, which surfaced as flaky exit builds.

### Per-transaction options: `ITransactionOption` → `TxOptions`

Every write still takes a trailing options object, now typed `TxOptions`
with `bigint` numeric fields: `from`, `value`, `gasLimit`,
`maxFeePerGas`, `maxPriorityFeePerGas`, `nonce`, `chainId` (a new
cross-chain mis-send guard), and `blockTag` (reads only). When you
pass no fee options, the SDK uses the node's suggested tip
(`eth_maxPriorityFeePerGas`) with no upper bound; pass `maxFeePerGas`
and `maxPriorityFeePerGas` if you need a ceiling.

With ethers v6, the SDK reads a local signer's pending nonce straight from
the node, so back-to-back SDK writes get consecutive nonces. If you also
send transactions from the same ethers v6 `Wallet` outside the SDK, the
provider's 250 ms `cacheTimeout` can hand those sends a stale pending
nonce: wrap the wallet in ethers' `NonceManager` and pass that same
`NonceManager` to the SDK as the signer, or create the provider with a
lower `cacheTimeout` (`-1` disables the cache).

Frontend note: before every write, the adapter asks the **signing
wallet** which chain it is on and compares it with `chainId` (or, when
you omit it, the chain your read client is connected to). If the user
has switched their browser wallet to another network, the write rejects
with an operation error caused by `UnsupportedNetworkError`, whose `info`
is `{ expected, actual }`, instead of broadcasting. Nothing is sent, so
check `UnsupportedNetworkError.has(err)` and prompt the user to switch back, e.g. with viem's
`walletClient.switchChain`, then retry. The wallet's chain is re-read on
every write, so a retry after switching succeeds without rebuilding the
`POSClient`. With ethers, a browser provider created without the
`'any'` network rejects the switch itself with an ethers
`NETWORK_ERROR` before this check runs; nothing is broadcast in that
case either.

Two legacy fields are gone:

- **`gasPrice`** — the SDK models EIP-1559 fees only (both supported
  chains are EIP-1559). To pin an exact price the way `gasPrice` did,
  set `maxFeePerGas` and `maxPriorityFeePerGas` to the same value — an
  included transaction then pays exactly that. Note for JavaScript
  consumers: an object with a stray `gasPrice` key is **silently
  ignored** (TypeScript consumers get a compile error), so migrate the
  field, don't carry it.
- **`type`** (explicit type-0/type-2 selection) — writes are always
  EIP-1559. A consumer that genuinely must send a legacy type-0
  transaction can use the `prepareXxx()` escape hatch and submit the
  `{ to, data, value? }` with their own client and fee fields.

## Dropped methods — and what to call instead

The 3.x SDK exposed a generic `Web3SideChainClient` via `pos.client.parent` /
`pos.client.child` that surfaced library-agnostic wrappers around RPC
primitives. The 4.0 SDK is intentionally narrower: consumers bring their
own client, so generic RPC and crypto helpers stay on the consumer's
client. Each removed method has a direct replacement:

### `pos.client.parent.signTypedData(signer, typedData)`

Call your own wallet client. The signature differs slightly per library
but the shape (signer + typed data → 0x signature) is identical:

```ts
// viem
const sig = await parentWallet.signTypedData({
  account,
  domain,
  types,
  primaryType: 'Bridge',
  message
});

// ethers v5
const sig = await signer._signTypedData(domain, types, message);

// ethers v6
const sig = await signer.signTypedData(domain, types, message);
```

Staking permit users: the same applies to the POL permit, with a helper for building the payload — see [Staking: migrating from `@maticnetwork/maticjs-staking`](#staking-migrating-from-maticnetworkmaticjs-staking).

### `pos.client.parent.etheriumSha3(...args)` / Solidity-packed keccak

The 3.x method was a variadic packed-keccak that inferred Solidity types
from the values. The 4.0 SDK doesn't expose it — call your client's
explicit-typed equivalent:

```ts
// viem (encode + keccak in two steps; explicit types)
import { encodePacked, keccak256 } from 'viem';
const h = keccak256(encodePacked(['address', 'uint256'], [addr, amount]));

// ethers v5
const h = ethers.utils.solidityKeccak256(['address', 'uint256'], [addr, amount]);

// ethers v6
const h = ethers.solidityPackedKeccak256(['address', 'uint256'], [addr, amount]);
```

### `Converter.toHex(value)` / the `Converter` util

The runtime `Converter` existed to bridge the legacy big-number
wrappers. With native `bigint` everywhere the conversions are
one-liners, so 4.0 doesn't ship it:

```ts
const hex = `0x${value.toString(16)}`; // Converter.toHex
const wei = amount * 10n ** 18n; // Converter.toWei (18 decimals)
```

For a plain (non-packed) keccak256 over a `Uint8Array` or hex string, every
adapter's underlying client has `keccak256` directly. Or add
`ethereum-cryptography` (or `@noble/hashes`) as your own dependency —
the SDK does not ship it, so don't rely on it being installed:

```ts
import { keccak256 } from 'ethereum-cryptography/keccak';
import { hexToBytes, bytesToHex } from 'ethereum-cryptography/utils';
const out = '0x' + bytesToHex(keccak256(hexToBytes(input.replace(/^0x/, ''))));
```

### `pos.client.parent.encode(value, type)` / `encodeParameters` / `decodeParameters`

Every modern EVM client has first-class ABI encoding; the SDK no longer
re-exposes a uniform interface:

```ts
// viem
import { encodeAbiParameters, decodeAbiParameters } from 'viem';
const encoded = encodeAbiParameters([{ type: 'uint256' }], [amount]);
const [decoded] = decodeAbiParameters([{ type: 'uint256' }], encoded);

// ethers v5
const encoded = ethers.utils.defaultAbiCoder.encode(['uint256'], [amount]);
const [decoded] = ethers.utils.defaultAbiCoder.decode(['uint256'], encoded);

// ethers v6
const coder = ethers.AbiCoder.defaultAbiCoder();
const encoded = coder.encode(['uint256'], [amount]);
const [decoded] = coder.decode(['uint256'], encoded);
```

### `pos.client.parent.sendRPCRequest({method, params})`

Call your client's request method directly:

```ts
// viem
const result = await parentPublic.request({ method: 'bor_getRootHash', params });

// ethers v5
const result = await provider.send('bor_getRootHash', params);

// ethers v6 (JsonRpcProvider has the same signature)
const result = await provider.send('bor_getRootHash', params);
```

### `pos.client.parent.getBlock` / `getTransaction` / `getBalance` / `getAccounts` / `hexToNumber` / `hexToNumberString`

All available natively on every client library. Migrate to direct calls:
`parentPublic.getBlock(...)` (viem), `provider.getBlock(...)` (ethers).
The SDK never re-exposed these for any reason other than uniform-interface
ergonomics — that ergonomics belongs on the consumer's client now.

### `erc721.isWithdrawExitedMany(burnTxHash)`

Removed. It only ever checked the burn's batch-withdraw (`WithdrawnBatch`)
log, which the standard `ERC721Predicate` never exits, so it could not
report whether the tokens of a batch burn had exited — after they did, it
kept returning `false`. Each token of a `startWithdrawMany` burn is exited
on its own `Transfer` log, so ask about the tokens instead:

```ts
// One status per requested token, in order; reads the burn receipt once.
const statuses = await erc721.getWithdrawExitStatusOnIndices(burnTxHash, [0, 1, 2]);

// Or one token at a time.
const first = await erc721.getWithdrawExitStatusOnIndex(burnTxHash, 0);
```

`getWithdrawExitStatusOnIndices` takes 1 to 20 distinct, non-negative indices
and rejects with `BATCH_SIZE_LIMIT_EXCEEDED`, `INVALID_NUMERIC_VALUE`,
`NEGATIVE_INDEX` or `INDEX_OUT_OF_BOUNDS` otherwise. ERC-1155's
`isWithdrawExitedMany` became `erc1155.getWithdrawExitStatusMany`: an ERC-1155
batch burn is exited as a single `TransferBatch` log, which is the log it
checks.

### `client.exitUtil` direct access

The legacy SDK exposed `pos.client.exitUtil` as a public surface; several
services depended on it for non-token use cases. The full migration table
is in the "Direct access to bridge helpers" section above.

## Errors extend `VError`

Every SDK error class extends [`VError`][verror], a TypeScript-first,
browser-friendly port of Joyent's canonical Node `verror` library.
Consumers get the standard cause-chain helpers (`findCauseByName`,
`findCauseByType`, `info(err)`, `fullStack(err)`) out of the box,
matching the same API documented in Joyent's original library. The SDK's
own `find` / `has` finders, `isMaticjsError` and `rootCause` (see
[Error handling](#error-handling)) build on the same cause chain.

Structured context lives on `err.info` (VError's conventional name,
following Joyent's). The 3.x SDK had no equivalent — it threw plain
`{ message, type }` objects with any detail baked into the message
string — so there is nothing to rename at call sites; `info` is simply
where 4.0 puts the values you previously had to parse out of messages:

```ts
import { isMaticjsError } from '@polygonlabs/maticjs';

try {
  await pos.parent.erc20(token).completeWithdraw(burnTxHash);
} catch (err) {
  if (isMaticjsError(err)) {
    // `info` and `cause` are own enumerable properties; any logger that
    // walks those (pino, winston, Sentry, custom) picks them up directly.
    logger.error({ err }, 'withdraw failed');
  }
}
```

`JSON.stringify(err)` works on every SDK error: bigints in `info` (a
receipt's block number, for example) are written as decimal strings, and
`?token=` values in nested messages are redacted.

VError has zero runtime dependencies and ships ESM, so the SDK works in
browser bundles without Node polyfills.

[verror]: https://www.npmjs.com/package/@polygonlabs/verror

## Verifying the migration

After updating the imports, lean on the type checker:

```bash
pnpm exec tsc --noEmit
```

Most of the breaking changes surface as type errors at the call site
(missing `kind` discriminator, `BigNumber` where `bigint` is expected,
`getTransactionHash()` on `TxResult` that no longer has it). Once the
type errors are gone, run your existing integration tests against
Amoy — the bridge protocol hasn't changed, so the on-chain behaviour
matches.

## Staking: migrating from `@maticnetwork/maticjs-staking`

The 3.x staking plugin, `@maticnetwork/maticjs-staking`, extended the 3.x
core through `use(Web3ClientPlugin)` and has no 4.0 peer — it is frozen
alongside `@maticnetwork/maticjs`. Staking now ships inside this package
behind its own subpath, `@polygonlabs/maticjs/staking`, so bridge consumers
carry no staking ABIs and staking consumers carry no bridge proof code.

### Client setup

Staking lives on the parent chain only (StakeManager, the per-validator
ValidatorShare proxies and both staking tokens are Ethereum / Sepolia
contracts), so `StakingClient.init` takes one `parent` adapter. There is no
`child`, no `version`, and no `Web3ClientPlugin`.

```ts
// 3.x
import { use } from '@maticnetwork/maticjs';
import { Web3ClientPlugin } from '@maticnetwork/maticjs-web3';
import { StakingClient } from '@maticnetwork/maticjs-staking';

use(Web3ClientPlugin);
const staking = new StakingClient();
await staking.init({
  network: 'mainnet',
  version: 'v1',
  parent: { provider, defaultConfig: { from } },
  child: { provider: childProvider, defaultConfig: { from } }
});

// 4.0
import { viemAdapter } from '@polygonlabs/maticjs/viem';
import { StakingClient } from '@polygonlabs/maticjs/staking';

const staking = await StakingClient.init({
  network: 'mainnet',
  parent: viemAdapter({ public: publicClient, wallet: walletClient })
});
```

`init` fetches the same published address index the bridge client uses and
rejects with an `InitError` caused by `ContractNotAvailableOnNetworkError`
when the index lacks `StakeManager`, `MaticToken` or `PolToken`, so a bad network
or override fails at startup instead of on the first transaction. Every
staking write is pinned to the parent chain id (`1` on mainnet, `11155111`
on Sepolia), so a wallet still connected to Polygon is refused before
broadcast; pass `chainId` in `TxOptions` to override it for a fork.

To skip the address-index fetch (air-gapped deployments, pinned addresses,
tests), pass `addresses`. Staking reads only three contracts, so a
staking-only app passes just those three. It does not need to invent
placeholder bridge addresses:

```ts
const staking = await StakingClient.init({
  network: 'mainnet',
  parent,
  addresses: { StakeManager: '0x…', MaticToken: '0x…', PolToken: '0x…' }
});
```

A full `NetworkAddresses` index that also carries the three staking keys
is still accepted, but passing one is deprecated and will be removed in the next
major version: the client only reads the three staking addresses, so pass those
three instead. An override that contains any bridge key is validated as a
full index, bridge keys included, so a typo in a bridge key still fails
loudly. `POSClient` still requires every bridge key.

The 3.x plugin exposed `stakeManager`, `maticToken` and `polToken`
properties and a `validatorShare(address)` factory. 4.0 keeps the shape:
`staking.stakeManager`, `staking.matic`, `staking.pol` and
`staking.validatorShare(address)`.

### Params objects, `bigint`, and `TxResult`

Every staking method with arguments takes a params object, amounts are
`bigint`, and every write returns a `TxResult` with an unsigned
`prepareXxx` sibling:

```ts
// 3.x
const result = await share.delegateAmountPOL(amount, minShares);
const hash = await result.getTransactionHash();
const receipt = await result.getReceipt();

// 4.0
const result = await share.delegate({ amount, minSharesToMint: minShares });
const hash = result.hash; // available on broadcast
const receipt = await result.confirmed(); // waits for the receipt
```

`getTransactionHash()` and `getReceipt()` are gone, as they are for the
bridge; see [TxResult: `result.confirmed()` not
`result.getReceipt()`](#txresult-resultconfirmed-not-resultgetreceipt).

A reverted staking transaction still fails loudly. In 3.x, `getReceipt()`
rejected when the transaction reverted; in 4.0, `confirmed()` rejects too:
with ethers' own `CALL_EXCEPTION` under ethers, or with a
`ConfirmationError` caused by `TransactionRevertedError`, whose
`info.receipt` is the receipt, under viem. Error handling that wraps the receipt wait in
`try`/`catch` therefore keeps treating a revert as a failure. `result.hash`
is available as soon as the transaction is broadcast, so a UI can show it
before awaiting `confirmed()`.

Params objects exist for a concrete reason. The 3.x `stakeFor` and
`stakeForPOL` take **five** arguments (`user`, `amount`, `heimdallFee`,
`acceptDelegation`, `signerPubkey`). The plugin ships no type
declarations, so applications wrote their own; a declaration with four
parameters let a call that omitted one compile — and encode a different
call than the one intended. In 4.0 `StakeForParams` has all five
fields required, so omitting one is a compile error.

### Method mapping

Writes (each also has a `prepareXxx` sibling returning `{ to, data, value? }`):

| 3.x                                                             | 4.0                                                                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `validatorShare(a).delegateAmountPOL(amount, minShares)`        | `validatorShare(a).delegate({ amount, minSharesToMint })`                                                                                                    |
| `validatorShare(a).delegateAmountPOLwithPermit(...)`            | `validatorShare(a).delegateWithPermit({ amount, minSharesToMint, deadline, v, r, s })` — see [the permit flow](#permit-delegation-without-a-signing-adapter) |
| `validatorShare(a).removeDelegatedAmountPOL(amount, maxShares)` | `validatorShare(a).undelegate({ amount, maxSharesToBurn })`                                                                                                  |
| `validatorShare(a).claimDelegatedAmountPOL(nonce)`              | `validatorShare(a).claimUndelegated({ nonce })`                                                                                                              |
| `validatorShare(a).restakeRewardPOL()`                          | `validatorShare(a).restakeRewards()`                                                                                                                         |
| `validatorShare(a).withdrawRewardsPOL()`                        | `validatorShare(a).withdrawRewards()`                                                                                                                        |
| `stakeManager.stakeForPOL(user, amount, fee, accept, pubkey)`   | `stakeManager.stakeFor({ user, amount, heimdallFee, acceptDelegation, signerPubkey })`                                                                       |
| `stakeManager.reStakePOL(validatorId, amount, stakeRewards)`    | `stakeManager.restake({ validatorId, amount, stakeRewards })`                                                                                                |
| `stakeManager.withdrawRewardForValidatorPOL(validatorId)`       | `stakeManager.withdrawValidatorRewards({ validatorId })`                                                                                                     |
| `stakeManager.addTopUpForHeimdallFee(user, amount)`             | `stakeManager.topUpHeimdallFee({ user, heimdallFee })`                                                                                                       |
| `stakeManager.unstakePOL(validatorId)`                          | `stakeManager.unstake({ validatorId })`                                                                                                                      |
| `stakeManager.claimStakedAmountPOL(validatorId)`                | `stakeManager.claimUnstaked({ validatorId })`                                                                                                                |
| `stakeManager.migrateDelegation(from, to, amount)`              | `stakeManager.migrateDelegation({ fromValidatorId, toValidatorId, amount })`                                                                                 |
| `stakeManager.updateCommissionRate(validatorId, rate)`          | `stakeManager.updateCommissionRate({ validatorId, commissionRate })`                                                                                         |
| `stakeManager.updateSigner(validatorId, publicKey)`             | `stakeManager.updateSigner({ validatorId, signerPubkey })`                                                                                                   |
| `polToken.approveMaxForStakingManager()`                        | `staking.pol.approveMaxForStakeManager()`                                                                                                                    |
| _(new)_                                                         | `staking.pol.approveStakeManager({ amount })` — approve an exact amount instead of the maximum                                                               |

The gas limit of `stakeManager.unstake` carries extra headroom for the epoch race (a checkpoint landing between estimation and inclusion makes the call write storage the estimate did not see); unused gas is refunded, but the wallet must hold native balance for the full limit × fee when sending. Pass `gasLimit` to set it yourself; it is then used exactly as given.

Legacy MATIC variants that stay, with a `Matic` suffix so the POL name is
the unsuffixed default:

| 3.x                                        | 4.0                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `validatorShare(a).delegateAmount(...)`    | `validatorShare(a).delegateMatic({ amount, minSharesToMint })`                              |
| `stakeManager.stakeFor(...)` (MATIC)       | `stakeManager.stakeForMatic({ user, amount, heimdallFee, acceptDelegation, signerPubkey })` |
| `maticToken.approveMaxForStakingManager()` | `staking.matic.approveMaxForStakeManager()`                                                 |

Reads:

| 3.x                                                                             | 4.0                                                            |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `stakeManager.getValidatorDetails(id)`                                          | `stakeManager.getValidator({ validatorId })` → `ValidatorInfo` |
| `stakeManager.getCheckPointReward()`                                            | `stakeManager.getCheckpointReward()`                           |
| `stakeManager.getLockedStatus()`                                                | `stakeManager.isLocked()`                                      |
| `stakeManager.getTotalStake()`                                                  | `stakeManager.getTotalStaked()`                                |
| `stakeManager.getMinDeposit()` / `getMinHeimdallFee()` / `getWithdrawalDelay()` | same names, `bigint` results                                   |
| `validatorShare(a).getExchangeRate()`                                           | `validatorShare(a).getExchangeRate()`                          |
| `validatorShare(a).getLiquidRewards(user)`                                      | `validatorShare(a).getLiquidRewards({ user })`                 |
| `validatorShare(a).getMinAmountToStake()`                                       | `validatorShare(a).getMinAmount()`                             |
| `validatorShare(a).getBalance(user)`                                            | `validatorShare(a).getBalance({ user })` (shares, not tokens)  |
| `validatorShare(a).getOldUnbonds(user)`                                         | `validatorShare(a).getUnbond({ user })`                        |
| `validatorShare(a).getNewUnbonds(user, nonce)`                                  | `validatorShare(a).getUnbondNew({ user, nonce })`              |
| `polToken.getBalance(user)`                                                     | `staking.pol.getBalance({ user })`                             |
| `polToken.getAllowanceForStakingManager(owner)`                                 | `staking.pol.getAllowanceForStakeManager({ owner })`           |

4.0 also adds reads the plugin did not wrap: `stakeManager.getValidatorContract`,
`getValidatorId({ user })` (resolves the owner of the validator NFT, not the
signer key), `getDelegatedAmount`, `getValidatorStake`;
`validatorShare(a).getTotalStake({ user })`, `getUnbondNonce({ user })`,
`getValidatorId()`; and `pol.getNonce({ owner })`. Reads accept the same
`TxOptions` as the bridge (for example `blockTag`).

### Dropped legacy MATIC variants

POL is the staking token, so the 4.0 surface ports a legacy MATIC path only
where a known consumer still calls it (`delegateMatic`, `stakeForMatic`, and
the MATIC token's approvals). These other 3.x MATIC-era methods are **not
ported**; call the POL equivalent from the table above, or use the contract
ABI from `@polygonlabs/maticjs/abi` if you must reach the legacy function:

| Dropped 3.x method                             | Use instead                               |
| ---------------------------------------------- | ----------------------------------------- |
| `stakeManager.unStake(validatorId)`            | `stakeManager.unstake`                    |
| `stakeManager.claimStakedAmount(validatorId)`  | `stakeManager.claimUnstaked`              |
| `stakeManager.reStake(...)`                    | `stakeManager.restake`                    |
| `stakeManager.withdrawRewardForValidator(...)` | `stakeManager.withdrawValidatorRewards`   |
| `validatorShare(a).removeDelegatedAmount(...)` | `validatorShare(a).undelegate`            |
| `validatorShare(a).claimDelegatedAmount(...)`  | `validatorShare(a).claimUndelegated`      |
| `validatorShare(a).restakeReward()`            | `validatorShare(a).restakeRewards`        |
| `validatorShare(a).withdrawRewards()` (MATIC)  | `validatorShare(a).withdrawRewards` (POL) |

### Permit delegation without a signing adapter

`delegateAmountPOLwithPermit` asked the SDK to sign. 4.0 never signs typed
data (the adapters dropped `signTypedData`, see [the existing
example](#posclientparentsigntypeddatasigner-typeddata)); you already hold a
wallet client that can. `preparePermit` builds the EIP-712 payload, your
wallet signs it, and `splitSignature` turns the 65-byte signature into the
`v`, `r`, `s` the contract takes:

```ts
import { splitSignature } from '@polygonlabs/maticjs/staking';

const value = 1_000_000_000_000_000_000n;
const typed = await staking.pol.preparePermit({ owner: account, value });
// spender defaults to the StakeManager proxy; deadline to now + 30 minutes

// viem
const signature = await walletClient.signTypedData({ account, ...typed });
// ethers v5: await signer._signTypedData(typed.domain, typed.types, typed.message)
// ethers v6: await signer.signTypedData(typed.domain, typed.types, typed.message)

const { v, r, s } = splitSignature(signature);
const result = await staking.validatorShare(shareAddress).delegateWithPermit({
  amount: value,
  minSharesToMint: 0n,
  deadline: typed.message.deadline,
  v,
  r,
  s
});
```

`typed.domain.chainId` is a `number`, not a `bigint`: older viem 2.x
releases drop a `bigint` chainId when the types omit `EIP712Domain`,
signing a digest the token rejects. A `number` hashes identically in viem
and ethers v5/v6. `splitSignature` also lifts a raw recovery id (`0`/`1`)
to `27`/`28`, which the contract's `ecrecover` expects. Only POL implements
EIP-2612: `staking.matic.preparePermit` rejects with a `PermitError` caused by
`PermitNotSupportedError`.

Use permit only with an externally owned account (EOA). Smart-contract
wallets and ERC-1271 wallets, including Sequence v3 smart wallets, should
call `staking.pol.approveStakeManager` and then `validatorShare(a).delegate`
instead. These wallets return a contract signature, which the token checks
with `ecrecover`, and that check fails. If the wallet's signature happens to
be 65 bytes long, `splitSignature` accepts it and `delegateWithPermit`
reverts on-chain, so the failure costs gas.

### Looking up contract addresses

`client.getConfig('Main.Contracts.StakeManagerProxy')` and the other
config-path lookups are replaced by `await staking.getAddresses()`, which
returns the resolved address index (`StakeManager`, `MaticToken` and
`PolToken` included; only those three when the client was built from a
staking-only `addresses` override):

```ts
// 3.x
const stakeManager = await client.getConfig('Main.Contracts.StakeManagerProxy');

// 4.0
const { StakeManager: stakeManager } = await staking.getAddresses();
```

### Errors

Staking follows the bridge's error model: an error from the wallet, node
or library is rethrown unchanged, and a condition the SDK detects is
wrapped in one operation error naming the call, with the condition as its
`cause`. `StakingClient.init` rejects with `InitError`, `getAddresses` and
`getAddress` with `AddressLookupError`, reads on `StakeManager`,
`ValidatorShare` and `StakingToken` with `StakingReadError`, writes and their
`prepare*` siblings with `StakingWriteError`, `StakingToken.preparePermit`
with `PermitError`, and `confirmed()` with `ConfirmationError`. See [Error
handling](#error-handling) for the full list and the finders.

The two staking conditions to handle are
`ContractNotAvailableOnNetworkError` (at `init` when the address index lacks a
staking contract, and on a later call if a background address refresh drops
one) and `PermitNotSupportedError` (permit helpers on the MATIC token).
Recognise them by name:

```ts
import { ContractNotAvailableOnNetworkError, PermitNotSupportedError } from '@polygonlabs/maticjs';

try {
  await staking.matic.preparePermit(params);
} catch (err) {
  if (PermitNotSupportedError.has(err)) {
    // MATIC has no EIP-2612 permit: approve, then call
  } else if (ContractNotAvailableOnNetworkError.has(err)) {
    const missing = ContractNotAvailableOnNetworkError.find(err)?.info.missing;
    // the address index lacks a contract; `missing` names it
  } else {
    throw err;
  }
}
```

Revert and replacement handling come from `confirmed()`, exactly as for
bridge writes. A wallet's own error, such as a user rejection, is the
thrown error itself; see [Wallet and library errors](#wallet-and-library-errors).
`splitSignature` stays synchronous and throws `InvalidHexStringError`
directly, not wrapped in an operation error.

## Plasma (from `@maticnetwork/maticjs-plasma`)

The 3.x Plasma plugin, `@maticnetwork/maticjs-plasma`, extended the 3.x core
through `use(Web3ClientPlugin)` and has no 4.x peer. The Plasma bridge now ships
inside this package, from 4.1, behind its own subpath,
`@polygonlabs/maticjs/plasma`, so PoS consumers carry no Plasma ABIs, and Plasma
consumers carry none of the PoS bridge's ABIs except `RootChain`, which they load
for checkpoint reads. The Plasma contracts' ABIs are at
`@polygonlabs/maticjs/plasma/abi` (`PlasmaDepositManagerABI`,
`PlasmaWithdrawManagerABI`, `PlasmaExitNFTABI`, `PlasmaPriorityQueueABI`,
`PlasmaMRC20ABI`, `PlasmaChildERC20ABI`, `PlasmaERC20PredicateABI`), not in
`@polygonlabs/maticjs/abi`; `RootChainABI` stays in `./abi`. The errors only
Plasma raises (`ExitNotStartedError`, `ExitQueueEmptyError`,
`ExitGasLimitTooLowError`, `NativeBurnValueMismatchError`,
`ChildBurnValueNotAllowedError`) and the event topics `PlasmaEventSignature` are
exported from `@polygonlabs/maticjs/plasma`, not from the root entry. The client
setup follows the
[plugin removal](#plugin-removal-pass-clients-directly-to-posclientinit): you
pass your viem or ethers clients through an adapter, with no plugin.

```diff
-import { use } from '@maticnetwork/maticjs';
-import { Web3ClientPlugin } from '@maticnetwork/maticjs-web3';
-import { PlasmaClient } from '@maticnetwork/maticjs-plasma';
-use(Web3ClientPlugin);
-const plasma = new PlasmaClient();
-await plasma.init({
-  network: 'mainnet',
-  version: 'v1',
-  parent: { provider: parentWeb3Provider, defaultConfig: { from } },
-  child:  { provider: childWeb3Provider,  defaultConfig: { from } }
-});

+import { PlasmaClient } from '@polygonlabs/maticjs/plasma';
+import { viemAdapter } from '@polygonlabs/maticjs/viem';
+const plasma = await PlasmaClient.init({
+  network: 'mainnet',
+  parent: viemAdapter({ public: parentPublic, wallet: parentWallet }),
+  child: viemAdapter({ public: childPublic, wallet: childWallet })
+});
```

### Method mapping

Writes (each also has a `prepareXxx` sibling returning `{ to, data, value? }`,
which replaces `returnTransaction: true`):

| 3.x                                                    | 4.1                                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `new PlasmaClient().init(config)`                      | `PlasmaClient.init(config)`                                                                                              |
| `plasma.erc20(addr, true)`                             | `plasma.parent.erc20(addr)`                                                                                              |
| `plasma.erc20(addr, false)`                            | `plasma.child.erc20(addr)`                                                                                               |
| `token.withdrawStart(amount)`                          | `token.startWithdraw(amount)`                                                                                            |
| `token.withdrawConfirm(burnTx)`                        | `token.confirmWithdraw(burnTx)`                                                                                          |
| `token.withdrawConfirmFaster(burnTx)`                  | `token.confirmWithdrawFast(burnTx)`                                                                                      |
| `token.withdrawExit()`                                 | `token.completeWithdraw()`, or `plasma.processExits({ tokens })` for several tokens                                      |
| `token.approve(amount)` / `token.approveMax()`         | `token.approve(amount)` / `token.approveMax()` (the spender is always the `DepositManager`)                              |
| `token.deposit(amount, user)`                          | `token.deposit(amount, user)`                                                                                            |
| `token.getBalance(user)` / `token.getAllowance(user)`  | `token.getBalance(user)` / `token.getAllowance(user)`                                                                    |
| `{ returnTransaction: true }`                          | `prepareStartWithdraw`, `prepareConfirmWithdraw`, `prepareCompleteWithdraw`, and the other `prepareXxx` siblings         |
| `setProofApi(url)`                                     | `proofGenerationApiUrl` in `PlasmaClient.init`, as for [fast exits](#fast-exits-proofgenerationapiurl-replaces-setproofapi) |
| — (no 3.x equivalent)                                  | `plasma.getWithdrawStatus({ burnTxHash, confirmTxHash? })`: where a burn stands, with the reason it is not exited yet    |

Other changes:

- **Amounts are `bigint`**, as everywhere in 4.0 (see [bigint everywhere](#bigint-everywhere)):
  `startWithdraw(10n ** 18n)`, not `startWithdraw('1000000000000000000')`.
- **`completeWithdraw` takes no burn hash.** It processes the token's whole exit
  queue, paying every exit that is due, yours included. A successful receipt does
  not prove your exit was processed; check `getWithdrawStatus`. See the warning
  block in the [README](./README.md#before-you-rely-on-completewithdraw).
- **The gas limit of `processExits` is sized by the SDK** (from the contract's
  `PROCESS_EXIT_GAS_LIMIT` plus an allowance per queued exit where the contract
  declares one (and never below the node's estimate plus an allowance per queued
  exit), else the node's estimate plus an allowance per queued exit; capped
  under Ethereum's per-transaction gas cap),
  and a `gasLimit` below the floor, which may not get the contract's loop started,
  is refused with `ExitGasLimitTooLowError` before anything is sent.
- **`PlasmaClient.init` accepts `chainIds` and `rootChainDefaultBlock`**, as
  `POSClient.init` does (see [Reorg safety](#reorg-safety-rootchaindefaultblock)).

### Not ported

- **ERC-721 tokens** (`erc721`): the Plasma bridge here covers ERC-20 only.
- **`depositEther`**: in 3.x it could not run (the client called a method the token
  class does not define), so there is no behaviour to carry over.
- **`transfer`**: not ported; send tokens with your own client.
- **The `spenderAddress` option on `approve`**: the spender is always the
  `DepositManager`, because a Plasma deposit pulls through it.
- **The `registry`, `depositManager` and `withdrawManager` properties**: read the
  resolved addresses with `await plasma.getAddresses()` and call the contracts
  with your own client and the ABIs from `@polygonlabs/maticjs/plasma/abi`.

## zkEVM

The 3.x line shipped both the PoS bridge and the zkEVM bridge
surfaces. **`@polygonlabs/maticjs` covers only the PoS side** (the PoS
bridge, the Plasma bridge from 4.1, and PoS staking). The
Polygon zkEVM network has reached end of life, so the `ZkEvmClient`
surface is not ported — there is no longer a chain for it to talk to.
Remove `ZkEvmClient` usage along with the retired network.

`@maticnetwork/maticjs` (≤ 3.x) remains published on npm but is
frozen; new releases ship only as `@polygonlabs/maticjs`, from this
repository's `master` branch.
