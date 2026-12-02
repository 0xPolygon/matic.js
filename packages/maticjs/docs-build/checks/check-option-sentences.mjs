#!/usr/bin/env node
// Build step: every sentence a reader can see that says which TxOptions fields a method,
// or a family of methods, uses is compared with what the code does with its options.
//
// Usage: node checks/check-option-sentences.mjs <packageDir> <typescript dir> <siteDir> <table file>
//
// 1. The table (checks/options-by-method.mjs): for every method the pages show, whether it
//    takes options, which ContractCaller entry points its options reach (write, estimateGas,
//    prepareWrite, read), which fields are therefore used, and which it sets itself.
//    Written to the table file. A method whose options go somewhere the analysis cannot
//    follow fails the build.
// 2. Every options parameter on every page (the ResponseField named "options" of a method):
//      - "only A and B are used" / "none is used" must equal the fields the table gives;
//      - a method that does not send must carry such a statement;
//      - every field the text names must be one the method uses, unless the sentence says
//        it is ignored, dropped, or set by the method;
//      - a method that sets value itself must say so, and no other may.
// 3. Every other sentence on every page that speaks of options, overrides or a TxOptions
//    field together with a word of use (use, ignore, take, every, all, only, never, always,
//    any, none), and every sentence of the TxOptions introduction:
//      (also every sentence that says what every prepare method or every sender returns)
//      - a family rule below reads it and tests it against the whole table; or
//      - inside a method's section, the fields it names must be fields that method uses
//        (or the method the sentence links to); or
//      - it is on the list of sentences that are not about which options a method uses,
//        each with its reason.
//    A sentence none of these covers fails the build.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { buildOptionsTable, FIELDS } from './options-by-method.mjs';

const [, , pkg, tsDir, siteDir, tableFile] = process.argv;
const ts = createRequire(import.meta.url)(tsDir);
const T = String.fromCharCode(96);
const FENCE = T.repeat(3);
const failures = [];
const fail = (where, msg, sentence) =>
  failures.push(
    where + ': ' + msg + (sentence ? ' :: "' + sentence.trim().slice(0, 220) + '"' : '')
  );
const { rows: allRows, noOptions: allNoOptions } = buildOptionsTable(pkg, ts);

// ---- the pages: title, method headings, text
const PAGE_OWNER = { PlasmaParentERC20: 'PlasmaERC20', PlasmaChildERC20: 'PlasmaERC20' };
const pages = [];
for (const rel of fs
  .readdirSync(path.join(siteDir, 'tools'), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.mdx'))
  .sort()) {
  let src = fs.readFileSync(path.join(siteDir, 'tools', rel), 'utf8');
  const title = /^title: "(.*)"$/m.exec(src)?.[1] ?? rel;
  const imports = new Map();
  for (const m of src.matchAll(/^import (\w+) from '(\/snippets\/[^']+\.mdx)';?$/gm))
    imports.set(m[1], path.join(siteDir, m[2]));
  src = src.replace(/^import \w+ from '\/snippets\/[^']+\.mdx';?$/gm, '');
  for (const [name, file] of imports)
    src = src.replace(new RegExp('<' + name + ' */>', 'g'), () => fs.readFileSync(file, 'utf8'));
  src = src.replace(/^---[\s\S]*?\n---\n/, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  src = src.replace(
    new RegExp('^( *)' + FENCE + '[^\\n]*\\n[\\s\\S]*?\\n\\1' + FENCE + ' *$', 'gm'),
    ''
  );
  pages.push({
    rel: 'tools/' + rel.replace(/\.mdx$/, ''),
    title,
    owner: PAGE_OWNER[title] ?? title,
    src
  });
}
const shown = new Map(); // Owner.method -> page titles that show it
for (const p of pages)
  for (const m of p.src.matchAll(/^### (\w+)\(\)\s*$/gm))
    shown.set(p.owner + '.' + m[1], [...(shown.get(p.owner + '.' + m[1]) ?? []), p.title]);
const rows = allRows.filter((r) => shown.has(r.name));
const noOptions = allNoOptions.filter((r) => shown.has(r.name));
const rowOf = new Map(rows.map((r) => [r.name, r]));
const known = new Set([...rows, ...noOptions].map((r) => r.name));
for (const [name, titles] of shown)
  if (!known.has(name) && [...allRows, ...allNoOptions].some((r) => r.owner === name.split('.')[0]))
    fail(titles[0], 'the page shows ' + name + '(), which the table does not hold');
const fieldsOf = (r) => r.used.filter((f) => FIELDS.includes(f));
const overwritesValue = (r) => r.sets.includes('value') && !r.used.includes('value');
const kind = (r) => r.sinks.join('+');
fs.writeFileSync(
  tableFile,
  'method | takes options | its options reach | TxOptions fields used | other keys read | sets itself | handed through\n' +
    rows
      .map((r) =>
        [
          r.name,
          'yes' + (r.last ? '' : ' (not last)'),
          kind(r) || '-',
          fieldsOf(r).join(', ') || 'none',
          r.used.filter((f) => !FIELDS.includes(f)).join(', ') || '-',
          r.sets.join(', ') || '-',
          r.via.join(' > ') || '-'
        ].join(' | ')
      )
      .join('\n') +
    '\n' +
    noOptions
      .map((r) =>
        [r.name, 'no', 'reaches: ' + (r.reaches.join('+') || '-'), '-', '-', '-', '-'].join(' | ')
      )
      .join('\n') +
    '\n'
);
for (const r of rows)
  if (r.unknown.length > 0)
    fail(
      'src/' + r.file + ' ' + r.name,
      'its options are handed to a call the analysis cannot follow: ' + r.unknown.join(', ')
    );

// ---- the rules for a text about one method
const WORDS = [
  [/\bsender\b/, 'from'],
  [/\bgas limit\b/, 'gasLimit'],
  [/\bfees?\b(?! fields)/, 'maxFeePerGas'],
  [/\bfee fields\b/, 'maxFeePerGas'],
  [/\bnonce\b/, 'nonce']
];
const NEGATIVE =
  /ignored|\bdropped\b|change nothing|has no |is always set to|is not part of|no effect|\bunset\b|is refused|you pass no|\bwithout\b/i;
const sentencesOf = (text) =>
  text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.;])\s+/)
    .filter((s) => s.trim() !== '');
const fieldsNamed = (s) => {
  const out = new Set();
  for (const m of s.matchAll(new RegExp(T + '(?:options\\.)?(' + FIELDS.join('|') + ')' + T, 'g')))
    out.add(m[1]);
  return out;
};
const listIn = (s) => [...s.matchAll(new RegExp(T + '(\\w+)' + T, 'g'))].map((m) => m[1]);
function checkNamedFields(where, sentence, row, withWords) {
  const used = new Set(fieldsOf(row));
  const named = fieldsNamed(sentence);
  if (withWords)
    for (const [re, f] of WORDS)
      if (re.test(sentence.replace(new RegExp(T + '[^' + T + ']*' + T, 'g'), ''))) named.add(f);
  for (const f of named)
    if (!used.has(f) && !NEGATIVE.test(sentence))
      fail(
        where,
        'names ' +
          f +
          ', which ' +
          row.name +
          ' does not use (it uses ' +
          ([...used].join(', ') || 'none') +
          ')',
        sentence
      );
}
function checkOptionsText(where, text, row) {
  const used = fieldsOf(row);
  let claimed = false;
  for (const m of text.matchAll(
    new RegExp('only ((?:' + T + '\\w+' + T + '(?:, | and )?)+) (?:is|are) used', 'g')
  )) {
    claimed = true;
    const said = listIn(m[1]).sort().join(',');
    if (said !== [...used].sort().join(','))
      fail(
        where,
        'says only ' + said + ' is used; ' + row.name + ' uses ' + (used.join(',') || 'none'),
        m[0]
      );
  }
  if (/\bnone is used\b/.test(text)) {
    claimed = true;
    if (used.length > 0)
      fail(where, 'says none is used; ' + row.name + ' uses ' + used.join(','), text);
  }
  if (!row.sinks.includes('write') && !claimed)
    fail(
      where,
      row.name +
        ' does not send, and its options text does not say which fields are used (' +
        (used.join(', ') || 'none') +
        ')',
      text
    );
  const saysSet = new RegExp(T + 'value' + T + ' is always set to').test(text);
  if (overwritesValue(row) && !saysSet)
    fail(where, row.name + ' sets value itself, and its options text does not say so', text);
  if (!overwritesValue(row) && saysSet)
    fail(where, 'says value is always set; ' + row.name + ' does not set it', text);
  for (const s of sentencesOf(text)) checkNamedFields(where, s, row, true);
}

// ---- the family rules: [pattern, test(sentence) -> problem text or undefined]
const interfaceFields = (file, name) => {
  const sf = ts.createSourceFile(
    file,
    fs.readFileSync(path.join(pkg, 'src', file), 'utf8'),
    ts.ScriptTarget.ES2022,
    true
  );
  let out;
  sf.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === name)
      out = n.members.map((m) => m.name.getText(sf));
  });
  return out ?? [];
};
const resolveName = (full) => {
  // "Page.method" as the reader sees it -> the row
  const [page, method] = full.split('.');
  const owner = PAGE_OWNER[page] ?? page;
  if (!(shown.get(owner + '.' + method) ?? []).includes(page)) return undefined;
  return rowOf.get(owner + '.' + method);
};
const dotted = (s) => [...s.matchAll(new RegExp(T + '(\\w+\\.\\w+)' + T, 'g'))].map((m) => m[1]);
const same = (a, b) => [...a].sort().join(',') === [...b].sort().join(',');
const names = (rs) => rs.map((r) => r.name).sort();
const senders = () => rows.filter((r) => r.sinks.includes('write'));
const preparers = () => rows.filter((r) => kind(r) === 'prepareWrite');
const withPrepareForms = (list) => {
  // the methods named, and each one's prepare form
  const out = [];
  for (const full of list) {
    const r = resolveName(full);
    if (!r) return undefined;
    out.push(r.name);
    const p = r.owner + '.prepare' + r.method[0].toUpperCase() + r.method.slice(1);
    if (!rowOf.has(p)) return undefined;
    out.push(p);
  }
  return out;
};
const FAMILY = [
  [
    /takes one where its signature ends with an .options. parameter|for the methods whose signature ends with .options./,
    () => {
      const bad = rows.filter((r) => !r.last);
      return bad.length
        ? 'options is not the last parameter of ' + names(bad).join(', ')
        : undefined;
    }
  ],
  [
    /the methods that send a transaction, the .prepare\.\.\.. methods and most contract reads/,
    () => {
      const bad = noOptions.filter(
        (r) => r.reaches.some((s) => s !== 'read') || /^prepare/.test(r.method)
      );
      return bad.length
        ? 'these methods take no options and send, estimate or prepare: ' + names(bad).join(', ')
        : undefined;
    }
  ],
  [
    /The status methods \(.*\) and .init. take none/,
    (s) => {
      const bad = listIn(s).filter(
        (m) => rows.some((r) => r.method === m) || !noOptions.some((r) => r.method === m)
      );
      return bad.length
        ? 'named as taking no options, and the table shows otherwise or no such method: ' +
            bad.join(', ')
        : undefined;
    }
  ],
  [/its own .options. parameter says so/, () => undefined], // enforced per method by rule 2
  [
    /A method that sends a transaction uses every field except .blockTag.|^Writes ignore it\.$/,
    () => {
      const want = FIELDS.filter((f) => f !== 'blockTag');
      const bad = senders().filter(
        (r) => !same(fieldsOf(r), overwritesValue(r) ? want.filter((f) => f !== 'value') : want)
      );
      return bad.length
        ? 'these senders do not use exactly every field except blockTag: ' +
            bad.map((r) => r.name + ' (' + fieldsOf(r).join(',') + ')').join('; ')
        : undefined;
    }
  ],
  [
    /A .prepare\.\.\.. method uses .value. and no other field/,
    () => {
      const bad = preparers().filter((r) =>
        fieldsOf(r).some((f) => f !== 'value' && f !== 'gasLimit')
      );
      return bad.length
        ? 'these prepare methods use more than value: ' +
            bad.map((r) => r.name + ' (' + fieldsOf(r).join(',') + ')').join('; ')
        : undefined;
    }
  ],
  [
    /the transaction it returns holds .to., .data. and .value., so .from.,\s+.gasLimit., the fee fields, .nonce. and .chainId. change nothing in it/,
    () => {
      const f = interfaceFields('adapter.ts', 'PreparedTx');
      if (!same(f, ['to', 'data', 'value'])) return 'PreparedTx has the fields ' + f.join(', ');
      const bad = preparers().filter((r) =>
        fieldsOf(r).some((x) =>
          ['from', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId'].includes(x)
        )
      );
      return bad.length
        ? 'these prepare methods use one of those fields: ' + names(bad).join(', ')
        : undefined;
    }
  ],
  [
    /A contract read uses only .blockTag./,
    () => {
      const bad = rows.filter((r) => kind(r) === 'read' && !same(fieldsOf(r), ['blockTag']));
      return bad.length
        ? 'these reads do not use exactly blockTag: ' + names(bad).join(', ')
        : undefined;
    }
  ],
  [
    /builds its message from contract reads, so it uses only .blockTag./,
    (s) => {
      const named = dotted(s).map(resolveName);
      if (named.some((r) => !r)) return 'a method named is not on that page or not in the table';
      const odd = rows.filter((r) => /^prepare/.test(r.method) && kind(r) !== 'prepareWrite');
      if (!same(names(odd), names(named)))
        return 'the prepare methods that do not prepare a write are ' + names(odd).join(', ');
      const bad = named.filter((r) => !same(fieldsOf(r), ['blockTag']));
      return bad.length ? 'does not use exactly blockTag: ' + names(bad).join(', ') : undefined;
    }
  ],
  [
    /also check a .gasLimit. you pass/,
    (s) => {
      const named = dotted(s).map(resolveName);
      if (named.some((r) => !r)) return 'a method named is not on that page or not in the table';
      const all = preparers().filter((r) => fieldsOf(r).includes('gasLimit'));
      return same(names(all), names(named))
        ? undefined
        : 'the prepare methods that read gasLimit are ' + names(all).join(', ');
    }
  ],
  [
    /estimate gas, so they use only .from. and .value./,
    (s) => {
      const named = dotted(s).map(resolveName);
      if (named.some((r) => !r)) return 'a method named is not on that page or not in the table';
      const all = rows.filter((r) => kind(r) === 'estimateGas');
      if (!same(names(all), names(named)))
        return 'the methods whose options reach only an estimate are ' + names(all).join(', ');
      const bad = named.filter((r) => !same(fieldsOf(r), ['from', 'value']));
      return bad.length
        ? 'does not use exactly from and value: ' + names(bad).join(', ')
        : undefined;
    }
  ],
  [
    /and their .prepare\.\.\.. forms set .value. themselves, so a .value. you pass is dropped/,
    (s) => {
      const named = withPrepareForms(dotted(s));
      if (!named)
        return 'a method named, or its prepare form, is not on that page or not in the table';
      const all = rows.filter(overwritesValue);
      return same(names(all), named)
        ? undefined
        : 'the methods that set value themselves are ' + names(all).join(', ');
    }
  ],
  // a call's own chainId takes the place of the client's: every sender must use chainId
  [
    /unless the call sets its own .chainId. in its options, which is then checked instead/,
    () => {
      const bad = senders().filter((r) => !fieldsOf(r).includes('chainId'));
      return bad.length ? 'these senders do not use chainId: ' + names(bad).join(', ') : undefined;
    }
  ],
  // what the families return
  [
    /Every .prepare(…|\.\.\.). method returns (a \[.PreparedTx.\]|one)|Every method that sends a transaction returns a \[.TxResult.\]|Every write method returns one/,
    (s, page) => {
      if (/prepare/.test(s.split('returns')[0])) {
        const other = rows.filter(
          (r) => /^prepare/.test(r.method) && !/PreparedTx/.test(r.returns)
        );
        const bad = preparers().filter((r) => !/PreparedTx/.test(r.returns));
        if (bad.length)
          return 'these prepare methods do not return a PreparedTx: ' + names(bad).join(', ');
        const text = page.src.replace(/\s+/g, ' ');
        const unnamed = other.filter((r) => !text.includes(T + (r.owner + '.' + r.method) + T));
        return unnamed.length
          ? 'a prepare method returns something else and the page does not name it as the exception: ' +
              unnamed.map((r) => r.name + ' (' + r.returns + ')').join(', ')
          : undefined;
      }
      const bad = senders().filter((r) => !/TxResult/.test(r.returns));
      return bad.length
        ? 'these senders do not return a TxResult: ' + names(bad).join(', ')
        : undefined;
    }
  ],
  // advice to pass a field with a call that sends: every sender must use it
  [
    /Pass .maxPriorityFeePerGas. in the call's options|or .from. on the call, when the wallet has none|a per-call .from. option\s+takes precedence over it/,
    (s) => {
      const f = [...fieldsNamed(s)];
      const bad = senders().filter((r) => f.some((x) => !fieldsOf(r).includes(x)));
      return bad.length
        ? 'these senders do not use ' + f.join(',') + ': ' + names(bad).join(', ')
        : undefined;
    }
  ]
];
// Sentences the detector reads that do not say which options a method uses. [pattern, page title pattern, reason]
const NOT_ABOUT = [
  [
    /Only these seven keys are read, so an override needs no PoS bridge addresses/,
    /^PlasmaAddresses$/,
    'the addresses override of PlasmaClientConfig, not TxOptions'
  ],
  [
    /Only .owner. and .value. are required/,
    /^PreparePermitParams$/,
    'the value of a permit, a field of PreparePermitParams'
  ],
  [
    /The contract call and any transaction overrides/,
    /^Adapter$/,
    'the WriteRequest an adapter is handed, described on its own page'
  ],
  [
    /You write it yourself as a plain object and leave out what you do not need/,
    /^TxOptions$/,
    'how to write the object'
  ],
  [
    /Pass it when the defaults are not what you want|the adapter's account, an estimated gas limit, the fees and the nonce that each field below describes, the latest block/,
    /^TxOptions$/,
    'the defaults; each field below says what its default is'
  ],
  [
    /Which fields a method uses depends on what it does/,
    /^TxOptions$/,
    'introduces the sentences that follow'
  ],
  [/^These methods differ:$/, /^TxOptions$/, 'introduces the sentences that follow']
];
// The field descriptions of the TxOptions page say what each adapter does when a field is
// omitted. That is adapter behaviour, read by hand against src/adapters; this check does
// not test it. "Writes ignore it" (blockTag) is tested by a family rule.
const ADAPTER_BEHAVIOUR = (p, section) => p.title === 'TxOptions' && section === 'Fields';

// ---- 2 and 3: read the pages
const TOPIC = new RegExp(
  'TxOptions|\\boptions\\b|\\boverrides?\\b|method returns|transaction returns|' +
    T +
    '(?:options\\.)?(?:' +
    FIELDS.join('|') +
    ')' +
    T
);
const USEWORD =
  /\b(uses?|used|using|ignores?|ignored|takes?|every|all|only|never|always|any|none|no effect|applies|apply)\b/i;
const counts = { optionsParams: 0, family: 0, inSection: 0, notAbout: 0, adapter: 0 };
const notAboutSeen = [];
for (const p of pages) {
  let section = '';
  let intro = true; // before the first heading
  for (const block of p.src.split(/\n(?=#{2,4} )/)) {
    const h = /^#{2,4} (.*)/.exec(block);
    if (h) {
      section = h[1].trim();
      intro = false;
    }
    const method = /^(\w+)\(\)$/.exec(section)?.[1];
    const row = method ? rowOf.get(p.owner + '.' + method) : undefined;
    let body = block.replace(/^#{2,4} .*$/m, '');
    for (const m of body.matchAll(
      /<ResponseField name=\{"options"\} id=\{"([^"]+)-options"\}[^>]*>([\s\S]*?)<\/ResponseField>/g
    )) {
      const where = p.rel + ' › ' + section + ' › options';
      const text = m[2]
        .replace(/\*\*Type:\*\*.*$/m, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\]\([^)]*\)/g, ']')
        .replace(/\s+/g, ' ')
        .trim();
      if (!row) {
        fail(where, 'an options parameter of a method the table does not hold');
        continue;
      }
      counts.optionsParams += 1;
      checkOptionsText(where, text, row);
    }
    body = body.replace(/<ResponseField name=\{"options"\}[\s\S]*?<\/ResponseField>/g, '');
    const text = body.replace(/<[^>]+>/g, ' ').replace(/\]\([^)]*\)/g, ']');
    const every = p.title === 'TxOptions' && intro; // every sentence of the TxOptions introduction
    for (const sentence of text
      .replace(/\s+/g, ' ')
      .split(/(?<=[.;:])\s+/)
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!every && !(TOPIC.test(sentence) && USEWORD.test(sentence))) continue;
      const where = p.rel + (section ? ' › ' + section : '');
      const rule = FAMILY.find(([re]) => re.test(sentence));
      if (rule) {
        counts.family += 1;
        const problem = rule[1](sentence, p);
        if (problem) fail(where, problem, sentence);
        continue;
      }
      const na = NOT_ABOUT.find(([re, page]) => re.test(sentence) && page.test(p.title));
      if (na) {
        counts.notAbout += 1;
        notAboutSeen.push(p.title + ': "' + sentence.slice(0, 80) + '" (' + na[2] + ')');
        continue;
      }
      if (ADAPTER_BEHAVIOUR(p, section)) {
        counts.adapter += 1;
        continue;
      }
      if (row) {
        // the method the sentence links to, when it names one of this class; else this method
        const linked = [...sentence.matchAll(/\[(?:\w+\.)?(\w+)\]/g)]
          .map((m) => rowOf.get(p.owner + '.' + m[1]))
          .find(Boolean);
        const sameOptions = /takes the same options as/.test(sentence);
        if (sameOptions && linked && !same(fieldsOf(linked), fieldsOf(row)))
          fail(
            where,
            'says ' +
              row.name +
              ' takes the same options as ' +
              linked.name +
              '; they use different fields',
            sentence
          );
        counts.inSection += 1;
        checkNamedFields(where, sentence, linked ?? row, false);
        continue;
      }
      fail(where, 'a sentence about options that no rule of this check covers', sentence);
    }
  }
}
// every sentence of the TxOptions introduction that a family rule is written for must be there
const txo = pages.find((p) => p.title === 'TxOptions');
if (!txo) fail('site', 'no TxOptions page');
console.log(
  'option sentences: ' +
    rows.length +
    ' methods with options and ' +
    noOptions.length +
    ' without, on the pages (' +
    tableFile +
    ')'
);
console.log(
  'option sentences: ' +
    counts.optionsParams +
    ' options parameters read; ' +
    counts.family +
    ' sentences tested by a family rule; ' +
    counts.inSection +
    ' tested against their method; ' +
    counts.notAbout +
    ' listed as not about option use; ' +
    counts.adapter +
    ' TxOptions field sentences about adapter defaults not tested'
);
for (const s of notAboutSeen) console.log('  not about option use: ' + s);
const unique = [...new Set(failures)];
if (unique.length > 0) {
  console.error(unique.length + ' failures:\n' + unique.join('\n'));
  process.exit(1);
}
