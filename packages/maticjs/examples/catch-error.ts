// Catches a failed withdrawal with viem and branches on what went wrong.
// Sends a transaction: it needs a funded wallet, so it is compiled and not run.
// It shows the branches of one failed call, and it sends the exit each time it is run:
// examples/send-safely.ts is the program that keeps a record of what it sent.
import {
  BaseError,
  CallExecutionError,
  ContractFunctionRevertedError,
  EstimateGasExecutionError,
  createPublicClient,
  createWalletClient,
  http,
  HttpRequestError,
  InternalRpcError,
  TimeoutError,
  TransactionExecutionError,
  UserRejectedRequestError,
  WaitForTransactionReceiptTimeoutError
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import type { TxResult } from '@polygonlabs/maticjs';

import {
  BurnTxNotCheckpointedError,
  isMaticjsError,
  POSClient,
  TransactionReplacedError,
  TransactionRevertedError
} from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// The client, created as in examples/client-viem.ts.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: createPublicClient({ chain: mainnet, transport: ethereum }),
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  }),
  child: viemAdapter({
    public: createPublicClient({ chain: polygon, transport: polygonPos }),
    wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
  })
});

// The token on Ethereum, and the burn you are completing the withdrawal of.
const token = pos.parent.erc20('0x<address of the token on Ethereum>');
// The hash of the mined burn: transactionHash of the receipt that
// startWithdraw(...).confirmed() resolved with.
const burnTxHash = '0x<hash of the burn transaction on Polygon>';

// True when the node refused the call before anything was sent: in one of the SDK's
// reads or in the gas estimate. The proof is a CallExecutionError or an
// EstimateGasExecutionError in the chain. A ContractFunctionRevertedError alone is no
// proof: viem also builds one from an answer to the send itself. The refusal is a
// revert of the contract or an internal error of the node: viem reports both as
// ContractFunctionRevertedError.
const refusedBeforeSending = (err: unknown): boolean =>
  err instanceof BaseError &&
  err.walk((e) => e instanceof ContractFunctionRevertedError) !== null &&
  err.walk((e) => e instanceof CallExecutionError || e instanceof EstimateGasExecutionError) !==
    null;

// Kept outside the try block: when the wait fails, the transaction may still be on its way.
let exit: TxResult | undefined;
try {
  exit = await token.completeWithdraw(burnTxHash);
  console.log('exit sent:', exit.hash);
  await exit.confirmed();
} catch (err) {
  const reverted = TransactionRevertedError.find(err);
  // viem's own errors first. viem wraps one error in another, so walk() looks down the chain.
  if (err instanceof BaseError && err.walk((e) => e instanceof UserRejectedRequestError)) {
    // An answer that the library reads as a rejection. From a browser wallet, as its
    // answer to the only send request, it means the user cancelled and nothing was sent.
    // This example signs with a private key and asks no wallet, so here such an answer
    // came from the node or a proxy, and it is not known whether the exit was sent.
    console.error('rejected: with no wallet involved, check the account before retrying');
  } else if (refusedBeforeSending(err)) {
    // Nothing was sent. Either the contract refuses the exit, for example because it
    // was already completed, or the node answered the read or the estimate with an
    // internal error: the message says which.
    console.error('refused before sending:', err instanceof BaseError ? err.shortMessage : err);
  } else if (
    err instanceof BaseError &&
    err.walk(
      (e) =>
        e instanceof WaitForTransactionReceiptTimeoutError ||
        e instanceof HttpRequestError ||
        e instanceof TimeoutError ||
        e instanceof InternalRpcError ||
        e instanceof TransactionExecutionError ||
        e instanceof ContractFunctionRevertedError
    )
  ) {
    // viem stopped waiting for the receipt (it gives up after three minutes), the node
    // could not be reached or did not answer in time, it answered with an internal
    // error, or it answered the send itself with any error (a TransactionExecutionError,
    // or a revert error that refusedBeforeSending did not accept). None of these says
    // for certain what became of the transaction.
    if (exit !== undefined) {
      // It was sent and may still be mined. Do not send it again. Wait for it again
      // now, or keep its hash and check later.
      console.error('sent, outcome not known yet:', exit.hash);
      // If this wait fails as well, the program ends with that error: the hash is logged above.
      await exit.confirmed();
    } else {
      // The failure came before a hash was returned, so it is not known whether a
      // transaction went out. Do not send again yet. The status shows an exit only
      // once it is mined, so first make sure the account has no pending transaction
      // (in the wallet or a block explorer), then read the status.
      console.error('not known whether the exit was sent: check the account before retrying');
    }
  } else if (BurnTxNotCheckpointedError.has(err)) {
    // The SDK's errors next. The burn is not in a checkpoint yet: nothing was sent. Poll
    // getWithdrawExitStatus, then call completeWithdraw again.
    const status = await token.getWithdrawExitStatus(burnTxHash);
    console.log('not ready yet:', status.exited ? 'already exited' : status.reason);
  } else if (reverted !== null) {
    // The transaction was mined and reverted. Its receipt is on the error's info.
    console.error('reverted in block', reverted.info.receipt.blockNumber);
  } else if (TransactionReplacedError.has(err)) {
    // Another transaction from the same account took this one's place before it was
    // mined, so this exit did not happen. Read the status, then send it again if needed.
    const status = await token.getWithdrawExitStatus(burnTxHash);
    console.error(status.exited ? 'the withdrawal is complete' : 'replaced: send it again');
  } else if (isMaticjsError(err)) {
    // Any other failure the SDK detected.
    console.error('bridge call failed', err);
  } else {
    // Anything else from viem, the wallet or the node. If no hash came back, this can
    // be the node's answer to the send itself, and the
    // transaction may have gone out all the same.
    if (exit === undefined) {
      console.error('not known whether the exit was sent: check the account before retrying');
    }
    throw err;
  }
}
