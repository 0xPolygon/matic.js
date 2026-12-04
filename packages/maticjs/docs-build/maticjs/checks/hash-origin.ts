// Every transaction hash an example or a page passes to the SDK is shown to come from a
// receipt.
//
// The rule is on TxResult: for anything done with a transaction later, use
// transactionHash of the receipt confirmed() resolves with, never the hash field of what
// the write returned (after a re-send with a higher fee that hash is never mined).
//
// Which calls are checked. The list is read from the package's own declarations: every
// method that has a parameter with "hash" in its name, and every method that takes an
// object type with such a field. The methods of Adapter are left out: a reader does not
// call them.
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
//
// Kept in one file: makeChecker is one closure whose rules share the list of hash methods
// and the declarations of the block being read.
import type {
  ArrowFunction,
  BinaryExpression,
  BindingElement,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  Node,
  ParameterDeclaration,
  VariableDeclaration
} from 'typescript';

import {
  createSourceFile,
  getLeadingCommentRanges,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isCallExpression,
  isConditionalExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionLike,
  isIdentifier,
  isNonNullExpression,
  isObjectLiteralExpression,
  isParameter,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isStatement,
  isStringLiteralLike,
  isVariableDeclaration,
  ScriptTarget,
  SyntaxKind
} from 'typescript';

import type { Failure } from '../../lib/report.ts';
import type {
  ProjectJson,
  ReflectionJson,
  SignatureJson,
  TypeJson
} from '../../lib/typedoc-json.ts';

import { walkReflections } from '../../lib/typedoc-json.ts';

const ADAPTER_METHODS = new Set(['getTransaction', 'getTransactionReceipt', 'getTransactionCount']);

// What one parameter of a method takes: string is true when the parameter itself is a hash;
// fields are the hash fields of an object parameter.
export type HashParameter = { string: boolean; fields: string[] };
// Method name -> parameter index -> what that parameter takes.
export type HashMethods = Map<string, Map<number, HashParameter>>;

// The children of a reflection, or else of the object literal its type declares.
const childrenOf = (node: ReflectionJson) => {
  const own = 'children' in node ? node.children : undefined;
  if (own !== undefined) return own;
  const type = 'type' in node ? node.type : undefined;
  return type?.type === 'reflection' ? type.declaration.children : undefined;
};

const typeName = (type: TypeJson | undefined): string | undefined =>
  type !== undefined && 'name' in type && typeof type.name === 'string' ? type.name : undefined;

export const hashMethods = ({ project }: { project: ProjectJson }): HashMethods => {
  // Type name -> names of its hash fields.
  const objectTypes = new Map<string, string[]>();
  const signatures: SignatureJson[] = [];
  walkReflections({
    root: project,
    context: undefined,
    visit: ({ node }) => {
      const children = childrenOf(node);
      if (children !== undefined) {
        const fields = children
          .filter((c) => /hash/i.test(c.name) && c.signatures === undefined)
          .map((c) => c.name);
        if (fields.length > 0) objectTypes.set(node.name, fields);
      }
      if (node.variant === 'declaration' && node.signatures !== undefined)
        signatures.push(...node.signatures);
      return undefined;
    }
  });
  const methods: HashMethods = new Map();
  for (const s of signatures) {
    if (ADAPTER_METHODS.has(s.name) || /^(constructor|new )/.test(s.name)) continue;
    (s.parameters ?? []).forEach((p, i) => {
      const name = typeName(p.type);
      const string = /hash/i.test(p.name) && (name === 'string' || name === 'Hex');
      const fields =
        p.type?.type === 'reference' && name !== undefined && /Params?$/.test(name)
          ? objectTypes.get(name)
          : undefined;
      if (!string && !fields) return;
      const byIndex = methods.get(s.name) ?? new Map<number, HashParameter>();
      methods.set(s.name, byIndex);
      const at = byIndex.get(i) ?? { string: false, fields: [] };
      byIndex.set(i, {
        string: at.string || string,
        fields: [...new Set([...at.fields, ...(fields ?? [])])]
      });
    });
  }
  return methods;
};

export type CheckResult = { calls: number; failures: Failure[] };

export type HashChecker = {
  // One program: an example file, or a code block. file names it in a failure, and block,
  // when given, says which block of the page it is.
  checkProgram: (input: { code: string; file: string; block?: string }) => CheckResult;
  // Prose, or the text of a source comment: a call written out with the hash a write
  // returned.
  checkProse: (input: { text: string; file: string }) => CheckResult;
};

type FunctionNode = ArrowFunction | FunctionExpression | FunctionDeclaration;
type Assignment = VariableDeclaration | BindingElement | ParameterDeclaration | BinaryExpression;

// The expression under parentheses, casts, non-null marks and await.
const unwrap = (node: Expression): Expression => {
  let e = node;
  while (
    isParenthesizedExpression(e) ||
    isAsExpression(e) ||
    isNonNullExpression(e) ||
    isAwaitExpression(e) ||
    isSatisfiesExpression(e)
  )
    e = e.expression;
  return e;
};

export const makeChecker = ({ methods }: { methods: HashMethods }): HashChecker => {
  const checkProgram = ({
    code,
    file,
    block
  }: {
    code: string;
    file: string;
    block?: string;
  }): CheckResult => {
    const sf = createSourceFile('block.ts', code, ScriptTarget.ES2022, true);
    const declarations = new Map<string, Assignment[]>(); // name -> nodes that give it a value
    const functions = new Map<string, FunctionNode>();
    let writesReceiptHash = false;
    const add = ({ name, node }: { name: string; node: Assignment }): void => {
      declarations.set(name, [...(declarations.get(name) ?? []), node]);
    };
    const collect = (n: Node): void => {
      if (isVariableDeclaration(n) && isIdentifier(n.name)) {
        const init = n.initializer && unwrap(n.initializer);
        if (init && (isArrowFunction(init) || isFunctionExpression(init)))
          functions.set(n.name.text, init);
        else add({ name: n.name.text, node: n });
      } else if (isVariableDeclaration(n)) {
        const names = (b: Node): void => {
          if (isBindingElement(b) && isIdentifier(b.name)) add({ name: b.name.text, node: b });
          else b.forEachChild(names);
        };
        n.name.forEachChild(names);
      } else if (isParameter(n) && isIdentifier(n.name)) add({ name: n.name.text, node: n });
      else if (isFunctionDeclaration(n) && n.name) functions.set(n.name.text, n);
      else if (
        isBinaryExpression(n) &&
        n.operatorToken.kind === SyntaxKind.EqualsToken &&
        isIdentifier(n.left)
      )
        add({ name: n.left.text, node: n });
      else if (isCallExpression(n)) {
        const callee = n.expression.getText(sf);
        const value = n.arguments[1] === undefined ? undefined : unwrap(n.arguments[1]);
        if (
          (callee === 'writeFileSync' || callee === 'localStorage.setItem') &&
          value !== undefined &&
          isPropertyAccessExpression(value) &&
          value.name.text === 'transactionHash'
        )
          writesReceiptHash = true;
      }
      n.forEachChild(collect);
    };
    collect(sf);
    const commentAbove = (node: Node): string => {
      let s = node;
      while (!isStatement(s) && s.parent !== undefined) s = s.parent;
      return (getLeadingCommentRanges(code, s.getFullStart()) ?? [])
        .map((r) => code.slice(r.pos, r.end))
        .join('\n');
    };
    const isSaved = (e: Expression): boolean => {
      const t = e.getText(sf);
      return (
        isStringLiteralLike(e) ||
        /^process\.env\./.test(t) ||
        /^localStorage\.getItem\(/.test(t) ||
        /^readFileSync\(/.test(t)
      );
    };
    // The return expressions of a function, not those of the functions nested in it.
    const returnsOf = (fn: FunctionNode): Expression[] => {
      if (fn.body !== undefined && !isBlock(fn.body)) return [fn.body];
      const returns: Expression[] = [];
      const find = (n: Node): void => {
        if (n !== fn && isFunctionLike(n)) return;
        if (isReturnStatement(n) && n.expression) returns.push(n.expression);
        n.forEachChild(find);
      };
      find(fn);
      return returns;
    };
    // undefined when the expression is accepted, else the reason it is not. at is the node
    // whose leading comment may name the receipt.
    const origin = ({
      expr,
      seen,
      at
    }: {
      expr: Expression;
      seen: Set<string>;
      at: Node;
    }): string | undefined => {
      const e = unwrap(expr);
      if (e.kind === SyntaxKind.NullKeyword || (isIdentifier(e) && e.text === 'undefined'))
        return undefined;
      if (isPropertyAccessExpression(e) && e.name.text === 'transactionHash') return undefined;
      if (isPropertyAccessExpression(e) && e.name.text === 'hash')
        return e.getText(sf) + " is the hash a write returned, not the receipt's transactionHash";
      if (isConditionalExpression(e))
        return origin({ expr: e.whenTrue, seen, at }) ?? origin({ expr: e.whenFalse, seen, at });
      if (
        isCallExpression(e) &&
        isPropertyAccessExpression(e.expression) &&
        e.expression.name.text === 'trim'
      )
        return origin({ expr: e.expression.expression, seen, at });
      if (isSaved(e)) {
        if (writesReceiptHash) return undefined;
        const c = commentAbove(at);
        if (/receipt/i.test(c) && /transactionHash/.test(c)) return undefined;
        return (
          e.getText(sf).slice(0, 60) +
          " is a saved value, and the block neither writes a receipt's transactionHash to a store nor says in a comment above that it is one"
        );
      }
      if (isCallExpression(e) && isIdentifier(e.expression)) {
        const name = e.expression.text;
        const fn = functions.get(name);
        if (fn !== undefined) {
          if (seen.has('fn ' + name)) return undefined;
          seen.add('fn ' + name);
          const returns = returnsOf(fn);
          if (returns.length === 0) return name + '() returns nothing';
          for (const r of returns) {
            const why = origin({ expr: r, seen, at: r });
            if (why) return 'via ' + name + '(): ' + why;
          }
          return undefined;
        }
      }
      if (isIdentifier(e)) {
        if (seen.has(e.text)) return undefined;
        seen.add(e.text);
        const given = declarations.get(e.text);
        if (!given) return e.text + ' is not given a value in the block';
        for (const d of given) {
          if (isParameter(d) || isBindingElement(d))
            return (
              e.text +
              ' is a parameter or a destructured name, and the block does not show where its value comes from'
            );
          const value = isBinaryExpression(d) ? d.right : d.initializer;
          if (!value) return e.text + ' is declared without a value';
          const why = origin({ expr: value, seen, at: d });
          if (why) return why;
        }
        return undefined;
      }
      return e.getText(sf).slice(0, 60) + ' is not a value this check can follow to a receipt';
    };
    const failures: Failure[] = [];
    const where = block === undefined ? '' : 'block ' + block + ', ';
    const fail = ({ rule, line, message }: { rule: string; line: number; message: string }) => {
      failures.push({ file, rule, message: where + 'line ' + line + ': ' + message });
    };
    let calls = 0;
    const visit = (n: Node): void => {
      const name =
        isCallExpression(n) && isPropertyAccessExpression(n.expression)
          ? n.expression.name.text
          : undefined;
      const what = name === undefined ? undefined : methods.get(name);
      if (name !== undefined && what !== undefined && isCallExpression(n)) {
        for (const [i, takes] of what) {
          const given = n.arguments[i];
          if (given === undefined) continue;
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          const arg = unwrap(given);
          if (isObjectLiteralExpression(arg)) {
            if (takes.fields.length === 0) {
              calls += 1;
              fail({
                rule: 'hash-object-argument',
                line,
                message: name + '(...) is given an object where a hash is expected'
              });
            }
            for (const p of arg.properties) {
              const key = p.name?.getText(sf);
              if (key === undefined || !takes.fields.includes(key)) continue;
              calls += 1;
              const value = isShorthandPropertyAssignment(p)
                ? p.name
                : isPropertyAssignment(p)
                  ? p.initializer
                  : undefined;
              const why =
                value !== undefined
                  ? origin({ expr: value, seen: new Set(), at: n })
                  : key + ' is not a plain property';
              if (why)
                fail({ rule: 'hash-origin', line, message: name + '({ ' + key + ' }): ' + why });
            }
          } else if (takes.string) {
            calls += 1;
            const why = origin({ expr: given, seen: new Set(), at: n });
            if (why) fail({ rule: 'hash-origin', line, message: name + '(...): ' + why });
          } else {
            calls += 1;
            fail({
              rule: 'hash-fields-unfollowed',
              line,
              message: name + '(...) is given its fields in a value this check cannot follow'
            });
          }
        }
      }
      n.forEachChild(visit);
    };
    visit(sf);
    return { calls, failures };
  };

  // A call written out in prose or in a source comment with the hash a write returned.
  const names = [...methods.keys()].join('|');
  const proseRe = new RegExp('\\b(' + names + ')\\(\\s*([^()]*?)\\s*\\)', 'g');
  const checkProse = ({ text, file }: { text: string; file: string }): CheckResult => {
    const failures: Failure[] = [];
    let calls = 0;
    for (const m of text.matchAll(proseRe)) {
      calls += 1;
      for (const arg of (m[2] ?? '').split(',').map((a) => a.trim())) {
        if (/^(\w+\.)?(hash|txHash)$/i.test(arg))
          failures.push({
            file,
            rule: 'hash-in-prose',
            message:
              '"' +
              m[0] +
              '": the argument is written as the hash a write returned; name the receipt\'s transactionHash'
          });
      }
    }
    return { calls, failures };
  };

  return { checkProgram, checkProse };
};
