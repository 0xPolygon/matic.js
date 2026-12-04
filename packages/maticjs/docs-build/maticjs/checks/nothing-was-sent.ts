// The "nothing was sent" test of the examples, run against a fake node.
//
// The nothingWasSent function of examples/send-safely.ts is taken from the file as it is
// written, compiled, and given the errors that the installed viem throws in fourteen cases. No
// chain and no network: the transport is a stub that answers each JSON-RPC method.
// The function may answer true only where it is certain that no transaction went out:
//   true   the gas estimate fails (a separate estimate, or the one inside the send);
//          a contract read fails.
//   false  the send itself is answered with an error, whatever the code: -32603 and 3
//          (which viem reports as ContractFunctionRevertedError), "already known",
//          "insufficient funds", a wallet's -32603, and 4001 in all three forms: from a
//          wallet's only prompt, from the wallet_sendTransaction request viem makes
//          after eth_sendTransaction was answered with an error, and from a node.
//          (This helper belongs to a program that signs with a private key. The
//          browser example decides about 4001 by counting the send requests.)
// isMaticjsError is replaced by a function that answers false: the cases are viem's.
//
// The viem catch example (examples/catch-error.ts) has a function of its own,
// refusedBeforeSending: it must answer true only where the node refused a separate gas
// estimate or a contract read (a revert or an internal error, both before anything is sent),
// and false for every other case.
//
// Its length is the table of cases: each holds the stubbed node answers written out in full,
// so a reader sees exactly what viem is given.
import type { Account, Address, Hex } from 'viem';

import { ScriptTarget, transpileModule } from 'typescript';
import * as viem from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

export type Predicate = (error: unknown) => boolean;

const viemExports: ReadonlyMap<string, unknown> = new Map(Object.entries(viem));

// The function is taken from the example as written, so the test runs what the page shows.
// new Function and Reflect.apply give untyped values; this helper is the one place they are
// called, and it lets out only a function that answers a boolean.
const compiledPredicate = ({
  name,
  js,
  bindings
}: {
  name: string;
  js: string;
  bindings: ReadonlyMap<string, unknown>;
}): Predicate => {
  const factory = new Function(...bindings.keys(), js);
  const made: unknown = Reflect.apply(factory, undefined, [...bindings.values()]);
  if (typeof made !== 'function') throw new Error(name + ' did not compile to a function');
  return (error) => {
    const answer: unknown = Reflect.apply(made, undefined, [error]);
    if (typeof answer !== 'boolean') {
      throw new Error(name + ' answered ' + String(answer) + ', not a boolean');
    }
    return answer;
  };
};

// The declaration of `name` in `source` (up to the first line ending in ";" that is followed
// by a blank line), compiled to a function. Every class the function tests with instanceof is
// the one viem exports under that name.
export const extractPredicate = ({ source, name }: { source: string; name: string }): Predicate => {
  const found = new RegExp('const ' + name + ' = [\\s\\S]*?;\\n(?=\\n)').exec(source);
  if (found === null) throw new Error('no ' + name + ' function found');
  const js = transpileModule(found[0] + '\nreturn ' + name + ';', {
    compilerOptions: { target: ScriptTarget.ES2022 }
  }).outputText;
  const bindings = new Map<string, unknown>([['isMaticjsError', () => false]]);
  for (const match of js.matchAll(/instanceof (\w+)/g)) {
    const className = match[1];
    if (className === undefined || bindings.has(className)) continue;
    if (!viemExports.has(className)) {
      throw new Error(name + ' tests instanceof ' + className + ', which viem does not export');
    }
    bindings.set(className, viemExports.get(className));
  }
  return compiledPredicate({ name, js, bindings });
};

// What the stub answers to a JSON-RPC method: a value, or an error it throws.
export type Answers = Readonly<Record<string, unknown>>;

const rpcError = ({ code, message, data }: { code: number; message: string; data?: Hex }) =>
  Object.assign(new Error(message), { code, data });

const stub = (answers: Answers) =>
  viem.custom(
    {
      async request({ method }: { method: string }) {
        if (method in answers) {
          const answer = answers[method];
          if (answer instanceof Error) throw answer;
          return answer;
        }
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getTransactionCount') return '0x0';
        if (method === 'eth_getBlockByNumber')
          return {
            baseFeePerGas: '0x1',
            number: '0x1',
            hash: '0x' + '00'.repeat(32),
            timestamp: '0x0',
            transactions: []
          };
        if (method === 'eth_maxPriorityFeePerGas') return '0x1';
        if (method === 'eth_estimateGas') return '0x5208';
        throw new Error('the stub has no answer for ' + method);
      }
    },
    { retryCount: 0 }
  );

const abi = viem.parseAbi([
  'function approve(address,uint256)',
  'function allowance(address,address) view returns (uint256)'
]);
const contractAddress: Address = `0x${'22'.repeat(20)}`;
const contract = { address: contractAddress, abi } as const;
const spender: Address = `0x${'33'.repeat(20)}`;
const approve = { ...contract, functionName: 'approve', args: [spender, 1n] } as const;
const local = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const walletAddress: Address = `0x${'44'.repeat(20)}`;
const allowance = {
  ...contract,
  functionName: 'allowance',
  args: [walletAddress, walletAddress]
} as const;

const write = ({
  answers,
  account,
  gas
}: {
  answers: Answers;
  account: Account | Address;
  gas?: bigint;
}) =>
  viem
    .createWalletClient({ account, chain: mainnet, transport: stub(answers) })
    .writeContract({ ...approve, gas });

const reader = (answers: Answers) =>
  viem.createPublicClient({ chain: mainnet, transport: stub(answers) });

export type ErrorCase = {
  label: string;
  // A call against the stub that must fail.
  run: () => Promise<unknown>;
  expected: { nothingWasSent: boolean; refusedBeforeSending: boolean };
};

const userRejected = () => rpcError({ code: 4001, message: 'User rejected the request.' });
const alreadyKnown = () => rpcError({ code: -32000, message: 'already known' });
const internalError = () => rpcError({ code: -32603, message: 'internal error' });
const reverted = (data: Hex) => rpcError({ code: 3, message: 'execution reverted', data });
const insufficientFunds = () =>
  rpcError({ code: -32000, message: 'insufficient funds for gas * price + value' });

// Answered by the send itself: something may have gone out.
const afterSend = { nothingWasSent: false, refusedBeforeSending: false };

export const cases: readonly ErrorCase[] = [
  {
    label: 'the node answers eth_sendRawTransaction with -32603 (internal error)',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendRawTransaction: internalError() },
        account: local,
        gas: 100000n
      })
  },
  {
    label: 'the node answers eth_sendRawTransaction with -32000 "already known"',
    expected: afterSend,
    run: () =>
      write({ answers: { eth_sendRawTransaction: alreadyKnown() }, account: local, gas: 100000n })
  },
  {
    label: 'the node answers eth_sendRawTransaction with -32000 "insufficient funds"',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendRawTransaction: insufficientFunds() },
        account: local,
        gas: 100000n
      })
  },
  {
    label: 'a wallet answers eth_sendTransaction with -32603',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendTransaction: internalError() },
        account: walletAddress,
        gas: 100000n
      })
  },
  {
    label: 'the node answers eth_sendRawTransaction with 3 "execution reverted"',
    expected: afterSend,
    run: () =>
      write({ answers: { eth_sendRawTransaction: reverted('0x') }, account: local, gas: 100000n })
  },
  {
    label: 'the node answers eth_sendRawTransaction with 3 and truncated revert data (0x08c379a0)',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendRawTransaction: reverted('0x08c379a0') },
        account: local,
        gas: 100000n
      })
  },
  {
    label: 'a node or proxy answers eth_sendRawTransaction with 4001',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendRawTransaction: rpcError({ code: 4001, message: 'rejected' }) },
        account: local,
        gas: 100000n
      })
  },
  {
    label: 'a wallet answers eth_sendTransaction with 4001 (the user rejected it)',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendTransaction: userRejected() },
        account: walletAddress,
        gas: 100000n
      })
  },
  {
    label:
      'a wallet answers eth_sendTransaction with -32000, then wallet_sendTransaction with 4001',
    expected: afterSend,
    run: () =>
      write({
        answers: { eth_sendTransaction: alreadyKnown(), wallet_sendTransaction: userRejected() },
        account: walletAddress,
        gas: 100000n
      })
  },
  {
    label: 'a separate gas estimate reverts (estimateContractGas, code 3)',
    expected: { nothingWasSent: true, refusedBeforeSending: true },
    run: () =>
      reader({ eth_estimateGas: reverted('0x') }).estimateContractGas({
        ...approve,
        account: local.address
      })
  },
  {
    label: 'a separate gas estimate is answered with -32603 (an internal error of the node)',
    expected: { nothingWasSent: true, refusedBeforeSending: true },
    run: () =>
      reader({ eth_estimateGas: internalError() }).estimateContractGas({
        ...approve,
        account: local.address
      })
  },
  {
    label: 'a contract read is answered with -32603 (an internal error of the node)',
    expected: { nothingWasSent: true, refusedBeforeSending: true },
    run: () => reader({ eth_call: internalError() }).readContract(allowance)
  },
  {
    // Nothing went out, but the catch example does not handle a failed estimate inside a
    // write as a refusal.
    label: 'the gas estimate inside the send fails (no gas given, eth_estimateGas -32000)',
    expected: { nothingWasSent: true, refusedBeforeSending: false },
    run: () => write({ answers: { eth_estimateGas: insufficientFunds() }, account: local })
  },
  {
    label: 'a contract read reverts (readContract, eth_call code 3)',
    expected: { nothingWasSent: true, refusedBeforeSending: true },
    run: () => reader({ eth_call: reverted('0x') }).readContract(allowance)
  }
];

// The error a case's call fails with. A call that does not fail is itself a failure: the stub
// was meant to make it fail.
export const errorOf = async (errorCase: ErrorCase): Promise<unknown> => {
  try {
    await errorCase.run();
  } catch (error) {
    return error;
  }
  throw new Error(errorCase.label + ': the stub call did not fail');
};

// What the browser example relies on to decide about a 4001: the number of send requests
// that reach the wallet. One when the user rejects the only prompt; two when viem asks
// again with wallet_sendTransaction after an error to eth_sendTransaction.
export type SendCountCase = { label: string; answers: Answers; expected: number };

export const sendCountCases: readonly SendCountCase[] = [
  {
    label: 'a wallet rejects the only send request',
    expected: 1,
    answers: { eth_sendTransaction: userRejected() }
  },
  {
    label: 'a wallet answers eth_sendTransaction with -32000, then rejects wallet_sendTransaction',
    expected: 2,
    answers: { eth_sendTransaction: alreadyKnown(), wallet_sendTransaction: userRejected() }
  }
];

// Sends one approve from a wallet account through the stub and counts the send requests the
// wallet sees. The send's own failure is expected and dropped: the count is the answer.
export const countSendRequests = async (answers: Answers): Promise<number> => {
  let sendRequests = 0;
  const inner = stub(answers)({ chain: mainnet, retryCount: 0 });
  const counting = viem.custom(
    {
      request: (args: { method: string; params?: unknown }) => {
        if (args.method === 'eth_sendTransaction' || args.method === 'wallet_sendTransaction')
          sendRequests += 1;
        return inner.request(args);
      }
    },
    { retryCount: 0 }
  );
  await viem
    .createWalletClient({ account: walletAddress, chain: mainnet, transport: counting })
    .writeContract({ ...approve, gas: 100000n })
    .catch(() => undefined);
  return sendRequests;
};
