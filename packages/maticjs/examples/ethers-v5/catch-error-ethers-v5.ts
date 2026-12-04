// Catches a failed withdrawal with ethers version 5 and branches on what went
// wrong. Sends a transaction: it needs a funded wallet, so it is compiled and not
// run.
// It shows the branches of one failed call, and it sends the exit each time it is run:
// examples/send-safely.ts is the program that keeps a record of what it sent.
import { errors, providers, Wallet } from 'ethers';

import type { TxResult } from '@polygonlabs/maticjs';

import { BurnTxNotCheckpointedError, isMaticjsError, POSClient } from '@polygonlabs/maticjs';
import { ethersV5Adapter } from '@polygonlabs/maticjs/ethers-v5';

// The client, created as in examples/ethers-v5/client-ethers-v5.ts.
const privateKey = process.env.PRIVATE_KEY;
if (privateKey === undefined) throw new Error('set PRIVATE_KEY');
const ethereum = new providers.JsonRpcProvider(process.env.ETHEREUM_RPC_URL);
const polygonPos = new providers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
const pos = await POSClient.init({
  network: 'mainnet',
  parent: ethersV5Adapter({ provider: ethereum, signer: new Wallet(privateKey, ethereum) }),
  child: ethersV5Adapter({ provider: polygonPos, signer: new Wallet(privateKey, polygonPos) })
});

// The token on Ethereum, and the burn you are completing the withdrawal of.
const token = pos.parent.erc20('0x<address of the token on Ethereum>');
// The hash of the mined burn: transactionHash of the receipt that
// startWithdraw(...).confirmed() resolved with.
const burnTxHash = '0x<hash of the burn transaction on Polygon>';

// ethers version 5 errors are plain Error objects with extra fields: a string
// `code`, and a `receipt` when a transaction was mined. A wallet's own rejection
// has the number 4001.
const field = (err: unknown, name: string): unknown =>
  typeof err === 'object' && err !== null ? Reflect.get(err, name) : undefined;

// Kept outside the try block: when the wait fails, the transaction may still be on its way.
let exit: TxResult | undefined;
try {
  exit = await token.completeWithdraw(burnTxHash);
  console.log('exit sent:', exit.hash);
  await exit.confirmed();
} catch (err) {
  const code = field(err, 'code');
  // ethers' and the wallet's own errors first.
  if (code === errors.ACTION_REJECTED || code === 4001) {
    // An answer that the library reads as a rejection. From a browser wallet, as its
    // answer to the only send request, it means the user cancelled and nothing was sent.
    // This example signs with a private key and asks no wallet, so here such an answer
    // came from the node or a proxy, and it is not known whether the exit was sent.
    console.error('rejected: with no wallet involved, check the account before retrying');
  } else if (code === errors.CALL_EXCEPTION && field(err, 'receipt') !== undefined) {
    // The transaction was mined and reverted: the error carries its receipt.
    console.error('reverted', field(err, 'transactionHash'));
  } else if (code === errors.UNPREDICTABLE_GAS_LIMIT || code === errors.CALL_EXCEPTION) {
    // A contract call reverted before anything was sent: ethers could not estimate
    // the transaction's gas (UNPREDICTABLE_GAS_LIMIT), or one of the SDK's reads
    // reverted (CALL_EXCEPTION without a receipt). The contract refuses the exit,
    // for example because it was already completed.
    console.error('the call would revert');
  } else if (code === errors.TRANSACTION_REPLACED) {
    // Another transaction from the same account took this one's place before it was
    // mined: the reason is 'cancelled' or 'replaced', or 'repriced' when the same call
    // was sent again with higher fees and reverted. This exit did not happen. Read the
    // status, then send it again if needed.
    const status = await token.getWithdrawExitStatus(burnTxHash);
    console.error(status.exited ? 'the withdrawal is complete' : 'replaced: send it again');
  } else if (
    code === errors.NETWORK_ERROR ||
    code === errors.SERVER_ERROR ||
    code === errors.TIMEOUT
  ) {
    // The node could not be reached or did not answer in time. That says nothing about
    // the transaction.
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
    // The SDK's errors next. The burn is not in a checkpoint yet: nothing was sent.
    // Poll getWithdrawExitStatus, then call completeWithdraw again.
    const status = await token.getWithdrawExitStatus(burnTxHash);
    console.log('not ready yet:', status.exited ? 'already exited' : status.reason);
  } else if (isMaticjsError(err)) {
    // Any other failure the SDK detected.
    console.error('bridge call failed', err);
  } else {
    // Anything else from ethers, the wallet or the node. If no hash came back, this can
    // be the node's answer to the send itself, and the
    // transaction may have gone out all the same.
    if (exit === undefined) {
      console.error('not known whether the exit was sent: check the account before retrying');
    }
    throw err;
  }
}
