// The sentences every page prints under an example that sends a transaction and keeps no
// record of it. One text, used by render-reference.mjs (examples in comments) and by
// generate-example-snippets.mjs (examples on hand-written pages), and looked for by
// checks/check-built.mjs under every such block.
const TICK = String.fromCharCode(96);
const code = (s) => TICK + s + TICK;

// Example files that keep a record of what they sent and handle a wait that ends early.
export const KEEPS_RECORD = new Set(['send-safely.ts', 'client-viem-browser-withdrawal.ts']);

export const SEND_NOTE =
  'This example sends its transactions every time it is run and keeps no record of them. ' +
  'If a wait ends before the transaction is mined (with viem, ' +
  code('confirmed()') +
  ' gives up after three minutes), ' +
  'the transaction may still be mined: do not send it again, and look it up by its hash, which the example prints as soon as the transaction is sent. ' +
  'Where a later call takes a transaction hash, pass ' +
  code('transactionHash') +
  ' of the receipt, not ' +
  code('hash') +
  ' of the result. ' +
  '[Send safely](/tools/matic-js/start/send-safely) shows how to record what was sent, so that running a program again cannot send a transaction twice.';

// Example files that take a saved hash and are run again later. The text directly above
// each, on every page that shows it, says that a run started while the earlier
// transaction is pending can send a second one (checks/check-built.mjs looks for it).
export const RERUN_EXAMPLES = new Set([
  'deposit-replay.ts',
  'withdraw-complete.ts',
  'plasma-withdraw.ts'
]);

// Whether an example file sends and waits: a line of code, not of comment, calls confirmed().
export const sendsAndWaits = (file, text) =>
  !KEEPS_RECORD.has(file) &&
  text.split('\n').some((l) => !/^\s*\/\//.test(l) && /\.confirmed\(\)/.test(l));
