// The sentences every page prints under an example that sends a transaction and keeps no
// record of it. One text, used by the reference renderer (examples in comments) and by the
// example snippets (examples on hand-written pages), and looked for by the built-page check
// under every such block.
import { TICK } from '../lib/markdown.ts';

const code = (s: string): string => TICK + s + TICK;

// Example files that keep a record of what they sent and handle a wait that ends early.
export const KEEPS_RECORD: ReadonlySet<string> = new Set([
  'send-safely.ts',
  'client-viem-browser-withdrawal.ts'
]);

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
// transaction is pending can send a second one (the built-page check looks for it).
export const RERUN_EXAMPLES: ReadonlySet<string> = new Set([
  'deposit-replay.ts',
  'withdraw-complete.ts',
  'plasma-withdraw.ts'
]);

// Whether an example file sends and waits: a line of code, not of comment, calls confirmed().
export const sendsAndWaits = ({ file, text }: { file: string; text: string }): boolean =>
  !KEEPS_RECORD.has(file) &&
  text.split('\n').some((l) => !/^\s*\/\//.test(l) && /\.confirmed\(\)/.test(l));
