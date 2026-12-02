#!/usr/bin/env node
// Build step: every parameter and every field of the reference whose name holds "hash"
// says where the hash comes from.
//
// Usage: node checks/check-hash-params.mjs <reference typedoc.json> <list file to write>
//
// The description must name a receipt, except for the two fields that ARE the origin
// (Receipt.transactionHash, TxResult.hash). The full list, one line per parameter or
// field with its description, is written to the list file.
//
// The same for the other parameters and fields whose value comes from an earlier call:
// checks/origin-required.json names each one with the words its description must hold
// (the call that returns the value). A name in that file that the reference does not
// have fails too, so the list cannot go stale. Which parameters belong in that file is a
// judgement: it holds those a reader cannot write down without calling something first.
import fs from 'node:fs';

const [, , jsonFile, listFile] = process.argv;
const required = JSON.parse(
  fs.readFileSync(new URL('./origin-required.json', import.meta.url), 'utf8')
);
const all = new Map();
const ORIGINS = new Set(['Receipt.transactionHash', 'TxResult.hash']);
const json = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
const text = (c) =>
  (c?.summary ?? [])
    .map((p) => p.text)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
const found = new Map();
(function walk(n, owner) {
  if (!n || typeof n !== 'object') return;
  if (Array.isArray(n)) return n.forEach((x) => walk(x, owner));
  const here =
    typeof n.name === 'string' &&
    n.variant === 'declaration' &&
    [4, 64, 128, 256, 2097152].includes(n.kind)
      ? n.name
      : owner;
  if (n.variant === 'signature' && Array.isArray(n.parameters))
    for (const p of n.parameters) {
      all.set(owner + '.' + n.name + '(' + p.name + ')', text(p.comment));
      if (/hash/i.test(p.name))
        found.set(owner + '.' + n.name + '(' + p.name + ')', text(p.comment));
    }
  if (n.variant === 'declaration' && n.kind === 1024) {
    all.set(owner + '.' + n.name, text(n.comment));
    if (/hash/i.test(n.name)) found.set(owner + '.' + n.name, text(n.comment));
  }
  Object.values(n).forEach((v) => walk(v, here));
})(json, '');
const failures = [];
const lines = [];
for (const [where, description] of [...found].sort()) {
  lines.push(where + ' | ' + description);
  if (!ORIGINS.has(where) && !/receipt/i.test(description))
    failures.push(
      where +
        ': the description does not say which receipt the hash comes from: "' +
        description +
        '"'
    );
}
lines.push(
  '',
  '# other parameters and fields whose value comes from an earlier call (checks/origin-required.json)'
);
for (const r of required) {
  const description = all.get(r.where);
  if (description === undefined) {
    failures.push(r.where + ': named in checks/origin-required.json and not in the reference');
    continue;
  }
  lines.push(r.where + ' | ' + description);
  if (!description.includes(r.mustName))
    failures.push(
      r.where +
        ': the description does not name "' +
        r.mustName +
        '", where its value comes from: "' +
        description +
        '"'
    );
}
fs.writeFileSync(listFile, lines.join('\n') + '\n');
console.log('other parameters with a required origin: ' + required.length);
console.log(
  'hash parameters and fields: ' +
    found.size +
    ' listed in ' +
    listFile +
    ', ' +
    (found.size - ORIGINS.size) +
    ' must name a receipt'
);
if (failures.length > 0) {
  console.error(failures.length + ' failures:\n' + failures.join('\n'));
  process.exit(1);
}
