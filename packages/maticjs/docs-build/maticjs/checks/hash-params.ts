// Every parameter and every field of the reference whose name holds "hash" says where the
// hash comes from. The description must name a receipt, except for the two fields that ARE
// the origin (Receipt.transactionHash, TxResult.hash).
//
// The same holds for the other parameters and fields whose value comes from an earlier call:
// the required list names each one with the words its description must hold (the call that
// returns the value). A name in that list that the reference does not have fails too, so the
// list cannot go stale. Which parameters belong in it is a judgement: it holds those a
// reader cannot write down without calling something first.
import type { Failure } from '../../lib/report.ts';
import type { ProjectJson } from '../../lib/typedoc-json.ts';

import { commentText, KIND, walkReflections } from '../../lib/typedoc-json.ts';

export type RequiredOrigin = { where: string; mustName: string };

const ORIGINS: ReadonlySet<string> = new Set(['Receipt.transactionHash', 'TxResult.hash']);

// The declarations whose name prefixes the members below them.
const OWNER_KINDS: readonly number[] = [
  KIND.namespace,
  KIND.function,
  KIND.class,
  KIND.interface,
  KIND.typeAlias
];

export type HashParamsResult = {
  failures: Failure[];
  // The lines of the list a person reads.
  lines: string[];
  // How many hash parameters and fields were found, origins included.
  hashCount: number;
  // How many of them must name a receipt.
  mustNameReceipt: number;
};

// requiredFile is the name of the required list as the list file and the failures show it.
export const checkHashParams = ({
  project,
  required,
  requiredFile
}: {
  project: ProjectJson;
  required: readonly RequiredOrigin[];
  requiredFile: string;
}): HashParamsResult => {
  const all = new Map<string, string>();
  const found = new Map<string, string>();
  walkReflections({
    root: project,
    context: '',
    visit: ({ node, context: owner }) => {
      if (node.variant === 'signature') {
        for (const p of node.parameters ?? []) {
          const where = owner + '.' + node.name + '(' + p.name + ')';
          const description = commentText(p.comment);
          all.set(where, description);
          if (/hash/i.test(p.name)) found.set(where, description);
        }
      }
      if (node.variant === 'declaration' && node.kind === KIND.property) {
        const where = owner + '.' + node.name;
        const description = commentText(node.comment);
        all.set(where, description);
        if (/hash/i.test(node.name)) found.set(where, description);
      }
      return node.variant === 'declaration' && OWNER_KINDS.includes(node.kind) ? node.name : owner;
    }
  });
  const failures: Failure[] = [];
  const lines: string[] = [];
  // Ordered as the pairs' text "where,description", the order of an unkeyed sort of the
  // entries, so the list stays the same for people who diff it.
  const entries = [...found].sort(([a, x], [b, y]) => {
    const left = a + ',' + x;
    const right = b + ',' + y;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const [where, description] of entries) {
    lines.push(where + ' | ' + description);
    if (!ORIGINS.has(where) && !/receipt/i.test(description))
      failures.push({
        file: where,
        rule: 'hash-origin-receipt',
        message:
          'the description does not say which receipt the hash comes from: "' + description + '"'
      });
  }
  lines.push(
    '',
    '# other parameters and fields whose value comes from an earlier call (' + requiredFile + ')'
  );
  for (const r of required) {
    const description = all.get(r.where);
    if (description === undefined) {
      failures.push({
        file: requiredFile,
        rule: 'origin-required-stale',
        message: r.where + ': named in ' + requiredFile + ' and not in the reference'
      });
      continue;
    }
    lines.push(r.where + ' | ' + description);
    if (!description.includes(r.mustName))
      failures.push({
        file: r.where,
        rule: 'origin-required',
        message:
          'the description does not name "' +
          r.mustName +
          '", where its value comes from: "' +
          description +
          '"'
      });
  }
  return { failures, lines, hashCount: found.size, mustNameReceipt: found.size - ORIGINS.size };
};
