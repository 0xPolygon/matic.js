// Withdraws a token in a browser, where the user's wallet extension signs: one step each
// time the page is loaded, with the hashes of the burn and of the exit kept in the
// browser's storage between visits, and a way out of every state a visit can find.
// Sends transactions: it needs a browser wallet with funds, so it is compiled and not run.
/// <reference lib="dom" />
import type { Chain, EIP1193Provider } from 'viem';

import {
  BaseError,
  createPublicClient,
  createWalletClient,
  custom,
  http,
  isHash,
  SwitchChainError,
  TransactionNotFoundError as ViemTransactionNotFoundError,
  TransactionReceiptNotFoundError,
  UserRejectedRequestError,
  WaitForTransactionReceiptTimeoutError
} from 'viem';
import { mainnet, polygon } from 'viem/chains';

import type { TxResult } from '@polygonlabs/maticjs';

import {
  isMaticjsError,
  LogNotFoundInReceiptError,
  POSClient,
  TransactionNotFoundError,
  TransactionReplacedError,
  TransactionRevertedError
} from '@polygonlabs/maticjs';
import { viemAdapter } from '@polygonlabs/maticjs/viem';

// A wallet extension puts its provider on window.ethereum. TypeScript does not know
// that property, so it is declared here.
declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}
const walletProvider = window.ethereum;
if (walletProvider === undefined) throw new Error('no wallet extension found');

// Every request to the wallet goes through this transport, which counts the requests
// that ask it to send a transaction. viem can ask a second time when the wallet answers
// the first with an error (it tries wallet_sendTransaction after eth_sendTransaction).
let sendRequests = 0;
const walletTransport = custom({
  request: (args: { method: string; params?: unknown }) => {
    if (args.method === 'eth_sendTransaction' || args.method === 'wallet_sendTransaction') {
      sendRequests += 1;
    }
    return walletProvider.request(args as never);
  }
});

// Ask the wallet for the user's address. The wallet shows its connect prompt here.
const wallet = createWalletClient({ transport: walletTransport });
const [account] = await wallet.requestAddresses();

// One adapter per chain. Reads go to your own RPC endpoints; both wallet clients use
// the one wallet.
const ethereum = createPublicClient({
  chain: mainnet,
  transport: http('https://<your Ethereum RPC URL>')
});
const parent = viemAdapter({
  public: ethereum,
  wallet: createWalletClient({ account, chain: mainnet, transport: walletTransport })
});
const child = viemAdapter({
  public: createPublicClient({ chain: polygon, transport: http('https://<your Polygon RPC URL>') }),
  wallet: createWalletClient({ account, chain: polygon, transport: walletTransport })
});
const pos = await POSClient.init({ network: 'mainnet', parent, child });

// The wallet is on one chain at a time. Switch it to the chain of each transaction
// first: a call sent while the wallet is on another chain sends nothing and
// rejects with its operation error, whose cause is UnsupportedNetworkError. A wallet that does not know the chain
// yet answers the switch with viem's SwitchChainError; add the chain, then switch.
async function useChain(chain: Chain): Promise<void> {
  try {
    await wallet.switchChain({ id: chain.id });
  } catch (err) {
    if (!(err instanceof BaseError && err.walk((e) => e instanceof SwitchChainError))) throw err;
    await wallet.addChain({ chain });
    await wallet.switchChain({ id: chain.id });
  }
}

// A withdrawal is two transactions with a wait between them: a burn on Polygon and an
// exit on Ethereum. The page does one step each time it is loaded. What it has sent is
// kept in the browser's storage, and a saved value is what stops a later visit from
// sending the same transaction a second time.
const BURN_KEY = 'pos-withdrawal-burn-tx-hash';
const EXIT_KEY = 'pos-withdrawal-exit-tx-hash';
const SENDING = 'sending';

// Sends one of the two transactions and records it under its key.
// - Before the wallet is asked, a marker is saved, so that a page closed while the
//   wallet is open does not send again on the next visit.
// - When the SDK refuses the call before it reaches the wallet, or the user rejects
//   the only send request the wallet was given, nothing was sent: the marker is
//   removed. After any other failure with no hash, also a rejection that follows an
//   earlier send request, the marker stays and the next visit asks the user, because
//   a request can reach the node and its answer be lost.
// - When the wallet has sent it, its hash is saved.
// - When it is mined, the hash from the receipt is saved: if the user presses "speed
//   up" in the wallet, the transaction that is mined has a new hash.
// - When it was mined and reverted, or another transaction took its place, it did not
//   happen: the saved value is removed.
// - When it is not mined within viem's three-minute wait, the hash stays saved and the
//   next visit goes on from there.
async function sendStep(key: string, send: () => Promise<TxResult>): Promise<void> {
  localStorage.setItem(key, SENDING);
  sendRequests = 0;
  let tx: TxResult;
  try {
    tx = await send();
  } catch (err) {
    const rejected =
      err instanceof BaseError && err.walk((e) => e instanceof UserRejectedRequestError);
    if ((rejected && sendRequests <= 1) || isMaticjsError(err)) localStorage.removeItem(key);
    throw err;
  }
  localStorage.setItem(key, tx.hash);
  try {
    const receipt = await tx.confirmed();
    localStorage.setItem(key, receipt.transactionHash);
  } catch (err) {
    const timedOut =
      err instanceof BaseError &&
      err.walk((e) => e instanceof WaitForTransactionReceiptTimeoutError);
    if (timedOut) {
      console.log('sent, and not mined yet; come back later');
      return;
    }
    // Mined and reverted, or another transaction took its place (a "cancel" in the
    // wallet): it did not happen.
    if (TransactionRevertedError.has(err) || TransactionReplacedError.has(err)) {
      localStorage.removeItem(key);
    }
    throw err;
  }
}

// The way out when a saved transaction cannot be followed. Only the user can see, in
// the wallet, what became of it. The page never decides on its own to send again.
function askTheUser(key: string, what: string): void {
  const answer = window.prompt(
    'This page cannot follow the ' +
      what +
      ' transaction it started. ' +
      'Open the activity list of your wallet. ' +
      'If the transaction is shown as pending, press Cancel and come back later. ' +
      'If it is shown as confirmed, paste its transaction hash here ' +
      '(if you are asked again after that, the hash was not that of this ' +
      what +
      '). ' +
      'Only if the wallet shows that it failed or was cancelled, or does not list it, ' +
      'type NONE to start that step again.'
  );
  if (answer === null) return; // Cancel: nothing changes
  const text = answer.trim();
  if (text === 'NONE') localStorage.removeItem(key);
  else if (isHash(text)) localStorage.setItem(key, text);
  else console.log('not a transaction hash; nothing was changed');
}

const burnTxHash = localStorage.getItem(BURN_KEY);
const exitTxHash = localStorage.getItem(EXIT_KEY);

if (burnTxHash === null) {
  // No withdrawal is under way: the burn, a transaction on Polygon. The page asks
  // first, because loading it again after a completed withdrawal comes here too.
  if (!window.confirm('Start a withdrawal of 1,000,000 base units?'))
    throw new Error('not started');
  await useChain(polygon);
  await sendStep(BURN_KEY, () =>
    pos.child.erc20('0x<address of the token on Polygon>').startWithdraw(1_000_000n)
  );
  console.log('burn sent; come back later to complete the withdrawal');
} else if (burnTxHash === SENDING) {
  // An earlier visit ended while the wallet was sending the burn: its hash is not known.
  askTheUser(BURN_KEY, 'burn');
} else if (exitTxHash === SENDING) {
  // The same for the exit.
  askTheUser(EXIT_KEY, 'exit');
} else {
  // Later visits: read the status of the saved burn and do what it allows.
  const token = pos.parent.erc20('0x<address of the token on Ethereum>');
  const status = await token.getWithdrawExitStatus(burnTxHash).catch((err: unknown) => {
    // TransactionNotFoundError: this page's Polygon node does not know the saved burn.
    // It may be pending and not have reached that node yet, or it was re-sent with a
    // higher fee, cancelled or dropped after an earlier visit ended.
    // LogNotFoundInReceiptError: the saved transaction is mined and burned nothing. It
    // reverted, or the saved hash is not the burn's.
    // Either way the user looks in the wallet.
    if (TransactionNotFoundError.has(err) || LogNotFoundInReceiptError.has(err)) {
      askTheUser(BURN_KEY, 'burn');
    }
    throw err;
  });

  if (status.exited) {
    localStorage.removeItem(BURN_KEY);
    localStorage.removeItem(EXIT_KEY);
    console.log('the withdrawal is complete');
  } else if (status.reason !== 'not-exited') {
    // 'pending' or 'not-checkpointed'.
    console.log('not yet; come back later:', status.reason);
  } else if (exitTxHash === null) {
    // A checkpoint covers the burn and no exit was sent: the exit, on Ethereum.
    await useChain(mainnet);
    await sendStep(EXIT_KEY, () => token.completeWithdraw(burnTxHash));
    console.log('exit sent; load the page again to see the result');
  } else {
    // An exit was sent on an earlier visit and the status does not show it: the status
    // sees an exit only once it is mined. Do not send another while that one may still
    // be mined: a second exit reverts when the first is mined. Look the saved
    // transaction up on Ethereum.
    const receipt = isHash(exitTxHash)
      ? await ethereum.getTransactionReceipt({ hash: exitTxHash }).catch((err: unknown) => {
          if (err instanceof TransactionReceiptNotFoundError) return undefined;
          throw err;
        })
      : undefined;
    if (receipt?.status === 'reverted') {
      // Mined and reverted: the exit did not happen. That transaction is final, so the
      // saved hash is removed and the next visit sends the exit again.
      localStorage.removeItem(EXIT_KEY);
      console.log('the exit reverted:', exitTxHash, 'load the page again to send it again');
    } else if (receipt !== undefined) {
      // Mined, and it succeeded. Read the status once more: if the withdrawal is still
      // not complete, the saved transaction is not this burn's exit.
      const now = await token.getWithdrawExitStatus(burnTxHash);
      if (now.exited) {
        localStorage.removeItem(BURN_KEY);
        localStorage.removeItem(EXIT_KEY);
        console.log('the withdrawal is complete');
      } else {
        askTheUser(EXIT_KEY, 'exit');
      }
    } else {
      // Not mined. Ask the Ethereum node whether it knows the transaction.
      const known =
        isHash(exitTxHash) &&
        (await ethereum.getTransaction({ hash: exitTxHash }).then(
          () => true,
          (err: unknown) => {
            if (err instanceof ViemTransactionNotFoundError) return false;
            throw err;
          }
        ));
      if (known) console.log('the exit is on its way; come back later');
      else askTheUser(EXIT_KEY, 'exit');
    }
  }
}
