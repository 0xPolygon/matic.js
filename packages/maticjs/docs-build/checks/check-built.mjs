#!/usr/bin/env node
// Build step: compiles every code block of every built page exactly as the page holds it.
//
// Usage: node checks/check-built.mjs <siteDir> <packageDir> <tsc> <reference typedoc.json> <full typedoc.json>
//
// It reads every .mdx page under <siteDir>/tools (a page's snippet imports are read in
// place of the import), takes every fenced code block, and fails (exit 1) when:
//  - a block titled examples/<file> differs from that file of the package;
//  - a block that is a program (it has a file title or an import) does not compile on its
//    own against the package source;
//  - a block of TypeScript with no file title and no import is not a signature;
//  - a page has a backslash escape inside inline code, or the same id on two fields;
//  - a page or an example comment tells the reader to keep or pass the hash a write
//    returned, instead of the receipt's transactionHash (see hashPhrases). One sentence
//    is let through when a page quotes it between double quotes: the closing sentence of
//    the messages src/plasma/withdraw-status.ts throws (see quotedMessage);
//  - an example has a comment line left behind by an edit (see commentFragments);
//  - a page names, in inline code or as link text, a symbol the reference hides;
//  - a page holds a raw documentation tag ("{@" or "@includeCode") outside a code block;
//  - a page holds one of the sentences that left out a reverted transaction (see
//    staleSentences), or names LogNotFoundInReceiptError or StateSyncedEventNotFoundError
//    in its prose without the word "reverted";
//  - an example that sends, waits and keeps no record is not followed at once by the note
//    of docs-build/send-note.mjs, or waits on a result (x.confirmed()) whose hash it
//    has not printed first (console.log or console.error with x.hash, earlier in the
//    file): the note says the example prints the hash as soon as the transaction is sent;
//  - an example that is made to be run again (see RERUN_EXAMPLES in send-note.mjs) is
//    shown without a text directly above it that says a run started while the earlier
//    transaction is pending can send a second one;
//  - an example file shown on a page is longer than 60 lines and is not listed, with its
//    reason, in checks/long-examples-allowed.json.
// check-served.mjs makes the same checks, and more, on the pages a running preview serves.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { RERUN_EXAMPLES, SEND_NOTE, sendsAndWaits } from '../send-note.mjs';

const [, , siteDir, pkg, tsc] = process.argv;
const TICK = String.fromCharCode(96);
const FENCE = TICK.repeat(3);
const work = path.join(pkg, '.as-built');
const failures = [];
const programs = new Map();
let pages = 0;
let blocks = 0;

const read = (file) => fs.readFileSync(file, 'utf8');
function expand(src) {
  // import X from '/snippets/...mdx'  +  <X />   ->   the snippet's text
  const imports = new Map();
  for (const m of src.matchAll(/^import (\w+) from '(\/snippets\/[^']+\.mdx)';?$/gm))
    imports.set(m[1], path.join(siteDir, m[2]));
  let out = src.replace(/^import \w+ from '\/snippets\/[^']+\.mdx';?$/gm, '');
  for (const [name, file] of imports)
    out = out.replace(new RegExp('<' + name + ' */>', 'g'), () => read(file));
  return out;
}
// Names the reference hides: declarations and members whose comment carries @hidden in the
// package source. A page must not name one in inline code or as link text, because a
// reader who looks for it finds no page. Short names (under 6 characters) are common
// words and are not checked. checks/hidden-names-allowed.json lists the names a page may
// still print, each with its reason.
const hiddenAllowed = new Map(
  JSON.parse(
    read(path.join(path.dirname(new URL(import.meta.url).pathname), 'hidden-names-allowed.json'))
  ).map((e) => [e.name, e.reason])
);
const hiddenNames = new Set();
for (const f of fs.readdirSync(path.join(pkg, 'src'), { recursive: true }).map(String)) {
  if (!f.endsWith('.ts') || f.startsWith('abi' + path.sep)) continue;
  const text = read(path.join(pkg, 'src', f));
  for (const m of text.matchAll(
    /\/\*\*(?:(?!\*\/)[\s\S])*?@hidden(?:(?!\*\/)[\s\S])*?\*\/\s*\n\s*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:readonly\s+)?(?:static\s+)?(?:async\s+)?(?:(?:class|interface|type|const|function|enum)\s+)?([A-Za-z_$][\w$]*)/g
  )) {
    if (m[1].length >= 6 && !hiddenAllowed.has(m[1])) hiddenNames.add(m[1]);
  }
}
// A hidden member can share its name with a visible one (another class's member, or a
// field of an error's info). A name is checked on a page only when nothing visible on that
// kind of page has it: the reference pages are judged against the reference's own symbols,
// the error pages against the symbols of the full build they are generated from.
const namesIn = (file) => {
  const out = new Set();
  if (file)
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (typeof n.name === 'string' && n.variant) out.add(n.name);
      Object.values(n).forEach(walk);
    })(JSON.parse(read(file)));
  return out;
};
const visibleInReference = namesIn(process.argv[5]);
const visibleInErrors = new Set([...visibleInReference, ...namesIn(process.argv[6])]);
// A comment line left behind by an edit: a line of a comment that begins a sentence (it is
// the first line of its comment, or the line before it ends a sentence) yet starts with a
// lower-case word that is not a name used in the file's code. "// instead." after
// "// ...in its database instead." is the case this was written for.
function commentFragments(code) {
  const lines = code.split('\n');
  const codeText = lines
    .map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/\/\/.*$/, '')))
    .join('\n');
  const out = [];
  let previous = null; // text of the previous line when it is a comment line
  for (const line of lines) {
    const m = /^\s*\/\/ ?(.*)$/.exec(line);
    if (!m || m[1].trim() === '') {
      previous = null;
      continue;
    }
    const body = m[1].trim();
    const startsSentence = previous === null || /[.!?]$/.test(previous);
    const first = /^[a-z][\w$]*/.exec(body)?.[0];
    if (
      startsSentence &&
      first &&
      !new RegExp('\\b' + first.replace(/\$/g, '\\$') + '\\b').test(codeText)
    )
      out.push(body);
    previous = body;
  }
  return out;
}
// Sentences that told the reader a status read cannot reject for a reverted transaction,
// or sent the reader of a reverted deposit or burn to check a hash that is right.
const staleSentences = [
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
const authorNotes =
  /\b(as its source reads|what the source says|was not (compared|checked|verified)|were not (compared|checked|verified)|not compared with|we (checked|verified|read|compared)|the authors?\b|has not been (verified|checked)|unverified|not re-verified)\b/i;
const MAX_EXAMPLE_LINES = 60;
const longAllowed = new Map(
  JSON.parse(
    read(path.join(path.dirname(new URL(import.meta.url).pathname), 'long-examples-allowed.json'))
  ).map((e) => [e.file, e.reason])
);
const exampleLines = new Map();
const hashPhrases = [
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
// A page may quote, between double quotes, the sentence the Plasma status messages end
// with. It is read from the source, so the quote cannot drift from what is thrown.
const quotedMessage = 'Pass the transaction confirmWithdraw returned for this burn.';
if (!read(path.join(pkg, 'src/plasma/withdraw-status.ts')).includes(quotedMessage))
  failures.push(
    'checks/check-built.mjs: quotedMessage is not a sentence of src/plasma/withdraw-status.ts'
  );
const files = fs
  .readdirSync(path.join(siteDir, 'tools'), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.mdx'));
for (const rel of files.sort()) {
  pages += 1;
  const page = 'tools/' + rel.replace(/\.mdx$/, '');
  const src = expand(read(path.join(siteDir, 'tools', rel)));
  const re = new RegExp(
    '^( *)' + FENCE + '(\\w*)(?: +(\\S+))?\\n([\\s\\S]*?)\\n\\1' + FENCE + ' *$',
    'gm'
  );
  let prose = src;
  for (const m of src.matchAll(re)) {
    const [all, indent, language, title, raw] = m;
    prose = prose.replace(all, '');
    blocks += 1;
    const code = raw
      .split('\n')
      .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l))
      .join('\n')
      .trim();
    if (title) {
      const file = /^examples\/(.+\.ts)$/.exec(title)?.[1];
      if (!file || !fs.existsSync(path.join(pkg, 'examples', file))) {
        failures.push(
          page + ': a block is titled "' + title + '", which is not a file of examples/'
        );
        continue;
      }
      if (read(path.join(pkg, 'examples', file)).trim() !== code)
        failures.push(page + ': the block titled ' + title + ' differs from the file');
      programs.set(code, { title, page });
      exampleLines.set(file, code.split('\n').length);
      if (code.split('\n').length > MAX_EXAMPLE_LINES && !longAllowed.has(file))
        failures.push(
          page +
            ': ' +
            title +
            ' is ' +
            code.split('\n').length +
            ' lines long and has no reason in checks/long-examples-allowed.json'
        );
      const after = src.slice(m.index + all.length).replace(/^\s+/, '');
      if (sendsAndWaits(file, code) && !after.startsWith(SEND_NOTE))
        failures.push(
          page +
            ': ' +
            title +
            ' sends and keeps no record, and is not followed by the note of send-note.mjs'
        );
      if (RERUN_EXAMPLES.has(file)) {
        const above = src.slice(Math.max(0, m.index - 2600), m.index).replace(/\s+/g, ' ');
        if (!/reads the account's transaction count on (Ethereum|Polygon)/.test(above))
          failures.push(
            page +
              ': ' +
              title +
              ' has a pending-transaction check, and the text above it does not say on which chain and before which step it reads the count'
          );
        if (!/never mined/.test(above))
          failures.push(
            page +
              ': ' +
              title +
              ' has a pending-transaction check, and the text above it does not say what to do when the pending transaction is never mined'
          );
        if (
          !/pending[^.]*\bsend a second\b|pending[^.]*\bsends a second\b|second (confirm|one|exit|replay)[^.]*pending/.test(
            above
          ) ||
          !/pending/.test(above)
        )
          failures.push(
            page +
              ': ' +
              title +
              ' is made to be run again, and the text above it does not say that a run started while the earlier transaction is pending can send a second one'
          );
      }
      if (sendsAndWaits(file, code)) {
        const codeOnly = code
          .split('\n')
          .map((l) => (/^\s*\/\//.test(l) ? '' : l))
          .join('\n');
        for (const w of codeOnly.matchAll(/\b(\w+)\.confirmed\(\)/g)) {
          if (
            !new RegExp('console\\.(log|error)\\([^\\n]*\\b' + w[1] + '\\.hash\\b').test(
              codeOnly.slice(0, w.index)
            )
          )
            failures.push(
              page +
                ': ' +
                title +
                ' waits on ' +
                w[1] +
                '.confirmed() without printing ' +
                w[1] +
                '.hash first'
            );
        }
      }
      for (const f of commentFragments(code))
        failures.push(
          page +
            ': ' +
            title +
            ' has a comment line that starts no sentence and continues none: "' +
            f +
            '"'
        );
    } else if (language === 'json') {
      try {
        JSON.parse(code);
      } catch (e) {
        failures.push(page + ': a JSON sample does not parse: ' + e.message);
      }
    } else if (/^import\s/m.test(code)) {
      programs.set(code, { page });
    } else if (['ts', 'typescript', 'js', 'javascript'].includes(language)) {
      if (/\b(await|const|let|import)\b/.test(code))
        failures.push(
          page + ': a code block with no file title is not a signature: ' + code.slice(0, 70)
        );
    } else if (language !== 'diff' && language !== '')
      failures.push(page + ': a code block in the language "' + language + '" is not checked');
  }
  const tag = /.{0,40}(\{@|@includeCode).{0,60}/.exec(prose);
  // No page tells the reader to keep or pass the hash a write call returned: after a
  // re-send with higher fees that hash is never mined. The rule is on TxResult: use
  // transactionHash of the receipt confirmed() resolves with. Checked in prose and in the
  // comments of examples.
  const commentsAndProse =
    prose + '\n' + [...src.matchAll(/^\s*\/\/.*$/gm)].map((m) => m[0]).join('\n');
  for (const [re, why] of hashPhrases) {
    const m = re.exec(
      commentsAndProse
        .replace(/\s*\n\s*(\/\/|\*)?\s*/g, ' ')
        .replaceAll('"' + quotedMessage + '"', '')
    );
    if (m) failures.push(page + ': ' + why + ': "' + m[0].slice(0, 90) + '"');
  }
  const flat = prose.replace(/\s+/g, ' ');
  const note = authorNotes.exec(commentsAndProse.replace(/\s*\n\s*(\/\/|\*)?\s*/g, ' '));
  if (note)
    failures.push(
      page +
        ': holds a note about what was read or checked, which is not reader text: "' +
        note[0] +
        '"'
    );
  for (const s of staleSentences)
    if (flat.includes(s) || commentsAndProse.replace(/\s*\n\s*(\/\/|\*)?\s*/g, ' ').includes(s))
      failures.push(page + ': holds a sentence the scans refuse (see staleSentences): "' + s + '"');
  if (
    /LogNotFoundInReceiptError|StateSyncedEventNotFoundError/.test(flat) &&
    !/reverted/.test(flat)
  )
    failures.push(
      page +
        ': names LogNotFoundInReceiptError or StateSyncedEventNotFoundError and does not say that a reverted transaction raises it'
    );
  // A rejection means "nothing was sent" only as a wallet's answer to the only send
  // request. Any sentence of prose or of an example comment that has both "reject" and
  // "nothing was/is sent" must carry that condition.
  const sentences = commentsAndProse.replace(/\s*\n\s*(\/\/|\*)?\s*/g, ' ').split(/(?<=[.!?|])\s+/);
  for (let i = 0; i < sentences.length; i += 1) {
    // two sentences at a time: "The user rejected the request. Nothing was sent."
    // (a sentence that ends a table cell is read alone)
    const sentence = /\|$/.test(sentences[i])
      ? sentences[i]
      : sentences[i] + ' ' + (sentences[i + 1] ?? '');
    if (
      /reject/i.test(sentence) &&
      /nothing (was|is) sent/i.test(sentence) &&
      !/only send request/.test(sentence) &&
      !/checkpoint/i.test(sentence)
    )
      failures.push(
        page +
          ': says a rejection means nothing was sent, without "the only send request": "' +
          sentence.slice(0, 110) +
          '"'
      );
  }
  // No page names a symbol the reference hides.
  for (const m of prose.matchAll(
    new RegExp(TICK + '([^' + TICK + '\\n]+)' + TICK + '|\\[([^\\]\\n]+)\\]\\(', 'g')
  )) {
    for (const word of (m[1] ?? m[2]).match(/[A-Za-z_$][\w$]*/g) ?? []) {
      const visible = page.includes('/errors') ? visibleInErrors : visibleInReference;
      if (hiddenNames.has(word) && !visible.has(word))
        failures.push(page + ': names ' + word + ', which the reference hides');
    }
  }
  // An escape inside inline code is printed as it is: the backslash would show on the page.
  const span = new RegExp(TICK + '[^' + TICK + ']*\\\\[{}<>][^' + TICK + ']*' + TICK).exec(
    prose.replace(/\n[ \t]*\n/g, '\n\n')
  );
  if (span && !/\n\s*\n/.test(span[0]))
    failures.push(
      page +
        ': a backslash escape inside inline code: ' +
        span[0].replace(/\s+/g, ' ').slice(0, 100)
    );
  // Every id written into the page is unique on it.
  const idCount = new Map();
  for (const m of src.matchAll(/ id=\{"([^"]+)"\}/g))
    idCount.set(m[1], (idCount.get(m[1]) ?? 0) + 1);
  const dup = [...idCount].filter(([, c]) => c > 1).map(([id]) => id);
  if (dup.length > 0)
    failures.push(page + ': ids used more than once: ' + dup.slice(0, 6).join(', '));
  if (tag) failures.push(page + ': a raw documentation tag is shown: ' + tag[0]);
}

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(path.join(work, 'v5'), { recursive: true });
const paths = (up) => ({
  '@polygonlabs/maticjs': [up + 'src/index.ts'],
  '@polygonlabs/maticjs/viem': [up + 'src/adapters/viem.ts'],
  '@polygonlabs/maticjs/ethers-v6': [up + 'src/adapters/ethers-v6.ts'],
  '@polygonlabs/maticjs/ethers-v5': [up + 'src/adapters/ethers-v5.ts'],
  '@polygonlabs/maticjs/plasma': [up + 'src/plasma/index.ts'],
  '@polygonlabs/maticjs/staking': [up + 'src/staking/index.ts']
});
fs.writeFileSync(
  path.join(work, 'tsconfig.json'),
  JSON.stringify({
    extends: '../tsconfig.json',
    compilerOptions: { noEmit: true, baseUrl: '.', paths: paths('../') },
    include: ['*.ts']
  })
);
fs.writeFileSync(
  path.join(work, 'v5/tsconfig.json'),
  JSON.stringify({
    extends: '../../tsconfig.json',
    compilerOptions: {
      noEmit: true,
      baseUrl: '.',
      paths: { ...paths('../../'), ethers: ['../../node_modules/ethers-v5/lib/index.d.ts'] }
    },
    include: ['*.ts']
  })
);
const index = new Map();
let n = 0;
for (const [code, p] of programs) {
  n += 1;
  const file =
    (code.includes("'@polygonlabs/maticjs/ethers-v5'") ? 'v5/' : '') +
    'block-' +
    String(n).padStart(3, '0') +
    '.ts';
  fs.writeFileSync(path.join(work, file), code + '\n');
  index.set(file, p);
}
let output = '';
for (const project of ['tsconfig.json', 'v5/tsconfig.json']) {
  try {
    execFileSync(tsc, ['-p', path.join(work, project)], { encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    output += (e.stdout ?? '') + (e.stderr ?? '');
  }
}
fs.rmSync(work, { recursive: true, force: true });
for (const line of output.split('\n').filter((l) => /error TS/.test(l))) {
  const file = /(v5\/)?block-\d+\.ts/.exec(line)?.[0];
  const p = index.get(file);
  failures.push(
    'compile: ' +
      line.replace(/^.*\.as-built\//, '') +
      (p ? '   [' + (p.title ?? 'untitled block') + ' on ' + p.page + ']' : '')
  );
}
console.log(
  'example files shown, by length: ' +
    [...exampleLines]
      .sort((a, b) => b[1] - a[1])
      .map(([f, n]) => f + ' ' + n)
      .join(', ')
);
console.log(
  pages +
    ' built pages, ' +
    blocks +
    ' code blocks, ' +
    programs.size +
    ' distinct programs compiled as the pages hold them'
);
if (failures.length > 0) {
  console.error(failures.length + ' failures:\n' + failures.join('\n'));
  process.exit(1);
}
