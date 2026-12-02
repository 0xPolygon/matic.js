// Withdraws an ERC-20 token over the Plasma bridge, one step per run.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
// It sends each time it is run: examples/send-safely.ts is the version that keeps a record.
import { createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import { PlasmaClient } from '@polygonlabs/maticjs/plasma';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// One adapter per chain, as in examples/client-viem.ts.
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
const ethereum = http(process.env.ETHEREUM_RPC_URL);
const polygonPos = http(process.env.POLYGON_RPC_URL);
const ethereumClient = createPublicClient({ chain: mainnet, transport: ethereum });
const parent = viemAdapter({
  public: ethereumClient,
  wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
});
const child = viemAdapter({
  public: createPublicClient({ chain: polygon, transport: polygonPos }),
  wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
});
const plasma = await PlasmaClient.init({ network: 'mainnet', parent, child });

// A withdrawal is three transactions with a wait before the second and the third, so
// each run does one step. A run prints the hash of the transaction it sent: give it
// back to every later run in the environment.
// BURN_TX_HASH: transactionHash of the receipt of the burn (step 1).
const burnTxHash = process.env.BURN_TX_HASH;
// CONFIRM_TX_HASH: transactionHash of the receipt of the confirm (step 2).
const confirmTxHash = process.env.CONFIRM_TX_HASH;

if (burnTxHash === undefined) {
  // Step 1, on Polygon, once: burn the tokens.
  const burn = await plasma.child
    .erc20('0x<address of the token on Polygon>')
    .startWithdraw(1_000_000n);
  console.log('burn sent:', burn.hash);
  console.log('BURN_TX_HASH=' + (await burn.confirmed()).transactionHash);
} else {
  // Every later run: read the status and do the step it asks for. Without
  // confirmTxHash the status cannot see your confirm and answers 'not-confirmed'.
  const token = plasma.parent.erc20('0x<address of the token on Ethereum>');
  const status = await token.getWithdrawStatus({ burnTxHash, confirmTxHash });
  // A confirm or payout of an earlier run may still be pending, and a second one must
  // not go out: nothing is sent while the node reports a pending transaction for the account.
  const address = account.address;
  const mined = await ethereumClient.getTransactionCount({ address });
  const pending = await ethereumClient.getTransactionCount({ address, blockTag: 'pending' });
  if (status.exited) {
    console.log('the withdrawal has been paid out');
  } else if (pending > mined) {
    console.log(
      'the account has a pending transaction on Ethereum: run again when it is mined; if it never is, replace or cancel it'
    );
  } else if (status.reason === 'ready-to-process') {
    // Step 3, on Ethereum: pay out the queued exits of this token.
    const payout = await token.completeWithdraw();
    console.log('payout sent:', payout.hash);
    await payout.confirmed();
    console.log('payout mined: run again to see the result');
  } else if (status.reason !== 'not-confirmed' || confirmTxHash !== undefined) {
    // The burn is not checkpointed yet, the exit's waiting period has not ended, or the
    // confirm given is not mined (a confirm that reverted reads the same: look it up).
    console.log('wait and run again:', status.reason);
  } else if (process.env.SEND_CONFIRM !== 'yes') {
    // The status cannot tell whether a confirm was sent. A second confirm that goes out
    // while the first is pending reverts when it is mined, and its gas is spent; once
    // the first is mined, the gas estimate of a second fails and no transaction goes
    // out. So the confirm is sent only when asked for.
    console.log('confirm sent before? set CONFIRM_TX_HASH to its hash. If not: SEND_CONFIRM=yes');
  } else {
    // Step 2, on Ethereum, once: prove the burn and queue the exit.
    const confirm = await token.confirmWithdraw(burnTxHash);
    console.log('confirm sent: set CONFIRM_TX_HASH=' + confirm.hash + ' if the wait below fails');
    console.log('CONFIRM_TX_HASH=' + (await confirm.confirmed()).transactionHash);
  }
}
