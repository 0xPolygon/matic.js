// Every sentence a reader can see that says which error a call gives is compared with what
// the code throws (the table of error-table.ts).
//
// A sentence is checked when it has a word of giving an error (reject, refuse, throw, fail,
// raise, report, "errors with", "error is") and names an SDK error class. Where they are read:
//   a. the description of every method and function (against its own wrapper);
//   b. every built page: its prose and the comments of its code blocks, snippets expanded.
//      That is every description of a method, field, type and config as the reader gets it,
//      and the hand-written Start, Overview and Errors pages;
//   c. the comments of every file of examples/.
// The rule:
//   - in a, an operation error named must be the method's wrapper;
//   - everywhere, a condition error named must be shown as a cause: the sentence says "cause"
//     or "caused by". The one other way is a function that the table shows throwing it
//     unwrapped, when the sentence or the page names that function.
// Not checked: the class comments of src/errors.ts and the error pages and catalog rows
// generated from them, which describe the error itself ("Raised by ..."). The documentation
// comments that are not a method's are read where a reader sees them, on the built pages: the
// source holds many more, on internal functions that do throw a condition error as it is, one
// level below the public method that wraps it.
import type { Failure } from '../../lib/report.ts';
import type { ErrorTable } from './error-table.ts';

import { TICK } from '../../lib/markdown.ts';

const VERB = /\b(reject\w*|refus\w*|throw\w*|fail\w*|rais\w*|report\w*|errors? with|error is)\b/i;
const SHOWN_AS_CAUSE = /\bcause[ds]?\b|caused by/;

// A sentence also ends at a colon and at a table cell border, so "Rejects with: X | Y" is
// read as separate claims.
const sentencesOf = (text: string): string[] => text.replace(/\s+/g, ' ').split(/(?<=[.;:|])\s+/);
const namesIn = (s: string): string[] => [
  ...new Set([...s.matchAll(/\b([A-Z]\w+Error)\b/g)].map((m) => m[1] ?? ''))
];

// A text a reader sees. where names it in a failure; hint is the page or example file, whose
// last path segment may be the function the page is about.
export type TextToCheck = { where: string; text: string; hint: string };

// a: an operation error named in a method's description must be the one it throws.
const checkDescriptions = (table: ErrorTable): Failure[] => {
  const failures: Failure[] = [];
  for (const { file, name, doc, wrapper } of table.methods) {
    if (doc.trim() === '' || wrapper === undefined || !table.operations.has(wrapper)) continue;
    for (const sentence of sentencesOf(doc)) {
      if (!VERB.test(sentence)) continue;
      for (const n of namesIn(sentence)) {
        if (table.operations.has(n) && n !== wrapper && !/cause|inside/.test(sentence))
          failures.push({
            file: 'src/' + file,
            rule: 'operation-error-named',
            message:
              name +
              ': the description names ' +
              n +
              ', and the method throws ' +
              wrapper +
              ': "' +
              sentence.trim().slice(0, 120) +
              '"'
          });
      }
    }
  }
  return failures;
};

// The rule for a condition error, on one text. Returns the failures and how many sentences
// that name a condition error were read.
const checkText = ({
  table,
  item
}: {
  table: ErrorTable;
  item: TextToCheck;
}): { failures: Failure[]; read: number } => {
  const failures: Failure[] = [];
  let read = 0;
  for (const sentence of sentencesOf(item.text)) {
    if (!VERB.test(sentence)) continue;
    const named = namesIn(sentence).filter((n) => table.conditions.has(n));
    if (named.length === 0) continue;
    read += 1;
    if (SHOWN_AS_CAUSE.test(sentence)) continue;
    for (const n of named) {
      // A function that throws it unwrapped, named in the sentence as code or as a call, or
      // the page's own symbol.
      const free = (table.unwrapped.get(n) ?? []).some(
        (fn) =>
          sentence.includes(TICK + fn + TICK) ||
          sentence.includes(fn + '(') ||
          item.hint.split('/').pop() === fn
      );
      if (!free)
        failures.push({
          file: item.where,
          rule: 'condition-error-as-cause',
          message:
            'names ' +
            n +
            ' as what a call gives, and does not show it as the cause of the operation error: "' +
            sentence.trim().slice(0, 130) +
            '"'
        });
    }
  }
  return { failures, read };
};

export const checkErrorSentences = ({
  table,
  texts
}: {
  table: ErrorTable;
  texts: readonly TextToCheck[];
}): { failures: Failure[]; sentencesRead: number } => {
  const failures = checkDescriptions(table);
  let sentencesRead = 0;
  for (const item of texts) {
    const result = checkText({ table, item });
    failures.push(...result.failures);
    sentencesRead += result.read;
  }
  return { failures, sentencesRead };
};
