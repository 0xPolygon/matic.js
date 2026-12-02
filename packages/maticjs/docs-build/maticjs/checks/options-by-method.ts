import type {
  ArrowFunction,
  CallExpression,
  Declaration,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  MethodDeclaration,
  Node,
  Signature
} from 'typescript';

// What every method of the package does with its options argument, read from the source
// with the TypeScript type checker. The option-sentence check compares what the pages say
// with this table.
//
// For each method or function with a parameter named "options", the value is followed
// through every call it is handed to, to the four ContractCaller entry points:
//   write         uses from, value, gasLimit, maxFeePerGas, maxPriorityFeePerGas, nonce, chainId
//   estimateGas   uses from, value
//   prepareWrite  uses value (the adapters build { to, data, value? }; from changes nothing)
//   read          uses blockTag
// plus the keys a method reads itself (options.gasLimit, options.spenderAddress) and the
// keys a method sets itself before handing the options on ({ ...options, value: x }).
//
// Kept in one file: following an options value is one walk through the type checker, and
// its cases (spread, property, argument, return) hand the value to each other.
import path from 'node:path';

import {
  createProgram,
  getCombinedModifierFlags,
  getNameOfDeclaration,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isClassDeclaration,
  isConditionalExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isNonNullExpression,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isVariableDeclaration,
  ModifierFlags,
  parseJsonConfigFileContent,
  readConfigFile,
  SyntaxKind,
  sys
} from 'typescript';

export const FIELDS: readonly string[] = [
  'from',
  'value',
  'gasLimit',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'nonce',
  'chainId',
  'blockTag'
];

export type Sink = 'write' | 'estimateGas' | 'prepareWrite' | 'read';

const SINK_FIELDS: Readonly<Record<Sink, readonly string[]>> = {
  write: ['from', 'value', 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId'],
  estimateGas: ['from', 'value'],
  prepareWrite: ['value'],
  read: ['blockTag']
};

const isSink = (name: string): name is Sink => Object.hasOwn(SINK_FIELDS, name);

// A method or function of the package that takes an options parameter.
export type OptionsRow = {
  // The source file, relative to src, with "/" separators.
  file: string;
  // Owner.method for a class member, the bare name for a function.
  name: string;
  owner: string | undefined;
  method: string;
  // The ContractCaller entry points the options reach.
  sinks: Sink[];
  // The keys of the options the method or a callee reads itself.
  keys: string[];
  // The keys the method or a callee sets after spreading the options.
  sets: string[];
  // Whether options is the last parameter.
  last: boolean;
  // The declared return type as written, or "".
  returns: string;
  // The TxOptions fields used, in FIELDS order, then any other key read, sorted.
  used: string[];
  // The functions the options were followed through, in the order met.
  via: string[];
  // Calls the options were handed to that the analysis cannot follow.
  unknown: string[];
};

// A public class member with no options parameter.
export type NoOptionsRow = {
  file: string;
  name: string;
  owner: string | undefined;
  method: string;
  returns: string;
  // The ContractCaller entry points the method reaches at all, whatever it passes them.
  reaches: Sink[];
};

export type OptionsTable = { rows: OptionsRow[]; noOptions: NoOptionsRow[] };

type FnLike = MethodDeclaration | FunctionDeclaration | ArrowFunction | FunctionExpression;

// A function of the package whose body can be followed.
type Followed = { decl: FnLike; body: Node };

type Target = { kind: 'sink'; sink: Sink } | { kind: 'external' } | ({ kind: 'decl' } & Followed);

type Analysis = {
  sinks: Set<Sink>;
  keys: Set<string>;
  sets: Set<string>;
  via: Set<string>;
  unknown: Set<string>;
};

const isFnLike = (n: Node): n is FnLike =>
  isMethodDeclaration(n) ||
  isFunctionDeclaration(n) ||
  isArrowFunction(n) ||
  isFunctionExpression(n);

const hasBody = (n: Node): boolean => 'body' in n && n.body !== undefined;

// The name of a declaration: how a sink is told by name, and how an overload finds its
// implementation.
const nameNodeOf = (n: Declaration): Node | undefined => getNameOfDeclaration(n);

const ownerOf = (decl: Node): string | undefined => {
  const parent: Node | undefined = decl.parent;
  return parent !== undefined && isClassDeclaration(parent) && parent.name
    ? parent.name.text
    : undefined;
};

const nameOf = (decl: FnLike): string => {
  const owner = ownerOf(decl);
  if (decl.name) return (owner !== undefined ? owner + '.' : '') + decl.name.getText();
  if (isVariableDeclaration(decl.parent)) return decl.parent.name.getText();
  return '(anonymous)';
};

// Calls on the logger and these conversions take the options without using a field of them.
const isHarmlessCallee = (calleeText: string): boolean =>
  /^(this\.)?logger\./.test(calleeText) ||
  ['Array.isArray', 'Number', 'BigInt', 'String'].includes(calleeText);

export const buildOptionsTable = ({ packageRoot }: { packageRoot: string }): OptionsTable => {
  const cfgPath = path.join(packageRoot, 'tsconfig.json');
  const parsed = parseJsonConfigFileContent(
    readConfigFile(cfgPath, sys.readFile).config,
    sys,
    packageRoot
  );
  const srcDir = path.resolve(packageRoot, 'src') + path.sep;
  const inSrc = (file: string): boolean => path.resolve(file).startsWith(srcDir);
  const roots = parsed.fileNames.filter((f) => inSrc(f) && !f.endsWith('.test.ts'));
  const program = createProgram(roots, parsed.options);
  const checker = program.getTypeChecker();

  // The declaration with a body for a call, or a sink.
  const resolve = (call: CallExpression): Target | undefined => {
    let sig: Signature | undefined;
    try {
      sig = checker.getResolvedSignature(call);
    } catch {
      return undefined;
    }
    const first = sig?.declaration;
    if (!first) return undefined;
    const firstName = nameNodeOf(first)?.getText();
    if (ownerOf(first) === 'ContractCaller' && firstName !== undefined && isSink(firstName))
      return { kind: 'sink', sink: firstName };
    let decl: Node = first;
    if (!hasBody(first)) {
      // An overload or a declaration without a body: follow its implementation.
      const nameNode = nameNodeOf(first);
      const sym = nameNode === undefined ? undefined : checker.getSymbolAtLocation(nameNode);
      decl = sym?.declarations?.find(hasBody) ?? first;
    }
    if (!isFnLike(decl) || !decl.body) return { kind: 'external' };
    if (!inSrc(decl.getSourceFile().fileName)) return { kind: 'external' };
    return { kind: 'decl', decl, body: decl.body };
  };

  const memo = new Map<string, Analysis>();
  // taintedNames: the identifier texts bound to the options in the function's parameters.
  const analyse = ({
    decl,
    body,
    taintedNames
  }: Followed & { taintedNames: ReadonlySet<string> }): Analysis => {
    const key =
      decl.getSourceFile().fileName + ':' + decl.pos + ':' + [...taintedNames].sort().join(',');
    const seen = memo.get(key);
    if (seen) return seen;
    const res: Analysis = {
      sinks: new Set(),
      keys: new Set(),
      sets: new Set(),
      via: new Set(),
      unknown: new Set()
    };
    // Set before the walk, so a recursive call returns what is known so far.
    memo.set(key, res);
    const tainted = new Set(taintedNames);
    const isTaintedId = (e: Node): boolean => isIdentifier(e) && tainted.has(e.text);
    const carries = (e: Expression | undefined): boolean => {
      if (!e) return false;
      if (isTaintedId(e)) return true;
      if (
        isParenthesizedExpression(e) ||
        isAsExpression(e) ||
        isNonNullExpression(e) ||
        isAwaitExpression(e)
      )
        return carries(e.expression);
      if (isConditionalExpression(e)) return carries(e.whenTrue) || carries(e.whenFalse);
      if (
        isBinaryExpression(e) &&
        [SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken].includes(e.operatorToken.kind)
      )
        return carries(e.left) || carries(e.right);
      if (isObjectLiteralExpression(e))
        return e.properties.some((p) => isSpreadAssignment(p) && carries(p.expression));
      if (isCallExpression(e)) return e.arguments.some((a) => carries(a) || holds(a));
      return false;
    };
    // An object literal that holds the options under a property: { amount, options }.
    const holds = (a: Expression): boolean =>
      isObjectLiteralExpression(a) &&
      a.properties.some(
        (p) =>
          (isShorthandPropertyAssignment(p) && tainted.has(p.name.text)) ||
          (isPropertyAssignment(p) && carries(p.initializer))
      );
    const walk = (n: Node): void => {
      if (n !== decl && (isMethodDeclaration(n) || isFunctionDeclaration(n))) return;
      if (isVariableDeclaration(n) && n.initializer) {
        if (isIdentifier(n.name) && carries(n.initializer)) tainted.add(n.name.text);
        if (isObjectBindingPattern(n.name) && carries(n.initializer)) {
          for (const el of n.name.elements) {
            if (el.dotDotDotToken) tainted.add(el.name.getText());
            else res.keys.add((el.propertyName ?? el.name).getText());
          }
        }
      }
      if (isPropertyAccessExpression(n) && isTaintedId(n.expression)) res.keys.add(n.name.text);
      if (
        isObjectLiteralExpression(n) &&
        n.properties.some((p) => isSpreadAssignment(p) && carries(p.expression))
      ) {
        let seenSpread = false;
        for (const p of n.properties) {
          if (isSpreadAssignment(p) && carries(p.expression)) seenSpread = true;
          else if (seenSpread && (isPropertyAssignment(p) || isShorthandPropertyAssignment(p)))
            res.sets.add(p.name.getText());
        }
      }
      if (isCallExpression(n)) {
        const direct = n.arguments.map((a, i) => (carries(a) ? i : -1)).filter((i) => i >= 0);
        // An object argument that holds the options under a property: fn({ call, options }).
        const boxed: { index: number; prop: string }[] = [];
        n.arguments.forEach((a, index) => {
          if (
            isObjectLiteralExpression(a) &&
            !a.properties.some((p) => isSpreadAssignment(p) && carries(p.expression))
          ) {
            for (const p of a.properties) {
              if (isShorthandPropertyAssignment(p) && tainted.has(p.name.text))
                boxed.push({ index, prop: p.name.text });
              if (isPropertyAssignment(p) && carries(p.initializer))
                boxed.push({ index, prop: p.name.getText() });
            }
          }
        });
        if (direct.length + boxed.length > 0) {
          const target = resolve(n);
          const calleeText = n.expression.getText().replace(/\s+/g, '');
          if (target?.kind === 'sink') res.sinks.add(target.sink);
          else if (target?.kind === 'decl') {
            const names = new Set<string>();
            for (const i of direct) {
              const p = target.decl.parameters[i];
              if (p && isIdentifier(p.name)) names.add(p.name.text);
              else if (p) res.unknown.add(calleeText + ' (parameter ' + i + ' is not a name)');
            }
            for (const { index, prop } of boxed) {
              const p = target.decl.parameters[index];
              if (p && isObjectBindingPattern(p.name)) {
                const el = p.name.elements.find(
                  (e) => (e.propertyName ?? e.name).getText() === prop
                );
                if (el) names.add(el.name.getText());
              } else if (p) res.unknown.add(calleeText + ' (boxed in parameter ' + index + ')');
            }
            if (names.size > 0) {
              const sub = analyse({ decl: target.decl, body: target.body, taintedNames: names });
              res.via.add(nameOf(target.decl));
              for (const v of sub.sinks) res.sinks.add(v);
              for (const v of sub.keys) res.keys.add(v);
              for (const v of sub.sets) res.sets.add(v);
              for (const v of sub.unknown) res.unknown.add(v);
              for (const v of sub.via) res.via.add(v);
            }
          } else if (!isHarmlessCallee(calleeText)) res.unknown.add(calleeText);
        }
      }
      n.forEachChild(walk);
    };
    walk(body);
    return res;
  };

  // The ContractCaller entry points a function reaches at all, whatever it passes them.
  const reachMemo = new Map<Node, Set<Sink>>();
  const reach = ({ decl, body }: Followed): Set<Sink> => {
    const seen = reachMemo.get(decl);
    if (seen) return seen;
    const out = new Set<Sink>();
    reachMemo.set(decl, out);
    const walk = (n: Node): void => {
      if (isCallExpression(n)) {
        const target = resolve(n);
        if (target?.kind === 'sink') out.add(target.sink);
        else if (target?.kind === 'decl') for (const s of reach(target)) out.add(s);
      }
      n.forEachChild(walk);
    };
    walk(body);
    return out;
  };

  const rows: OptionsRow[] = [];
  const noOptions: NoOptionsRow[] = [];
  for (const sf of program.getSourceFiles()) {
    if (!inSrc(sf.fileName)) continue;
    const rel = path.relative(srcDir, sf.fileName).split(path.sep).join('/');
    if (rel.startsWith('abi/')) continue;
    const visit = (node: Node): void => {
      if ((isMethodDeclaration(node) || isFunctionDeclaration(node)) && node.body && node.name) {
        const hidden =
          isPrivateIdentifier(node.name) ||
          (getCombinedModifierFlags(node) & ModifierFlags.Private) !== 0;
        const param = node.parameters.find((p) => p.name.getText() === 'options');
        const name = nameOf(node);
        const owner = ownerOf(node);
        if (!hidden && param && owner !== 'ContractCaller') {
          const r = analyse({ decl: node, body: node.body, taintedNames: new Set(['options']) });
          // A key the method sets without reading it is overwritten (the caller's value is
          // dropped). A key it reads and then sets is a default or a validated value: it
          // counts as used only when a sink uses it or the method reads it without setting it.
          const used = new Set<string>();
          for (const s of r.sinks) for (const f of SINK_FIELDS[s]) used.add(f);
          for (const k of r.sets) if (!r.keys.has(k)) used.delete(k);
          for (const k of r.keys) if (!r.sets.has(k)) used.add(k);
          rows.push({
            file: rel,
            name,
            owner,
            method: node.name.getText(),
            sinks: [...r.sinks].sort(),
            keys: [...r.keys].sort(),
            sets: [...r.sets].sort(),
            last: node.parameters[node.parameters.length - 1] === param,
            returns: node.type?.getText() ?? '',
            used: FIELDS.filter((f) => used.has(f)).concat(
              [...used].filter((f) => !FIELDS.includes(f)).sort()
            ),
            via: [...r.via],
            unknown: [...r.unknown]
          });
        } else if (!hidden && !param && owner !== undefined)
          noOptions.push({
            file: rel,
            name,
            owner,
            method: node.name.getText(),
            returns: node.type?.getText() ?? '',
            reaches: [...reach({ decl: node, body: node.body })].sort()
          });
      }
      node.forEachChild(visit);
    };
    visit(sf);
  }
  return { rows, noOptions };
};

// The TxOptions fields a row uses, without the other keys it reads.
export const fieldsOf = (r: OptionsRow): string[] => r.used.filter((f) => FIELDS.includes(f));

// The method sets value itself, so a value the caller passes is dropped.
export const overwritesValue = (r: OptionsRow): boolean =>
  r.sets.includes('value') && !r.used.includes('value');

// The entry points a row's options reach, as one word such as "write+estimateGas".
export const sinkKind = (r: OptionsRow): string => r.sinks.join('+');

// The table a person reads: one line per method a page shows.
export const formatOptionsTable = ({
  rows,
  noOptions
}: {
  rows: readonly OptionsRow[];
  noOptions: readonly NoOptionsRow[];
}): string =>
  'method | takes options | its options reach | TxOptions fields used | other keys read | sets itself | handed through\n' +
  rows
    .map((r) =>
      [
        r.name,
        'yes' + (r.last ? '' : ' (not last)'),
        sinkKind(r) || '-',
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
  '\n';
