#!/usr/bin/env node
// Checks the site as it is served, page by page.
//
// Usage: node docs-build/checks/check-served.mjs <baseUrl>   (a running Mintlify preview of docs/reference)
//
// It loads every page named in docs.json and every error detail page from the running
// preview, saves what it got under docs-build/out/served/, and fails (exit 1) when:
//  1. a code block that shows a file of examples/ differs from that file;
//  2. a code block that is a program (it has a file title or an import) does not compile
//     on its own, exactly as served, against the package source;
//  3. a code block with no file title and no import is not a signature or a JSON sample;
//  4. a page shows a raw documentation tag ("{@" or "@includeCode");
//  5. a "required" pill is on a property of a type the reader does not build;
//  6. the name Hex appears on a page;
//  7. a heading names a TypeScript kind (Classes, Interfaces, Type Aliases, ...);
//  8. an "Advanced" section is not inside a collapsed group;
// 10. two elements of a page have the same id (a link to one would land on the other);
// 12. an internal link leads to a page that is not served or to an id that is not on it;
// 11. a backslash stands before { } < or > in the text of a page outside code blocks
//     (an escape that leaked into the rendered text);
//  9. a type shown in a pill or a signature is a bare object, any, unknown or {} that is
//     not listed, with its reason, in checks/acknowledged-types.json;
// 13. a program passes the SDK a transaction hash that the block does not show coming
//     from a receipt, or the text writes such a call with the hash a write returned
//     (the rules are in checks/check-hash-origin.mjs);
// 14. a page shows an example that sends, waits and keeps no record, and does not show
//     the note of docs-build/send-note.mjs; or a page shows one of the sentences that
//     left out a reverted transaction.
// It also prints, without failing, every sentence with a word that often marks history
// or maintainer notes, for a person to read.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sendsAndWaits } from '../send-note.mjs';
import { hashMethods, makeChecker } from './check-hash-origin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = process.argv[2];
if (!base) {
  console.error('Usage: node docs-build/checks/check-served.mjs <baseUrl>');
  process.exit(2);
}
const pkg = path.resolve(root, '..');
const site = path.join(pkg, 'docs/reference');
const out = path.join(root, 'out/served');
const work = path.join(pkg, '.as-served');
const tsc = path.join(pkg, 'node_modules/.bin/tsc');
const hashOrigin = makeChecker(
  createRequire(import.meta.url)(path.join(pkg, 'node_modules/typescript')),
  hashMethods(path.join(root, 'out/typedoc.full.json'))
);
let hashArguments = 0;

const docs = JSON.parse(fs.readFileSync(path.join(site, 'docs.json'), 'utf8'));
const slugs = [];
(function collect(n) {
  if (typeof n === 'string') slugs.push(n);
  else if (Array.isArray(n)) n.forEach(collect);
  else if (n && typeof n === 'object' && Array.isArray(n.pages)) collect(n.pages);
})(docs.navigation.tabs.flatMap((t) => t.groups));
const sidebar = slugs.length;
for (const f of fs.readdirSync(path.join(site, 'tools/matic-js/errors')))
  slugs.push('tools/matic-js/errors/' + f.replace(/\.mdx$/, ''));
const inputPages = new Set(
  JSON.parse(fs.readFileSync(path.join(root, 'out/input-type-pages.json'), 'utf8'))
);
const acknowledged = JSON.parse(
  fs.readFileSync(path.join(root, 'checks/acknowledged-types.json'), 'utf8')
);

const decode = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
const text = (html) => decode(html.replace(/<[^>]+>/g, ''));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const failures = [];
const fail = (page, message) => failures.push(page + ': ' + message);
const programs = new Map(); // code -> { pages, file }
const notes = [];
const idsByPage = new Map();
const linksToCheck = [];
const counts = {
  pages: 0,
  blocks: 0,
  exampleBlocks: 0,
  otherPrograms: 0,
  signatures: 0,
  json: 0,
  requiredPills: 0,
  collapsed: 0
};

for (const slug of slugs) {
  const res = await fetch(base + '/' + slug);
  if (res.status !== 200) {
    fail(slug, 'HTTP ' + res.status);
    continue;
  }
  const html = await res.text();
  const start = html.indexOf('id="content"');
  const end =
    html.indexOf('id="pagination"', start) > 0
      ? html.indexOf('id="pagination"', start)
      : html.indexOf('<footer', start);
  if (start < 0 || end < 0 || !/<h1[\s>]/.test(html)) {
    fail(slug, 'no page content was served');
    continue;
  }
  const open = html.lastIndexOf('<div', start);
  const header = html.slice(html.lastIndexOf('<header', start), open);
  const content = html.slice(open, html.lastIndexOf('<', end));
  counts.pages += 1;
  const name = slug.replace(/^tools\/matic-js\//, '').replaceAll('/', '__');
  const pageText =
    text(header) +
    '\n' +
    text(content.replace(/<\/(p|div|h\d|li|tr|pre|span data-as="p")>/g, '$&\n'));
  fs.writeFileSync(path.join(out, name + '.txt'), base + '/' + slug + '\n\n' + pageText);

  // ---- code blocks
  const seen = new Set();
  for (const m of content.matchAll(
    /<div class="code-block[^>]*?language="([^"]*)"[^>]*>([\s\S]*?)<\/pre>/g
  )) {
    const [, language, body] = m;
    const title = /code-block-header-filename"[^>]*><span[^>]*title="([^"]*)"/.exec(body)?.[1];
    const pre = body.slice(body.indexOf('<pre'));
    const code = text(pre.slice(pre.indexOf('>') + 1)).replace(/\s+$/, '');
    const key = (title ?? '') + '\n' + code;
    if (seen.has(key)) continue;
    seen.add(key);
    counts.blocks += 1;
    if (title) {
      const m2 = /^examples\/(.+\.ts)$/.exec(title);
      if (!m2) {
        fail(slug, 'a code block has the title "' + title + '", which is not a file of examples/');
        continue;
      }
      const file = path.join(pkg, 'examples', m2[1]);
      if (!fs.existsSync(file)) {
        fail(slug, 'the block titled ' + title + ' names a file that does not exist');
        continue;
      }
      if (fs.readFileSync(file, 'utf8').trim() !== code.trim())
        fail(slug, 'the block titled ' + title + ' differs from the file');
      counts.exampleBlocks += 1;
      if (sendsAndWaits(m2[1], code)) {
        counts.notes = (counts.notes ?? 0) + 1;
        if (
          !pageText
            .replace(/\s+/g, ' ')
            .includes(
              'This example sends its transactions every time it is run and keeps no record of them.'
            ) ||
          !/href="\/tools\/matic-js\/start\/send-safely"/.test(content)
        )
          fail(
            slug,
            'the block titled ' +
              title +
              ' sends and keeps no record, and the page does not show the note with its link to Send safely'
          );
      }
      const p = programs.get(code) ?? { pages: [], title };
      p.pages.push(slug);
      programs.set(code, p);
    } else if (language === 'json') {
      counts.json += 1;
      try {
        JSON.parse(code);
      } catch (e) {
        fail(slug, 'a JSON sample does not parse: ' + e.message);
      }
    } else if (/^import\s/m.test(code)) {
      counts.otherPrograms += 1;
      const p = programs.get(code) ?? { pages: [] };
      p.pages.push(slug);
      programs.set(code, p);
    } else {
      counts.signatures += 1;
      if (/\b(await|const|let|import)\b/.test(code))
        fail(slug, 'a code block with no file title is not a signature: ' + code.slice(0, 70));
      for (const word of code.match(/\b(object|any|unknown)\b|\{\}/g) ?? [])
        checkType(slug, word, code);
    }
  }

  // ---- text scans
  for (const s of [
    'a transaction that does not exist, or a failure of your library',
    'Check that the hash is the burn transaction on Polygon and that',
    'Check that you passed the hash of the deposit transaction',
    '(a PoS burn passed by mistake)',
    'A failure rejects with',
    'failures reject with',
    'reverts and costs its gas',
    'as its source reads',
    'what the source says',
    'was not compared'
  ]) {
    if (pageText.replace(/\s+/g, ' ').includes(s))
      fail(
        slug,
        'shows a sentence the build scans refuse (a reverted transaction left out, a wrapped-error claim, or a note about what was checked): ' +
          s
      );
  }
  if (/\{@|@includeCode/.test(pageText))
    fail(
      slug,
      'a raw documentation tag is shown: ' + /.{0,40}(\{@|@includeCode).{0,60}/.exec(pageText)[0]
    );
  if (/\bHex\b/.test(pageText))
    fail(slug, 'the name Hex is shown: ' + /.{0,50}\bHex\b.{0,50}/.exec(pageText)[0]);
  for (const h of content.matchAll(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/g)) {
    const heading = text(h[2]).trim();
    if (
      /\b(Class(es)?|Interfaces?|Type Alias(es)?|Variables?|Enumerations?|Enums?|Namespaces?|Functions?|Constructors?)\b/.test(
        heading
      )
    )
      fail(slug, 'a heading names a TypeScript kind: ' + heading);
  }
  const title = text(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)[1]);
  if (/\b(Class|Interface|Type alias|Variable|Function)\b/.test(title))
    fail(slug, 'the title names a TypeScript kind: ' + title);

  // ---- collect ids and internal links, checked after every page is loaded
  idsByPage.set('/' + slug, new Set([...content.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
  for (const m of content.matchAll(/<a[^>]*\shref="([^"]+)"/g)) {
    const href = decode(m[1]);
    if (href.startsWith('#'))
      linksToCheck.push({ from: slug, page: '/' + slug, anchor: href.slice(1) });
    else if (href.startsWith('/')) {
      const [p, anchor] = href.split('#');
      linksToCheck.push({ from: slug, page: p.replace(/\/$/, ''), anchor });
    }
  }
  // ---- ids are unique on the page
  const ids = new Map();
  for (const m of content.matchAll(/\sid="([^"]+)"/g)) ids.set(m[1], (ids.get(m[1]) ?? 0) + 1);
  const repeated = [...ids].filter(([id, n]) => n > 1 && !/^(base-ui-|_R_|radix-)/.test(id));
  if (repeated.length > 0)
    fail(
      slug,
      repeated.length +
        ' ids are used more than once: ' +
        repeated
          .slice(0, 6)
          .map(([id, n]) => id + ' x' + n)
          .join(', ')
    );
  counts.ids = (counts.ids ?? 0) + ids.size;

  // ---- no escape character leaked into the text
  const outsideBlocks = text(content.replace(/<pre[\s\S]*?<\/pre>/g, ''));
  for (const why of hashOrigin.checkProse(outsideBlocks.replace(/\s+/g, ' '))) fail(slug, why);
  const leaked = /.{0,40}\\[{}<>].{0,40}/.exec(outsideBlocks);
  if (leaked)
    fail(slug, 'a backslash escape is shown in the text: ' + leaked[0].replace(/\s+/g, ' '));

  // ---- fields
  for (const f of content.matchAll(
    /<div[^>]*id="([^"]*)"[^>]*>(?:(?!data-component-part="field-content")[\s\S])*?data-component-part="field-name">([^<]*)<([\s\S]*?)data-component-part="field-content"/g
  )) {
    const [, id, fieldName, meta] = f;
    const pill = /data-component-part="field-info-pill">([\s\S]*?)<\/div>/.exec(meta);
    const type = pill ? text(pill[1]) : '';
    for (const word of type.match(/\b(object|any|unknown)\b|\{\}/g) ?? [])
      checkType(slug, word, fieldName + ': ' + type);
    if (/…|\.\.\.$/.test(type)) fail(slug, 'the type of ' + fieldName + ' is cut: ' + type);
    if (meta.includes('field-required-pill')) {
      counts.requiredPills += 1;
      if (id.startsWith('property-') && !inputPages.has(slug))
        fail(
          slug,
          'property ' + fieldName + ' is marked required on a type the reader does not build'
        );
    }
  }
  if (
    /…/.test(
      text(content.replace(/<pre[\s\S]*?<\/pre>/g, ''))
        .replace(/prepare…/g, '')
        .replace(/0x[0-9a-f]+…/g, '')
    )
  )
    notes.push(slug + ': an ellipsis character is shown outside code');

  // ---- Advanced is collapsed
  const adv = /<h2[^>]*id="advanced"/.exec(content);
  if (adv) {
    const after = content.slice(adv.index);
    const details = /<details([^>]*)>/.exec(after);
    const nextH3 = after.search(/<h3[\s>]/);
    if (!details || /\sopen(=|\s|$)/.test(details[1]) || (nextH3 >= 0 && nextH3 < details.index))
      fail(slug, 'the Advanced section is not a collapsed group');
    else counts.collapsed += 1;
  }

  // ---- words for a person to read
  for (const s of pageText.split(/(?<=[.:])\s+/)) {
    if (
      /\b(no longer|used to|previously|formerly|legacy|deprecated|as of|new in|was renamed|fixer|reviewer|maintainer|internal(ly)?|TODO|known gap)\b/i.test(
        s
      )
    )
      notes.push(slug + ': ' + s.replace(/\s+/g, ' ').slice(0, 200));
  }
}

function checkType(slug, word, where) {
  const ok = acknowledged.some((a) => slug.endsWith(a.page) && where.includes(a.contains));
  if (!ok)
    fail(
      slug,
      'bare "' +
        word +
        '" in a type with no acknowledged description: ' +
        where.replace(/\s+/g, ' ').slice(0, 120)
    );
}

// ---- every internal link leads to a page that was served, and to an id on it
for (const l of linksToCheck) {
  const ids = idsByPage.get(l.page);
  if (!ids) {
    fail(l.from, 'a link leads to a page that is not served: ' + l.page);
  } else if (l.anchor && !ids.has(decodeURIComponent(l.anchor))) {
    fail(l.from, 'a link leads to an id that is not on its page: ' + l.page + '#' + l.anchor);
  }
}

// ---- compile every program exactly as served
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
  JSON.stringify(
    {
      extends: '../tsconfig.json',
      compilerOptions: { noEmit: true, baseUrl: '.', paths: paths('../') },
      include: ['*.ts']
    },
    null,
    1
  )
);
fs.writeFileSync(
  path.join(work, 'v5/tsconfig.json'),
  JSON.stringify(
    {
      extends: '../../tsconfig.json',
      compilerOptions: {
        noEmit: true,
        baseUrl: '.',
        paths: { ...paths('../../'), ethers: ['../../node_modules/ethers-v5/lib/index.d.ts'] }
      },
      include: ['*.ts']
    },
    null,
    1
  )
);
const index = [];
let n = 0;
for (const [code, p] of programs) {
  n += 1;
  const v5 = code.includes("'@polygonlabs/maticjs/ethers-v5'");
  const file = (v5 ? 'v5/' : '') + 'block-' + String(n).padStart(3, '0') + '.ts';
  fs.writeFileSync(path.join(work, file), code + '\n');
  index.push({ file, title: p.title ?? null, pages: p.pages });
  const followed = hashOrigin.checkProgram(code);
  hashArguments += followed.calls;
  for (const why of followed.failures) fail(p.pages[0], (p.title ?? 'untitled block') + ': ' + why);
}
fs.writeFileSync(path.join(out, '_programs.json'), JSON.stringify(index, null, 1));
fs.cpSync(work, path.join(out, '_programs'), { recursive: true });
let compileOutput = '';
for (const project of ['tsconfig.json', 'v5/tsconfig.json']) {
  try {
    execFileSync(tsc, ['-p', path.join(work, project)], { encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    compileOutput += (e.stdout ?? '') + (e.stderr ?? '');
  }
}
fs.rmSync(work, { recursive: true, force: true });
for (const line of compileOutput.split('\n').filter((l) => /error TS/.test(l))) {
  const file = /(v5\/)?block-\d+\.ts/.exec(line)?.[0];
  const entry = index.find((e) => e.file === file);
  failures.push(
    'compile: ' +
      line.replace(/^.*\.as-served\//, '') +
      (entry ? '   [' + (entry.title ?? 'untitled block') + ' on ' + entry.pages[0] + ']' : '')
  );
}

console.log(
  'pages served: ' +
    counts.pages +
    ' of ' +
    slugs.length +
    ' (' +
    sidebar +
    ' in the sidebar, ' +
    (slugs.length - sidebar) +
    ' error detail pages)'
);
console.log(
  'code blocks: ' +
    counts.blocks +
    ' (' +
    counts.exampleBlocks +
    ' show an example file, ' +
    counts.otherPrograms +
    ' other programs, ' +
    counts.signatures +
    ' signatures or types, ' +
    counts.json +
    ' JSON samples)'
);
console.log('programs compiled as served: ' + programs.size + ' distinct');
console.log(
  'ids checked for duplicates: ' + counts.ids + '; internal links checked: ' + linksToCheck.length
);
console.log(
  'transaction-hash arguments followed to their origin in the programs as served: ' + hashArguments
);
console.log(
  'examples that send and keep no record, each with the note on its page: ' + (counts.notes ?? 0)
);
console.log(
  '"required" pills: ' + counts.requiredPills + '; collapsed Advanced groups: ' + counts.collapsed
);
console.log('\nsentences to read (' + notes.length + '), not failures:');
for (const note of notes) console.log('  ' + note);
if (failures.length > 0) {
  console.log('\nFAILURES (' + failures.length + '):');
  for (const f of failures) console.log('  ' + f);
  process.exit(1);
}
console.log('\nno failure found by these checks');
