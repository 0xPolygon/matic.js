import type { Hash, PublicClient } from 'viem';

// Sends each transaction of a deposit once, however often the file is run: the full
// pattern behind the Send safely page. What was sent is recorded in files, and a run
// that finds a record looks the transaction up instead of sending it again.
// Sends transactions: it needs a funded wallet, so it is compiled and not run.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import {
  BaseError,
  CallExecutionError,
  createPublicClient,
  createWalletClient,
  EstimateGasExecutionError,
  http,
  isHash,
  TransactionReceiptNotFoundError
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet, polygon } from 'viem/chains';

import type { TxResult } from '@polygonlabs/maticjs';

import {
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
// The public clients are also used below, to look up a transaction an earlier run sent.
const ethereumClient = createPublicClient({ chain: mainnet, transport: ethereum });
const polygonClient = createPublicClient({ chain: polygon, transport: polygonPos });
const pos = await POSClient.init({
  network: 'mainnet',
  parent: viemAdapter({
    public: ethereumClient,
    wallet: createWalletClient({ account, chain: mainnet, transport: ethereum })
  }),
  child: viemAdapter({
    public: polygonClient,
    wallet: createWalletClient({ account, chain: polygon, transport: polygonPos })
  })
});

// True only when it is certain that a failed send put no transaction out: the SDK
// refused the call, or the node refused a contract read or the gas estimate (both
// come before the transaction is signed; a call that would revert fails there, and so
// does one the node answers with an internal error). Every other
// failure answers false, also an error given to the send itself: the answer to a send
// can be lost or wrong while the transaction went out. viem reports some of those as
// ContractFunctionRevertedError, and any answer with the code 4001 as a rejection in
// the wallet, which is why neither class is tested for here. This program signs with
// a private key, so no wallet can reject.
const nothingWasSent = (err: unknown): boolean =>
  isMaticjsError(err) ||
  (err instanceof BaseError &&
    err.walk((e) => e instanceof CallExecutionError || e instanceof EstimateGasExecutionError) !==
      null);

// Reads the file in one step, so that it cannot be removed between a check and the read.
const readIfPresent = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
    throw err;
  }
};

// Sends a transaction once and returns the hash it was mined under. What was sent is
// recorded in a file, and a run that finds the file never sends.
// - Before the transaction is sent, the file gets the word "sending"; once it is sent,
//   its hash; once it is mined, the hash from the receipt (a transaction re-sent with
//   a higher fee is mined under a new hash).
// - A send that certainly put nothing out (see nothingWasSent) removes the file: fix
//   the cause and run again. After any other failure with no hash the word stays in
//   the file.
// - A run that finds the word "sending" stops: only the account's transaction list
//   shows whether a transaction went out.
// - A run that finds a hash reads that transaction's receipt. Mined: the run goes on
//   from it. Not mined: the run stops, to be run again later. Mined and reverted: it
//   did not happen, the file is deleted, and the next run sends again.
// - When the wait for the receipt fails (with viem it stops after three minutes), the
//   transaction may still be mined: the file keeps its hash and the run ends.
async function sendOnce(
  file: string,
  chain: PublicClient,
  send: () => Promise<TxResult>
): Promise<Hash> {
  const lookAtTheAccount =
    'Look at the account in a block explorer. If this transaction is pending there, or ' +
    `was mined (after a re-send with a higher fee: under another hash), write its hash into ${file}. ` +
    `If it was cancelled, another transaction took its place, or it is not there, delete ${file}.`;
  const saved = readIfPresent(file);
  if (saved !== undefined) {
    if (!isHash(saved)) {
      throw new Error(`it is not known whether an earlier run sent this. ${lookAtTheAccount}`);
    }
    const receipt = await chain.getTransactionReceipt({ hash: saved }).catch((err: unknown) => {
      if (err instanceof TransactionReceiptNotFoundError) return undefined;
      throw err;
    });
    if (receipt === undefined) {
      throw new Error(
        `${saved} is not mined yet: run again later. If it stays so, it may have been ` +
          `re-sent under another hash or dropped. ${lookAtTheAccount}`
      );
    }
    if (receipt.status === 'reverted') {
      rmSync(file);
      throw new Error(
        `${saved} was mined and reverted. ${file} is deleted: the next run sends again.`
      );
    }
    return saved;
  }
  writeFileSync(file, 'sending');
  let tx: TxResult;
  try {
    tx = await send();
  } catch (err) {
    if (nothingWasSent(err)) rmSync(file);
    else
      console.error(`no hash came back, and a transaction may have gone out. ${lookAtTheAccount}`);
    throw err;
  }
  writeFileSync(file, tx.hash);
  try {
    const receipt = await tx.confirmed();
    writeFileSync(file, receipt.transactionHash);
    return receipt.transactionHash;
  } catch (err) {
    // Mined and reverted, or another transaction took its place: it did not happen.
    if (TransactionRevertedError.has(err) || TransactionReplacedError.has(err)) rmSync(file);
    else console.error('sent as', tx.hash, 'and not known to be mined yet: run again later');
    throw err;
  }
}

// The token on Ethereum, from the client. You supply the address.
const token = pos.parent.erc20('0x<address of the token on Ethereum>');
const amount = 1_000_000n; // in the token's base units
const APPROVAL_FILE = 'deposit-approval-tx-hash.txt';
const DEPOSIT_FILE = 'deposit-tx-hash.txt';
const REPLAY_FILE = 'deposit-replay-tx-hash.txt';

// The bridge moves the tokens for you, so it needs an allowance first. Not needed once
// the deposit is sent. The approval's file is deleted when the approval is mined: from
// then on the allowance itself says that it is done.
if (
  !existsSync(DEPOSIT_FILE) &&
  (existsSync(APPROVAL_FILE) || (await token.getAllowance(account.address)) < amount)
) {
  await sendOnce(APPROVAL_FILE, ethereumClient, () => token.approve(amount));
  rmSync(APPROVAL_FILE);
}

// The second argument is the address that receives the tokens on Polygon.
const depositTxHash = await sendOnce(DEPOSIT_FILE, ethereumClient, () =>
  token.deposit(amount, account.address)
);
console.log('deposit transaction on Ethereum:', depositTxHash);

// The tokens arrive on Polygon later, without another transaction from you. Check once
// a minute, for up to an hour; after that, stop, and run again later.
for (let checks = 0; ; checks += 1) {
  if (checks === 60)
    throw new Error(`not arrived after an hour: run again later (${depositTxHash})`);
  const status = await pos.getDepositStatus(depositTxHash);
  if (status.deposited) {
    console.log('arrived on Polygon');
    // The deposit is done: with the files gone, the next run starts another deposit.
    rmSync(REPLAY_FILE, { force: true });
    rmSync(DEPOSIT_FILE);
    break;
  }
  if (status.reason === 'delivery-failed') {
    // Polygon received the deposit and could not deliver it. Retry the delivery when
    // the status says a replay is possible; the replay is a transaction on Polygon,
    // sent once: a second replay of a delivered deposit reverts, and the status can
    // lag behind the replay for a while.
    if (!status.replayable) throw new Error('the deposit failed on Polygon and cannot be replayed');
    await sendOnce(REPLAY_FILE, polygonClient, () => pos.replayDeposit(depositTxHash));
  }
  // 'pending' and 'not-synced' resolve on their own.
  await new Promise((resolve) => setTimeout(resolve, 60_000));
}
