// The text scans of a built page. Each is one named rule, so a failure says which rule it
// broke and a test can run one rule on its own.
//
// Its length is the rule table: one entry per rule, with the word lists it scans for.
import type { FencedBlock } from '../../lib/markdown.ts';
import type { Failure } from '../../lib/report.ts';

import { TICK } from '../../lib/markdown.ts';
import { RERUN_EXAMPLES, SEND_NOTE, sendsAndWaits } from '../send-note.ts';

// A block whose title is a file of examples/, with the file's name below examples/.
export type ExampleBlock = { block: FencedBlock; file: string };

// A page as the rules read it. text is the page with its snippet imports expanded; prose is
// that text without its titled-fence blocks; scanText is prose followed by every comment
// line of the page, with each line break and the comment marker after it read as one space.
export type BuiltPageView = {
  file: string;
  text: string;
  prose: string;
  scanText: string;
  examples: readonly ExampleBlock[];
};

// What the rules know besides the page.
export type BuiltPageFacts = {
  // Names the reference hides that a page may not print.
  hiddenNames: ReadonlySet<string>;
  // Names that something visible has, on the reference pages and on the error pages.
  visibleNames: { reference: ReadonlySet<string>; errors: ReadonlySet<string> };
  // Example files that may be longer than MAX_EXAMPLE_LINES.
  longExamplesAllowed: ReadonlySet<string>;
};

export type BuiltPageRule = {
  id: string;
  check: (input: { page: BuiltPageView; facts: BuiltPageFacts }) => Failure[];
};

export const MAX_EXAMPLE_LINES = 60;

// A page may quote, between double quotes, the sentence the Plasma status messages end with.
// The check reads it from the source, so the quote cannot drift from what is thrown.
export const QUOTED_MESSAGE = 'Pass the transaction confirmWithdraw returned for this burn.';

// Sentences that told the reader a status read cannot reject for a reverted transaction,
// or sent the reader of a reverted deposit or burn to check a hash that is right.
const STALE_SENTENCES: readonly string[] = [
  'a transaction that does not exist, or a failure of your library',
  'Check that the hash is the burn transaction on Polygon and that',
  'Check that you passed the hash of the deposit transaction',
  '(a PoS burn passed by mistake)',
  // a library, wallet or node error is rethrown unchanged, not wrapped
  'A failure rejects with',
  'failures reject with',
  // true only for a second confirm sent while the first is pending
  'reverts and costs its gas',
  // not true of the Plasma exit methods
  'a read uses only',
  'method uses only',
  // what the reader meets is a failed gas estimate, or a revert only while the first is pending
  'already exists reverts'
];

// Text about what was read, compared or checked when a page was written is not text for a
// reader. Looked for in prose and in the comments of examples.
const AUTHOR_NOTES =
  /\b(as its source reads|what the source says|was not (compared|checked|verified)|were not (compared|checked|verified)|not compared with|we (checked|verified|read|compared)|the authors?\b|has not been (verified|checked)|unverified|not re-verified)\b/i;

// No page tells the reader to keep or pass the hash a write call returned: after a re-send
// with higher fees that hash is never mined. The rule is on TxResult: use transactionHash of
// the receipt confirmed() resolves with.
const HASH_PHRASES: readonly (readonly [RegExp, string])[] = [
  [
    new RegExp('hash' + TICK + '?, which (you pass|every later)', 'i'),
    'says to pass the hash a write returned'
  ],
  [
    new RegExp(TICK + 'hash' + TICK + ' of what', 'i'),
    'says to use the hash of what a call returned'
  ],
  [
    new RegExp(
      '(transaction|hash) ' +
        TICK +
        '?(startWithdraw|confirmWithdraw|completeWithdraw|deposit|exit|approve|processExits)\\w*' +
        TICK +
        '? returned',
      'i'
    ),
    'says to use the transaction a call returned'
  ],
  [
    new RegExp(
      '\\(from ' + TICK + '?(startWithdraw|deposit|confirmWithdraw)\\w*' + TICK + '?\\)',
      'i'
    ),
    'names a call as the origin of a hash without the receipt'
  ],
  [
    new RegExp(
      'transaction that ' + TICK + '?\\w+' + TICK + '?( or ' + TICK + '?\\w+' + TICK + '?)? sent',
      'i'
    ),
    'names the transaction a call sent as the origin of a hash'
  ],
  [/(keep|save|store) the returned (transaction )?hash/i, 'says to keep the returned hash']
];

// The text directly above a block that the rerun rules read.
const ABOVE_LENGTH = 2600;

const fail = ({
  page,
  rule,
  message
}: {
  page: BuiltPageView;
  rule: string;
  message: string;
}): Failure => ({ file: page.file, rule, message });

const textAbove = ({ page, block }: { page: BuiltPageView; block: FencedBlock }): string =>
  page.text.slice(Math.max(0, block.index - ABOVE_LENGTH), block.index).replace(/\s+/g, ' ');

// The example blocks of a page that are made to be run again.
const rerunBlocks = (page: BuiltPageView): ExampleBlock[] =>
  page.examples.filter((example) => RERUN_EXAMPLES.has(example.file));

// A comment line left behind by an edit: a line of a comment that begins a sentence (it is
// the first line of its comment, or the line before it ends a sentence) yet starts with a
// lower-case word that is not a name used in the file's code. "// instead." after
// "// ...in its database instead." is the case this was written for.
export const commentFragments = (code: string): string[] => {
  const lines = code.split('\n');
  const codeText = lines
    .map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/\/\/.*$/, '')))
    .join('\n');
  const out: string[] = [];
  // The text of the previous line when it is a comment line.
  let previous: string | undefined;
  for (const line of lines) {
    const body = /^\s*\/\/ ?(.*)$/.exec(line)?.[1]?.trim();
    if (body === undefined || body === '') {
      previous = undefined;
      continue;
    }
    const startsSentence = previous === undefined || /[.!?]$/.test(previous);
    const first = /^[a-z][\w$]*/.exec(body)?.[0];
    if (
      startsSentence &&
      first !== undefined &&
      !new RegExp('\\b' + first.replace(/[$\\]/g, '\\$&') + '\\b').test(codeText)
    )
      out.push(body);
    previous = body;
  }
  return out;
};

export const builtPageRules: readonly BuiltPageRule[] = [
  {
    // A page holds one of the sentences that left out a reverted transaction, or names
    // LogNotFoundInReceiptError or StateSyncedEventNotFoundError in its prose without the
    // word "reverted".
    id: 'stale-sentence',
    check: ({ page }) => {
      const failures: Failure[] = [];
      const flat = page.prose.replace(/\s+/g, ' ');
      for (const s of STALE_SENTENCES)
        if (flat.includes(s) || page.scanText.includes(s))
          failures.push(
            fail({
              page,
              rule: 'stale-sentence',
              message: 'holds a sentence the scans refuse (see STALE_SENTENCES): "' + s + '"'
            })
          );
      if (
        /LogNotFoundInReceiptError|StateSyncedEventNotFoundError/.test(flat) &&
        !/reverted/.test(flat)
      )
        failures.push(
          fail({
            page,
            rule: 'stale-sentence',
            message:
              'names LogNotFoundInReceiptError or StateSyncedEventNotFoundError and does not say that a reverted transaction raises it'
          })
        );
      return failures;
    }
  },
  {
    id: 'author-note',
    check: ({ page }) => {
      const note = AUTHOR_NOTES.exec(page.scanText);
      return note
        ? [
            fail({
              page,
              rule: 'author-note',
              message:
                'holds a note about what was read or checked, which is not reader text: "' +
                note[0] +
                '"'
            })
          ]
        : [];
    }
  },
  {
    // Checked in prose and in the comments of examples. The one sentence a page may quote
    // between double quotes is let through.
    id: 'hash-phrase',
    check: ({ page }) => {
      const text = page.scanText.replaceAll('"' + QUOTED_MESSAGE + '"', '');
      const failures: Failure[] = [];
      for (const [re, why] of HASH_PHRASES) {
        const m = re.exec(text);
        if (m)
          failures.push(
            fail({ page, rule: 'hash-phrase', message: why + ': "' + m[0].slice(0, 90) + '"' })
          );
      }
      return failures;
    }
  },
  {
    id: 'comment-fragment',
    check: ({ page }) =>
      page.examples.flatMap(({ block }) =>
        commentFragments(block.code).map((f) =>
          fail({
            page,
            rule: 'comment-fragment',
            message:
              (block.title ?? '') +
              ' has a comment line that starts no sentence and continues none: "' +
              f +
              '"'
          })
        )
      )
  },
  {
    id: 'long-example',
    check: ({ page, facts }) =>
      page.examples.flatMap(({ block, file }) => {
        const lines = block.code.split('\n').length;
        return lines > MAX_EXAMPLE_LINES && !facts.longExamplesAllowed.has(file)
          ? [
              fail({
                page,
                rule: 'long-example',
                message:
                  (block.title ?? '') +
                  ' is ' +
                  lines +
                  ' lines long and has no reason in maticjs/checks/long-examples-allowed.json'
              })
            ]
          : [];
      })
  },
  {
    // A page names, in inline code or as link text, a symbol the reference hides. A name
    // that something visible on that kind of page also has is let through.
    id: 'hidden-name',
    check: ({ page, facts }) => {
      const visible = page.file.includes('/errors')
        ? facts.visibleNames.errors
        : facts.visibleNames.reference;
      const failures: Failure[] = [];
      for (const m of page.prose.matchAll(
        new RegExp(TICK + '([^' + TICK + '\\n]+)' + TICK + '|\\[([^\\]\\n]+)\\]\\(', 'g')
      )) {
        for (const word of (m[1] ?? m[2] ?? '').match(/[A-Za-z_$][\w$]*/g) ?? []) {
          if (facts.hiddenNames.has(word) && !visible.has(word))
            failures.push(
              fail({
                page,
                rule: 'hidden-name',
                message: 'names ' + word + ', which the reference hides'
              })
            );
        }
      }
      return failures;
    }
  },
  {
    // A raw documentation tag outside a code block was not resolved by the renderer.
    id: 'raw-tag',
    check: ({ page }) => {
      const tag = /.{0,40}(\{@|@includeCode).{0,60}/.exec(page.prose);
      return tag
        ? [
            fail({
              page,
              rule: 'raw-tag',
              message: 'a raw documentation tag is shown: ' + tag[0]
            })
          ]
        : [];
    }
  },
  {
    // An escape inside inline code is printed as it is: the backslash would show on the page.
    id: 'escape-in-code',
    check: ({ page }) => {
      const span = new RegExp(TICK + '[^' + TICK + ']*\\\\[{}<>][^' + TICK + ']*' + TICK).exec(
        page.prose.replace(/\n[ \t]*\n/g, '\n\n')
      );
      return span && !/\n\s*\n/.test(span[0])
        ? [
            fail({
              page,
              rule: 'escape-in-code',
              message:
                'a backslash escape inside inline code: ' +
                span[0].replace(/\s+/g, ' ').slice(0, 100)
            })
          ]
        : [];
    }
  },
  {
    // Every id written into the page is unique on it.
    id: 'duplicate-id',
    check: ({ page }) => {
      const idCount = new Map<string, number>();
      for (const m of page.text.matchAll(/ id=\{"([^"]+)"\}/g)) {
        const id = m[1] ?? '';
        idCount.set(id, (idCount.get(id) ?? 0) + 1);
      }
      const dup = [...idCount].filter(([, c]) => c > 1).map(([id]) => id);
      return dup.length > 0
        ? [
            fail({
              page,
              rule: 'duplicate-id',
              message: 'ids used more than once: ' + dup.slice(0, 6).join(', ')
            })
          ]
        : [];
    }
  },
  {
    // An example that sends, waits and keeps no record is followed at once by the send note.
    id: 'send-note-missing',
    check: ({ page }) =>
      page.examples.flatMap(({ block, file }) => {
        const after = page.text.slice(block.index + block.all.length).replace(/^\s+/, '');
        return sendsAndWaits({ file, text: block.code }) && !after.startsWith(SEND_NOTE)
          ? [
              fail({
                page,
                rule: 'send-note-missing',
                message:
                  (block.title ?? '') +
                  ' sends and keeps no record, and is not followed by the note of maticjs/send-note.ts'
              })
            ]
          : [];
      })
  },
  {
    // The note says the example prints the hash as soon as the transaction is sent, so an
    // example that waits on x.confirmed() prints x.hash earlier in its code.
    id: 'hash-not-printed',
    check: ({ page }) =>
      page.examples.flatMap(({ block, file }) => {
        if (!sendsAndWaits({ file, text: block.code })) return [];
        const codeOnly = block.code
          .split('\n')
          .map((l) => (/^\s*\/\//.test(l) ? '' : l))
          .join('\n');
        const failures: Failure[] = [];
        for (const w of codeOnly.matchAll(/\b(\w+)\.confirmed\(\)/g)) {
          const name = w[1] ?? '';
          if (
            !new RegExp('console\\.(log|error)\\([^\\n]*\\b' + name + '\\.hash\\b').test(
              codeOnly.slice(0, w.index)
            )
          )
            failures.push(
              fail({
                page,
                rule: 'hash-not-printed',
                message:
                  (block.title ?? '') +
                  ' waits on ' +
                  name +
                  '.confirmed() without printing ' +
                  name +
                  '.hash first'
              })
            );
        }
        return failures;
      })
  },
  {
    // An example made to be run again has, directly above it, a text that says on which
    // chain and before which step it reads the account's transaction count.
    id: 'transaction-count',
    check: ({ page }) =>
      rerunBlocks(page).flatMap(({ block }) =>
        /reads the account's transaction count on (Ethereum|Polygon)/.test(
          textAbove({ page, block })
        )
          ? []
          : [
              fail({
                page,
                rule: 'transaction-count',
                message:
                  (block.title ?? '') +
                  ' has a pending-transaction check, and the text above it does not say on which chain and before which step it reads the count'
              })
            ]
      )
  },
  {
    // An example made to be run again has, directly above it, a text that says what to do
    // when the pending transaction is never mined, and that a run started while the earlier
    // transaction is pending can send a second one.
    id: 'rerun-text-missing',
    check: ({ page }) =>
      rerunBlocks(page).flatMap(({ block }) => {
        const above = textAbove({ page, block });
        const failures: Failure[] = [];
        if (!/never mined/.test(above))
          failures.push(
            fail({
              page,
              rule: 'rerun-text-missing',
              message:
                (block.title ?? '') +
                ' has a pending-transaction check, and the text above it does not say what to do when the pending transaction is never mined'
            })
          );
        if (
          !/pending[^.]*\bsend a second\b|pending[^.]*\bsends a second\b|second (confirm|one|exit|replay)[^.]*pending/.test(
            above
          ) ||
          !/pending/.test(above)
        )
          failures.push(
            fail({
              page,
              rule: 'rerun-text-missing',
              message:
                (block.title ?? '') +
                ' is made to be run again, and the text above it does not say that a run started while the earlier transaction is pending can send a second one'
            })
          );
        return failures;
      })
  },
  {
    // A rejection means "nothing was sent" only as a wallet's answer to the only send
    // request. Any sentence of prose or of an example comment that has both "reject" and
    // "nothing was/is sent" must carry that condition.
    id: 'only-send-request',
    check: ({ page }) => {
      const sentences = page.scanText.split(/(?<=[.!?|])\s+/);
      const failures: Failure[] = [];
      for (let i = 0; i < sentences.length; i += 1) {
        // Two sentences at a time: "The user rejected the request. Nothing was sent."
        // A sentence that ends a table cell is read alone.
        const current = sentences[i] ?? '';
        const sentence = /\|$/.test(current) ? current : current + ' ' + (sentences[i + 1] ?? '');
        if (
          /reject/i.test(sentence) &&
          /nothing (was|is) sent/i.test(sentence) &&
          !/only send request/.test(sentence) &&
          !/checkpoint/i.test(sentence)
        )
          failures.push(
            fail({
              page,
              rule: 'only-send-request',
              message:
                'says a rejection means nothing was sent, without "the only send request": "' +
                sentence.slice(0, 110) +
                '"'
            })
          );
      }
      return failures;
    }
  }
];
