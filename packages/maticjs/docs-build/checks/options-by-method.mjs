// What every method of the package does with its options argument, read from the source
// with the TypeScript type checker. Used by checks/check-option-sentences.mjs.
//
// For each method or function with a parameter named "options", the value is followed
// through every call it is handed to, to the four ContractCaller entry points:
//   write         uses from, value, gasLimit, maxFeePerGas, maxPriorityFeePerGas, nonce, chainId
//   estimateGas   uses from, value
//   prepareWrite  uses value (the adapters build { to, data, value? }; from changes nothing)
//   read          uses blockTag
// plus the keys a method reads itself (options.gasLimit, options.spenderAddress) and the
// keys a method sets itself before handing the options on ({ ...options, value: x }).
import path from 'node:path';

export const FIELDS = [
  'from',
  'value',
  'gasLimit',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'nonce',
  'chainId',
  'blockTag'
];
const SINK_FIELDS = {
  write: ['from', 'value', 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId'],
  estimateGas: ['from', 'value'],
  prepareWrite: ['value'],
  read: ['blockTag']
};

export function buildOptionsTable(pkg, ts) {
  const cfgPath = path.join(pkg, 'tsconfig.json');
  const parsed = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfgPath, ts.sys.readFile).config,
    ts.sys,
    pkg
  );
  const srcDir = path.resolve(pkg, 'src') + path.sep;
  const roots = parsed.fileNames.filter(
    (f) => path.resolve(f).startsWith(srcDir) && !f.endsWith('.test.ts')
  );
  const program = ts.createProgram(roots, parsed.options);
  const checker = program.getTypeChecker();
  const memo = new Map();
  const isFnLike = (n) =>
    ts.isMethodDeclaration(n) ||
    ts.isFunctionDeclaration(n) ||
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n);
  const ownerOf = (decl) =>
    decl.parent && ts.isClassDeclaration(decl.parent) && decl.parent.name
      ? decl.parent.name.text
      : undefined;
  const nameOf = (decl) => {
    if (decl.name) return (ownerOf(decl) ? ownerOf(decl) + '.' : '') + decl.name.getText();
    if (decl.parent && ts.isVariableDeclaration(decl.parent)) return decl.parent.name.getText();
    return '(anonymous)';
  };
  // the declaration with a body for a call, or a sink name
  function resolve(call) {
    let sig;
    try {
      sig = checker.getResolvedSignature(call);
    } catch {
      return undefined;
    }
    let decl = sig?.declaration;
    if (!decl) return undefined;
    if (ownerOf(decl) === 'ContractCaller' && decl.name && SINK_FIELDS[decl.name.getText()])
      return { sink: decl.name.getText() };
    if (!decl.body) {
      const sym = decl.symbol ?? (decl.name && checker.getSymbolAtLocation(decl.name));
      decl = sym?.declarations?.find((d) => d.body) ?? decl;
    }
    if (!decl.body || !isFnLike(decl)) return { external: decl.getSourceFile().fileName };
    if (!path.resolve(decl.getSourceFile().fileName).startsWith(srcDir))
      return { external: decl.getSourceFile().fileName };
    return { decl };
  }
  // names tainted at entry: a Set of identifier texts bound in the function's parameters
  function analyse(decl, taintedNames) {
    const key =
      decl.getSourceFile().fileName + ':' + decl.pos + ':' + [...taintedNames].sort().join(',');
    if (memo.has(key)) return memo.get(key);
    const res = {
      sinks: new Set(),
      keys: new Set(),
      sets: new Set(),
      via: new Set(),
      unknown: new Set()
    };
    memo.set(key, res); // recursion guard
    const tainted = new Set(taintedNames);
    const isTaintedId = (e) => ts.isIdentifier(e) && tainted.has(e.text);
    const carries = (e) => {
      if (!e) return false;
      if (isTaintedId(e)) return true;
      if (
        ts.isParenthesizedExpression(e) ||
        ts.isAsExpression(e) ||
        ts.isNonNullExpression(e) ||
        ts.isAwaitExpression(e)
      )
        return carries(e.expression);
      if (ts.isConditionalExpression(e)) return carries(e.whenTrue) || carries(e.whenFalse);
      if (
        ts.isBinaryExpression(e) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
          e.operatorToken.kind
        )
      )
        return carries(e.left) || carries(e.right);
      if (ts.isObjectLiteralExpression(e))
        return e.properties.some((p) => ts.isSpreadAssignment(p) && carries(p.expression));
      if (ts.isCallExpression(e)) return e.arguments.some((a) => carries(a) || holds(a));
      return false;
    };
    // an object literal that holds the options under a property: { amount, options }
    const holds = (a) =>
      ts.isObjectLiteralExpression(a) &&
      a.properties.some(
        (p) =>
          (ts.isShorthandPropertyAssignment(p) && tainted.has(p.name.text)) ||
          (ts.isPropertyAssignment(p) && carries(p.initializer))
      );
    (function walk(n) {
      if (n !== decl && (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n))) return;
      if (ts.isVariableDeclaration(n) && n.initializer) {
        if (ts.isIdentifier(n.name) && carries(n.initializer)) tainted.add(n.name.text);
        if (ts.isObjectBindingPattern(n.name) && carries(n.initializer)) {
          for (const el of n.name.elements) {
            if (el.dotDotDotToken) tainted.add(el.name.getText());
            else res.keys.add((el.propertyName ?? el.name).getText());
          }
        }
      }
      if (ts.isPropertyAccessExpression(n) && isTaintedId(n.expression)) res.keys.add(n.name.text);
      if (
        ts.isObjectLiteralExpression(n) &&
        n.properties.some((p) => ts.isSpreadAssignment(p) && carries(p.expression))
      ) {
        let seenSpread = false;
        for (const p of n.properties) {
          if (ts.isSpreadAssignment(p) && carries(p.expression)) seenSpread = true;
          else if (
            seenSpread &&
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
          )
            res.sets.add(p.name.getText());
        }
      }
      if (ts.isCallExpression(n)) {
        const direct = n.arguments.map((a, i) => (carries(a) ? i : -1)).filter((i) => i >= 0);
        // an object argument that holds the options under a property: fn({ call, options })
        const boxed = [];
        n.arguments.forEach((a, i) => {
          if (
            ts.isObjectLiteralExpression(a) &&
            !a.properties.some((p) => ts.isSpreadAssignment(p) && carries(p.expression))
          ) {
            for (const p of a.properties) {
              if (ts.isShorthandPropertyAssignment(p) && tainted.has(p.name.text))
                boxed.push([i, p.name.text]);
              if (ts.isPropertyAssignment(p) && carries(p.initializer))
                boxed.push([i, p.name.getText()]);
            }
          }
        });
        if (direct.length + boxed.length > 0) {
          const target = resolve(n);
          const calleeText = n.expression.getText().replace(/\s+/g, '');
          if (target?.sink) res.sinks.add(target.sink);
          else if (target?.decl) {
            const names = new Set();
            for (const i of direct) {
              const p = target.decl.parameters[i];
              if (p && ts.isIdentifier(p.name)) names.add(p.name.text);
              else if (p) res.unknown.add(calleeText + ' (parameter ' + i + ' is not a name)');
            }
            for (const [i, prop] of boxed) {
              const p = target.decl.parameters[i];
              if (p && ts.isObjectBindingPattern(p.name)) {
                const el = p.name.elements.find(
                  (e) => (e.propertyName ?? e.name).getText() === prop
                );
                if (el) names.add(el.name.getText());
              } else if (p) res.unknown.add(calleeText + ' (boxed in parameter ' + i + ')');
            }
            if (names.size > 0) {
              const sub = analyse(target.decl, names);
              res.via.add(nameOf(target.decl));
              for (const k of ['sinks', 'keys', 'sets', 'unknown'])
                for (const v of sub[k]) res[k].add(v);
              for (const v of sub.via) res.via.add(v);
            }
          } else if (
            !/^(this\.)?logger\./.test(calleeText) &&
            !['Array.isArray', 'Number', 'BigInt', 'String'].includes(calleeText)
          )
            res.unknown.add(calleeText);
        }
      }
      n.forEachChild(walk);
    })(decl.body);
    return res;
  }
  // the ContractCaller entry points a function reaches at all, whatever it passes them
  const reachMemo = new Map();
  function reach(decl) {
    if (reachMemo.has(decl)) return reachMemo.get(decl);
    const out = new Set();
    reachMemo.set(decl, out);
    (function walk(n) {
      if (ts.isCallExpression(n)) {
        const target = resolve(n);
        if (target?.sink) out.add(target.sink);
        else if (target?.decl) for (const s of reach(target.decl)) out.add(s);
      }
      n.forEachChild(walk);
    })(decl.body);
    return out;
  }
  const rows = [];
  const noOptions = [];
  for (const sf of program.getSourceFiles()) {
    if (!path.resolve(sf.fileName).startsWith(srcDir)) continue;
    const rel = path.relative(srcDir, sf.fileName);
    if (rel.startsWith('abi' + path.sep)) continue;
    (function visit(node) {
      const isFn =
        (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.body && node.name;
      if (isFn) {
        const hidden =
          ts.isPrivateIdentifier(node.name) ||
          (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) !== 0;
        const param = node.parameters.find((p) => p.name.getText() === 'options');
        const name = nameOf(node);
        if (!hidden && param && ownerOf(node) !== 'ContractCaller') {
          const r = analyse(node, new Set(['options']));
          // A key the method sets without reading it is overwritten (the caller's value is
          // dropped). A key it reads and then sets is a default or a validated value: it
          // counts as used only when a sink uses it or the method reads it without setting it.
          const used = new Set();
          for (const s of r.sinks) for (const f of SINK_FIELDS[s]) used.add(f);
          for (const k of r.sets) if (!r.keys.has(k)) used.delete(k);
          for (const k of r.keys) if (!r.sets.has(k)) used.add(k);
          const doc = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
          let optionsDoc = '';
          for (const d of doc)
            for (const t of d.tags ?? [])
              if (ts.isJSDocParameterTag(t) && t.name.getText() === 'options')
                optionsDoc = (
                  typeof t.comment === 'string'
                    ? t.comment
                    : (ts.getTextOfJSDocComment(t.comment) ?? '')
                )
                  .replace(/\s+/g, ' ')
                  .replace(/^- /, '')
                  .trim();
          rows.push({
            file: rel,
            name,
            owner: ownerOf(node),
            method: node.name.getText(),
            type: param.type?.getText() ?? '',
            sinks: [...r.sinks].sort(),
            keys: [...r.keys].sort(),
            sets: [...r.sets].sort(),
            last: node.parameters[node.parameters.length - 1] === param,
            returns: node.type?.getText() ?? '',
            used: FIELDS.filter((f) => used.has(f)).concat(
              [...used].filter((f) => !FIELDS.includes(f)).sort()
            ),
            via: [...r.via],
            unknown: [...r.unknown],
            optionsDoc,
            pos: node.getStart()
          });
        } else if (!hidden && !param && ownerOf(node))
          noOptions.push({
            file: rel,
            name,
            owner: ownerOf(node),
            method: node.name.getText(),
            returns: node.type?.getText() ?? '',
            reaches: [...reach(node)].sort()
          });
      }
      node.forEachChild(visit);
    })(sf);
  }
  return { rows, noOptions };
}
