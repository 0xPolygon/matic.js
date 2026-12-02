#!/usr/bin/env node
// Build step: the "nothing was sent" test of an example, run against a fake node.
//
// Usage: node checks/test-nothing-was-sent.mjs <example .ts file> <packageDir> <typescript dir>
//
// The example's nothingWasSent function is taken from the file as it is written,
// compiled, and given the errors that the installed viem throws in fourteen cases. No chain
// and no network: the transport is a stub that answers each JSON-RPC method.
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
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , exampleFile, pkg, tsDir, catchFile] = process.argv;
const require = createRequire(path.join(path.resolve(pkg), 'package.json'));
const ts = createRequire(import.meta.url)(tsDir);
const viem = await import(pathToFileURL(require.resolve('viem')).href);
const { privateKeyToAccount } = await import(pathToFileURL(require.resolve('viem/accounts')).href);
const { mainnet } = await import(pathToFileURL(require.resolve('viem/chains')).href);

const source = fs.readFileSync(exampleFile, 'utf8');
const found = /const nothingWasSent = [\s\S]*?;\n(?=\n)/.exec(source);
if (!found) {
  console.error(exampleFile + ': no nothingWasSent function found');
  process.exit(1);
}
const js = ts.transpileModule(found[0] + '\nreturn nothingWasSent;', {
  compilerOptions: { target: 'ES2022' }
}).outputText;
const names = [...new Set([...js.matchAll(/instanceof (\w+)/g)].map((m) => m[1]))];
const nothingWasSent = new Function('isMaticjsError', ...names, js)(
  () => false,
  ...names.map((n) => viem[n])
);

const rpcError = (code, message, data) => Object.assign(new Error(message), { code, data });
const stub = (answers) =>
  viem.custom(
    {
      async request({ method }) {
        if (method in answers) {
          const a = answers[method];
          if (a instanceof Error) throw a;
          return a;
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
// The viem catch example has a test of its own, refusedBeforeSending: it must answer true
// only where the node refused a separate gas estimate or a contract read (a revert or an
// internal error, both before anything is sent), and false for every other case.
let refusedBeforeSending;
if (catchFile) {
  const src2 = fs.readFileSync(catchFile, 'utf8');
  const f2 = /const refusedBeforeSending = [\s\S]*?;\n(?=\n)/.exec(src2);
  if (!f2) {
    console.error(catchFile + ': no refusedBeforeSending function found');
    process.exit(1);
  }
  const js2 = ts.transpileModule(f2[0] + '\nreturn refusedBeforeSending;', {
    compilerOptions: { target: 'ES2022' }
  }).outputText;
  const names2 = [...new Set([...js2.matchAll(/instanceof (\w+)/g)].map((m) => m[1]))];
  refusedBeforeSending = new Function(...names2, js2)(...names2.map((n) => viem[n]));
}
const abi = viem.parseAbi([
  'function approve(address,uint256)',
  'function allowance(address,address) view returns (uint256)'
]);
const contract = { address: '0x' + '22'.repeat(20), abi };
const approve = { ...contract, functionName: 'approve', args: ['0x' + '33'.repeat(20), 1n] };
const local = privateKeyToAccount('0x' + '11'.repeat(32));
const walletAddress = '0x' + '44'.repeat(20);
const write = (answers, account, extra = {}) =>
  viem
    .createWalletClient({ account, chain: mainnet, transport: stub(answers) })
    .writeContract({ ...approve, ...extra });
const reader = (answers) => viem.createPublicClient({ chain: mainnet, transport: stub(answers) });

const cases = [
  [
    'the node answers eth_sendRawTransaction with -32603 (internal error)',
    false,
    () =>
      write({ eth_sendRawTransaction: rpcError(-32603, 'internal error') }, local, { gas: 100000n })
  ],
  [
    'the node answers eth_sendRawTransaction with -32000 "already known"',
    false,
    () =>
      write({ eth_sendRawTransaction: rpcError(-32000, 'already known') }, local, { gas: 100000n })
  ],
  [
    'the node answers eth_sendRawTransaction with -32000 "insufficient funds"',
    false,
    () =>
      write(
        { eth_sendRawTransaction: rpcError(-32000, 'insufficient funds for gas * price + value') },
        local,
        { gas: 100000n }
      )
  ],
  [
    'a wallet answers eth_sendTransaction with -32603',
    false,
    () =>
      write({ eth_sendTransaction: rpcError(-32603, 'internal error') }, walletAddress, {
        gas: 100000n
      })
  ],
  [
    'the node answers eth_sendRawTransaction with 3 "execution reverted"',
    false,
    () =>
      write({ eth_sendRawTransaction: rpcError(3, 'execution reverted', '0x') }, local, {
        gas: 100000n
      })
  ],
  [
    'the node answers eth_sendRawTransaction with 3 and truncated revert data (0x08c379a0)',
    false,
    () =>
      write({ eth_sendRawTransaction: rpcError(3, 'execution reverted', '0x08c379a0') }, local, {
        gas: 100000n
      })
  ],
  [
    'a node or proxy answers eth_sendRawTransaction with 4001',
    false,
    () => write({ eth_sendRawTransaction: rpcError(4001, 'rejected') }, local, { gas: 100000n })
  ],
  [
    'a wallet answers eth_sendTransaction with 4001 (the user rejected it)',
    false,
    () =>
      write({ eth_sendTransaction: rpcError(4001, 'User rejected the request.') }, walletAddress, {
        gas: 100000n
      })
  ],
  [
    'a wallet answers eth_sendTransaction with -32000, then wallet_sendTransaction with 4001',
    false,
    () =>
      write(
        {
          eth_sendTransaction: rpcError(-32000, 'already known'),
          wallet_sendTransaction: rpcError(4001, 'User rejected the request.')
        },
        walletAddress,
        { gas: 100000n }
      )
  ],
  [
    'a separate gas estimate reverts (estimateContractGas, code 3)',
    true,
    () =>
      reader({ eth_estimateGas: rpcError(3, 'execution reverted', '0x') }).estimateContractGas({
        ...approve,
        account: local.address
      })
  ],
  [
    'a separate gas estimate is answered with -32603 (an internal error of the node)',
    true,
    () =>
      reader({ eth_estimateGas: rpcError(-32603, 'internal error') }).estimateContractGas({
        ...approve,
        account: local.address
      })
  ],
  [
    'a contract read is answered with -32603 (an internal error of the node)',
    true,
    () =>
      reader({ eth_call: rpcError(-32603, 'internal error') }).readContract({
        ...contract,
        functionName: 'allowance',
        args: [walletAddress, walletAddress]
      })
  ],
  [
    'the gas estimate inside the send fails (no gas given, eth_estimateGas -32000)',
    true,
    () =>
      write(
        { eth_estimateGas: rpcError(-32000, 'insufficient funds for gas * price + value') },
        local
      )
  ],
  [
    'a contract read reverts (readContract, eth_call code 3)',
    true,
    () =>
      reader({ eth_call: rpcError(3, 'execution reverted', '0x') }).readContract({
        ...contract,
        functionName: 'allowance',
        args: [walletAddress, walletAddress]
      })
  ]
];
let wrong = 0;
for (const [label, expected, run] of cases) {
  let err;
  try {
    await run();
  } catch (e) {
    err = e;
  }
  if (err === undefined) {
    console.log('WRONG  ' + label + ': the stub call did not fail');
    wrong += 1;
    continue;
  }
  const chain = [];
  for (let c = err; c; c = c.cause) chain.push(c.constructor.name);
  const got = nothingWasSent(err);
  if (got !== expected) wrong += 1;
  if (refusedBeforeSending) {
    const sendAnswered =
      /^(the node answers eth_send|a node or proxy answers eth_send|a wallet answers eth_send)/.test(
        label
      );
    const r = refusedBeforeSending(err);
    const allowed = !sendAnswered && /^(a separate gas estimate|a contract read)/.test(label);
    if (r !== allowed) {
      wrong += 1;
      console.log(
        'WRONG        refusedBeforeSending=' + r + ' (must be ' + allowed + ')  ' + label
      );
    } else console.log('as expected  refusedBeforeSending=' + r + '  ' + label);
  }
  console.log(
    (got === expected ? 'as expected' : 'WRONG      ') +
      '  nothingWasSent=' +
      got +
      ' (must be ' +
      expected +
      ')  ' +
      label +
      '\n             ' +
      chain.join(' > ')
  );
}
// What the browser example relies on to decide about a 4001: the number of send requests
// that reach the wallet. One when the user rejects the only prompt; two when viem asks
// again with wallet_sendTransaction after an error to eth_sendTransaction.
for (const [label, expected, answers] of [
  [
    'a wallet rejects the only send request',
    1,
    { eth_sendTransaction: rpcError(4001, 'User rejected the request.') }
  ],
  [
    'a wallet answers eth_sendTransaction with -32000, then rejects wallet_sendTransaction',
    2,
    {
      eth_sendTransaction: rpcError(-32000, 'already known'),
      wallet_sendTransaction: rpcError(4001, 'User rejected the request.')
    }
  ]
]) {
  let sendRequests = 0;
  const inner = stub(answers)({ chain: mainnet, retryCount: 0 });
  const counting = viem.custom(
    {
      request: (args) => {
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
  if (sendRequests !== expected) wrong += 1;
  console.log(
    (sendRequests === expected ? 'as expected' : 'WRONG      ') +
      '  send requests seen by the wallet: ' +
      sendRequests +
      ' (must be ' +
      expected +
      ')  ' +
      label
  );
}
console.log(
  path.basename(exampleFile) + ': ' + (cases.length + 2) + ' cases, ' + wrong + ' not as required'
);
process.exit(wrong > 0 ? 1 : 0);
