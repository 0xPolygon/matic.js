#!/usr/bin/env node
// Build step: every transaction hash an example or a page passes to the SDK is shown to
// come from a receipt.
//
// Usage: node checks/check-hash-origin.mjs <siteDir> <packageDir> <full typedoc.json> <typescript dir>
//
// The rule is on TxResult: for anything done with a transaction later, use
// transactionHash of the receipt confirmed() resolves with, never the hash field of what
// the write returned (after a re-send with a higher fee that hash is never mined).
//
// Which calls are checked. The list is read from the package's own declarations: every
// method that has a parameter with "hash" in its name, and every method that takes an
// object type with such a field. The methods of Adapter are left out: a reader does not
// call them. The list is printed.
//
// In a program (an example file, or a code block with an import), the value passed is
// followed through the block, and it must be one of:
//   - x.transactionHash;
//   - a variable whose every assignment in the block is one of these;
//   - the result of a function of the block whose every return is one of these;
//   - a saved value (a file, localStorage, an environment variable, a placeholder
//     string), in a block that itself writes a receipt's transactionHash to a file or
//     to localStorage, or under a comment that names the receipt and its
//     transactionHash.
// x.hash is never accepted, and a value the block does not declare is not accepted.
//
// In prose and in the comments of the package source, a call written as
// method(hash), method(txHash), method(x.hash) or method(tx.hash) fails.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const ADAPTER_METHODS = new Set(['getTransaction', 'getTransactionReceipt', 'getTransactionCount']);

export function hashMethods(fullJsonPath) {
  const json = JSON.parse(fs.readFileSync(fullJsonPath, 'utf8'));
  const objectTypes = new Map(); // type name -> names of its hash fields
  const signatures = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    const children = n.children ?? n.type?.declaration?.children;
    if (typeof n.name === 'string' && Array.isArray(children)) {
      const fields = children
        .filter((c) => /hash/i.test(c.name) && !c.signatures)
        .map((c) => c.name);
      if (fields.length > 0) objectTypes.set(n.name, fields);
    }
    if (Array.isArray(n.signatures)) signatures.push(...n.signatures);
    Object.values(n).forEach(walk);
  })(json);
  // method name -> Map(parameter index -> { string: the parameter is a hash, fields: hash fields of an object parameter })
  const methods = new Map();
  for (const s of signatures) {
    if (ADAPTER_METHODS.has(s.name) || /^(constructor|new )/.test(s.name)) continue;
    (s.parameters ?? []).forEach((p, i) => {
      const typeName = p.type?.name;
      const string = /hash/i.test(p.name) && (typeName === 'string' || typeName === 'Hex');
      const fields =
        p.type?.type === 'reference' && objectTypes.has(typeName) && /Params?$/.test(typeName)
          ? objectTypes.get(typeName)
          : undefined;
      if (!string && !fields) return;
      if (!methods.has(s.name)) methods.set(s.name, new Map());
      const at = methods.get(s.name).get(i) ?? { string: false, fields: [] };
      methods.get(s.name).set(i, {
        string: at.string || string,
        fields: [...new Set([...at.fields, ...(fields ?? [])])]
      });
    });
  }
  return methods;
}

export function makeChecker(ts, methods) {
  const unwrap = (node) => {
    let e = node;
    while (
      e &&
      (ts.isParenthesizedExpression(e) ||
        ts.isAsExpression(e) ||
        ts.isNonNullExpression(e) ||
        ts.isAwaitExpression(e) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)))
    )
      e = e.expression;
    return e;
  };
  // Returns a list of failure texts for one program.
  function checkProgram(code) {
    const sf = ts.createSourceFile('block.ts', code, ts.ScriptTarget.ES2022, true);
    const declarations = new Map(); // name -> nodes that give it a value
    const functions = new Map(); // name -> function node
    let writesReceiptHash = false;
    const add = (name, node) => declarations.set(name, [...(declarations.get(name) ?? []), node]);
    (function collect(n) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
        const init = n.initializer && unwrap(n.initializer);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)))
          functions.set(n.name.text, init);
        else add(n.name.text, n);
      } else if (ts.isVariableDeclaration(n)) {
        n.name.forEachChild(function names(b) {
          if (ts.isBindingElement(b) && ts.isIdentifier(b.name)) add(b.name.text, b);
          else b.forEachChild(names);
        });
      } else if (ts.isParameter(n) && ts.isIdentifier(n.name)) add(n.name.text, n);
      else if (ts.isFunctionDeclaration(n) && n.name) functions.set(n.name.text, n);
      else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left)
      )
        add(n.left.text, n);
      else if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(sf);
        if (
          (callee === 'writeFileSync' || callee === 'localStorage.setItem') &&
          n.arguments[1] &&
          ts.isPropertyAccessExpression(unwrap(n.arguments[1])) &&
          unwrap(n.arguments[1]).name.text === 'transactionHash'
        )
          writesReceiptHash = true;
      }
      n.forEachChild(collect);
    })(sf);
    const commentAbove = (node) => {
      let s = node;
      while (s.parent && !ts.isStatement(s)) s = s.parent;
      return (ts.getLeadingCommentRanges(code, s.getFullStart()) ?? [])
        .map((r) => code.slice(r.pos, r.end))
        .join('\n');
    };
    const isSaved = (e) => {
      const t = e.getText(sf);
      return (
        ts.isStringLiteralLike(e) ||
        /^process\.env\./.test(t) ||
        /^localStorage\.getItem\(/.test(t) ||
        /^readFileSync\(/.test(t)
      );
    };
    // undefined when the expression is accepted, else the reason it is not
    function origin(expr, seen, at) {
      const e = unwrap(expr);
      if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined'))
        return undefined;
      if (ts.isPropertyAccessExpression(e) && e.name.text === 'transactionHash') return undefined;
      if (ts.isPropertyAccessExpression(e) && e.name.text === 'hash')
        return e.getText(sf) + " is the hash a write returned, not the receipt's transactionHash";
      if (ts.isConditionalExpression(e))
        return origin(e.whenTrue, seen, at) ?? origin(e.whenFalse, seen, at);
      if (
        ts.isCallExpression(e) &&
        ts.isPropertyAccessExpression(e.expression) &&
        e.expression.name.text === 'trim'
      )
        return origin(e.expression.expression, seen, at);
      if (isSaved(e)) {
        if (writesReceiptHash) return undefined;
        const c = commentAbove(at ?? e);
        if (/receipt/i.test(c) && /transactionHash/.test(c)) return undefined;
        return (
          e.getText(sf).slice(0, 60) +
          " is a saved value, and the block neither writes a receipt's transactionHash to a store nor says in a comment above that it is one"
        );
      }
      if (
        ts.isCallExpression(e) &&
        ts.isIdentifier(e.expression) &&
        functions.has(e.expression.text)
      ) {
        const name = e.expression.text;
        if (seen.has('fn ' + name)) return undefined;
        seen.add('fn ' + name);
        const fn = functions.get(name);
        const returns = [];
        if (fn.body && !ts.isBlock(fn.body)) returns.push(fn.body);
        else
          (function find(n) {
            if (n !== fn && ts.isFunctionLike(n)) return;
            if (ts.isReturnStatement(n) && n.expression) returns.push(n.expression);
            n.forEachChild(find);
          })(fn);
        if (returns.length === 0) return name + '() returns nothing';
        for (const r of returns) {
          const why = origin(r, seen, r);
          if (why) return 'via ' + name + '(): ' + why;
        }
        return undefined;
      }
      if (ts.isIdentifier(e)) {
        if (seen.has(e.text)) return undefined;
        seen.add(e.text);
        const given = declarations.get(e.text);
        if (!given) return e.text + ' is not given a value in the block';
        for (const d of given) {
          if (ts.isParameter(d) || ts.isBindingElement(d))
            return (
              e.text +
              ' is a parameter or a destructured name, and the block does not show where its value comes from'
            );
          const value = ts.isBinaryExpression(d) ? d.right : d.initializer;
          if (!value) return e.text + ' is declared without a value';
          const why = origin(value, seen, d);
          if (why) return why;
        }
        return undefined;
      }
      return e.getText(sf).slice(0, 60) + ' is not a value this check can follow to a receipt';
    }
    const failures = [];
    let calls = 0;
    (function visit(n) {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        methods.has(n.expression.name.text)
      ) {
        const name = n.expression.name.text;
        for (const [i, what] of methods.get(name)) {
          const arg = n.arguments[i];
          if (!arg) continue;
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          if (ts.isObjectLiteralExpression(unwrap(arg))) {
            if (what.fields.length === 0) {
              calls += 1;
              failures.push(
                'line ' + line + ': ' + name + '(...) is given an object where a hash is expected'
              );
            }
            for (const p of unwrap(arg).properties) {
              const key = p.name?.getText(sf);
              if (!what.fields.includes(key)) continue;
              calls += 1;
              const value = ts.isShorthandPropertyAssignment(p)
                ? p.name
                : ts.isPropertyAssignment(p)
                  ? p.initializer
                  : undefined;
              const why = value ? origin(value, new Set(), n) : key + ' is not a plain property';
              if (why) failures.push('line ' + line + ': ' + name + '({ ' + key + ' }): ' + why);
            }
          } else if (what.string) {
            calls += 1;
            const why = origin(arg, new Set(), n);
            if (why) failures.push('line ' + line + ': ' + name + '(...): ' + why);
          } else {
            calls += 1;
            failures.push(
              'line ' +
                line +
                ': ' +
                name +
                '(...) is given its fields in a value this check cannot follow'
            );
          }
        }
      }
      n.forEachChild(visit);
    })(sf);
    return { failures, calls };
  }
  // A call written out in prose or in a source comment with the hash a write returned.
  const names = [...methods.keys()].join('|');
  const proseRe = new RegExp('\\b(' + names + ')\\(\\s*([^()]*?)\\s*\\)', 'g');
  function checkProse(text) {
    const out = [];
    for (const m of text.matchAll(proseRe)) {
      for (const arg of m[2].split(',').map((a) => a.trim())) {
        if (/^(\w+\.)?(hash|txHash)$/i.test(arg))
          out.push(
            '"' +
              m[0] +
              '": the argument is written as the hash a write returned; name the receipt\'s transactionHash'
          );
      }
    }
    return out;
  }
  return { checkProgram, checkProse };
}

// ---- command line: the built pages, the example files and the source comments
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [, , siteDir, pkg, fullJson, tsDir] = process.argv;
  const ts = createRequire(import.meta.url)(tsDir);
  const methods = hashMethods(fullJson);
  const { checkProgram, checkProse } = makeChecker(ts, methods);
  const TICK = String.fromCharCode(96);
  const FENCE = TICK.repeat(3);
  const failures = [];
  let programs = 0,
    calls = 0,
    pages = 0,
    comments = 0;
  const seen = new Set();
  const program = (code, where) => {
    if (seen.has(code)) return;
    seen.add(code);
    programs += 1;
    const r = checkProgram(code);
    calls += r.calls;
    for (const f of r.failures) failures.push(where + ': ' + f);
  };
  // 1. the example files
  for (const f of fs
    .readdirSync(path.join(pkg, 'examples'), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts') && !f.includes('node_modules'))
    .sort()) {
    program(fs.readFileSync(path.join(pkg, 'examples', f), 'utf8').trim(), 'examples/' + f);
  }
  // 2. the built pages: programs as the page holds them, and the prose
  const read = (file) => fs.readFileSync(file, 'utf8');
  for (const rel of fs
    .readdirSync(path.join(siteDir, 'tools'), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.mdx'))
    .sort()) {
    pages += 1;
    const page = 'tools/' + rel.replace(/\.mdx$/, '');
    let src = read(path.join(siteDir, 'tools', rel));
    const imports = new Map();
    for (const m of src.matchAll(/^import (\w+) from '(\/snippets\/[^']+\.mdx)';?$/gm))
      imports.set(m[1], path.join(siteDir, m[2]));
    src = src.replace(/^import \w+ from '\/snippets\/[^']+\.mdx';?$/gm, '');
    for (const [name, file] of imports)
      src = src.replace(new RegExp('<' + name + ' */>', 'g'), () => read(file));
    let prose = src;
    for (const m of src.matchAll(
      new RegExp('^( *)' + FENCE + '(\\w*)(?: +(\\S+))?\\n([\\s\\S]*?)\\n\\1' + FENCE + ' *$', 'gm')
    )) {
      prose = prose.replace(m[0], '');
      const code = m[4]
        .split('\n')
        .map((l) => (l.startsWith(m[1]) ? l.slice(m[1].length) : l))
        .join('\n')
        .trim();
      if (m[3] || /^import\s/m.test(code)) program(code, page + (m[3] ? ' [' + m[3] + ']' : ''));
    }
    for (const f of checkProse(prose.replace(/\s+/g, ' '))) failures.push(page + ': ' + f);
  }
  // 3. the comments of the package source
  for (const f of fs
    .readdirSync(path.join(pkg, 'src'), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('abi' + path.sep))
    .sort()) {
    const text = read(path.join(pkg, 'src', f));
    for (const m of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
      comments += 1;
      for (const why of checkProse(m[0].replace(/\s*\n\s*\*\s?/g, ' ')))
        failures.push('src/' + f + ' (comment): ' + why);
    }
  }
  console.log(
    'hash origin: ' +
      methods.size +
      ' methods take a transaction hash (' +
      [...methods.keys()].sort().join(', ') +
      ')'
  );
  console.log(
    'hash origin: ' +
      programs +
      ' distinct programs with ' +
      calls +
      ' hash arguments followed, prose of ' +
      pages +
      ' pages and ' +
      comments +
      ' source comments read'
  );
  if (failures.length > 0) {
    console.error(failures.length + ' failures:\n' + failures.join('\n'));
    process.exit(1);
  }
}
