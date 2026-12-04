// The facts about which chain id a write uses or is checked against, each tested on the
// source. A fact that does not hold fails the build, as does every sentence of the pages
// that rests on it (chain-id-sentences.ts). The table a person reads lists the facts and
// every place a ContractCaller is built with the chain id it is given.
//
// The source is read through a function, so that a test can hand the facts a changed source
// and see the fact fail.
//
// Its length is the list of facts in testFacts: each holds its own test on the source.
import type { Node, SourceFile } from 'typescript';

import {
  createSourceFile,
  forEachChild,
  isBinaryExpression,
  isClassDeclaration,
  isConditionalExpression,
  isIdentifier,
  isNewExpression,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isSpreadAssignment,
  isVariableDeclaration,
  ScriptTarget
} from 'typescript';

// Reads a source file by its path relative to src, with "/" separators. Gives undefined when
// there is no such file, which makes every fact that reads it fail.
export type SourceReader = (file: string) => string | undefined;

export type FactName =
  | 'precedence'
  | 'pinned'
  | 'posIds'
  | 'plasmaIds'
  | 'stakingIds'
  | 'adapterCheck'
  | 'rpcOnlyForMainnet'
  | 'prepareNoCheck';

export type Fact = { name: FactName; holds: boolean; detail: string };

export type ContractCallerSite = {
  // Relative to src, with "/" separators.
  file: string;
  line: number;
  // The chain id the caller is given, or undefined when it is given none and sends.
  given: string | undefined;
};

// The files of src the facts read: the TypeScript source, without tests and generated ABIs.
export const isFactSource = (file: string): boolean =>
  file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.startsWith('abi/');

const readOrEmpty = ({ readSource, file }: { readSource: SourceReader; file: string }): string =>
  readSource(file) ?? '';

// Whether the file holds the text, with every run of white space read as one space.
const has = ({
  readSource,
  file,
  text
}: {
  readSource: SourceReader;
  file: string;
  text: string;
}): boolean => {
  const source = readSource(file);
  return source !== undefined && source.replace(/\s+/g, ' ').includes(text);
};

const enclosingClassName = (node: Node | undefined): string | undefined =>
  node === undefined
    ? undefined
    : isClassDeclaration(node)
      ? node.name?.text
      : enclosingClassName(node.parent);

// The name the caller is kept under, to see what is called on it.
const holderOf = ({ node, sf }: { node: Node; sf: SourceFile }): string => {
  const parent = node.parent;
  if (isVariableDeclaration(parent)) return parent.name.getText(sf);
  if (isBinaryExpression(parent)) return parent.left.getText(sf).replace(/^this\./, '');
  if (isConditionalExpression(parent) && isBinaryExpression(parent.parent))
    return parent.parent.left.getText(sf).replace(/^this\./, '');
  return '?';
};

// Every place a ContractCaller is built, and the chain id it is given: in its options, through
// a spread of a local object, or through the config of the class that builds it when every
// place that builds that class passes one. A caller that is given none is still safe when it
// only reads, or when every write and prepare through it pins the chain id itself.
export const findContractCallers = ({
  readSource,
  sourceFiles
}: {
  readSource: SourceReader;
  sourceFiles: readonly string[];
}): ContractCallerSite[] => {
  const callers: ContractCallerSite[] = [];
  for (const file of sourceFiles) {
    const text = readOrEmpty({ readSource, file });
    const sf = createSourceFile(file, text, ScriptTarget.ES2022, true);
    const visit = (n: Node): void => {
      const options = isNewExpression(n) ? n.arguments?.[0] : undefined;
      if (
        isNewExpression(n) &&
        n.expression.getText(sf) === 'ContractCaller' &&
        options !== undefined &&
        isObjectLiteralExpression(options)
      ) {
        const props = options.properties;
        const direct = props.find((p) => p.name?.getText(sf) === 'chainId');
        const spread = props.find((p) => isSpreadAssignment(p) && /chainId/.test(p.getText(sf)));
        // a spread of a local object, as in { ...shared, abi }: the chainId of that object
        const viaLocal = props
          .map((p) =>
            isSpreadAssignment(p) && isIdentifier(p.expression)
              ? new RegExp('const ' + p.expression.text + ' = \\{[^}]*\\bchainId: ([\\w.]+)').exec(
                  text
                )?.[1]
              : undefined
          )
          .find(Boolean);
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const holder = holderOf({ node: n, sf });
        const esc = holder.replace(/[#$]/g, (c) => '\\' + c);
        const sends = [
          ...text.matchAll(
            new RegExp(
              '(?:this\\.)?' + esc + '\\.(write|prepareWrite|estimateGas)\\(([\\s\\S]{0,160})',
              'g'
            )
          )
        ];
        let given =
          direct !== undefined
            ? isPropertyAssignment(direct)
              ? direct.initializer.getText(sf)
              : 'chainId'
            : viaLocal !== undefined
              ? viaLocal + ' (through a local object)'
              : undefined;
        let ok = given !== undefined;
        if (!ok && spread !== undefined) {
          // given only when the config has one: every place that builds the owner must pass one
          const owner = enclosingClassName(n);
          const builds =
            owner === undefined
              ? []
              : sourceFiles.flatMap((f) =>
                  [
                    ...readOrEmpty({ readSource, file: f }).matchAll(
                      new RegExp('new ' + owner + '\\(\\{([\\s\\S]*?)\\}\\)', 'g')
                    )
                  ].map((m) => ({ file: f, body: m[1] ?? '' }))
                );
          ok = builds.length > 0 && builds.every(({ body }) => /\bchainId: \w+/.test(body));
          given =
            'the chainId of its config, which every place that builds a ' +
            (owner ?? '?') +
            ' passes (' +
            builds.map((b) => b.file).join(', ') +
            ')' +
            (ok ? '' : ' -- NOT ALL');
        }
        if (!ok && sends.length === 0) {
          ok = true;
          given = 'none; only read() is called on it (' + holder + ')';
        }
        if (!ok && sends.every((m) => /pinChainId\(/.test(m[2] ?? ''))) {
          ok = true;
          given =
            'none; every write and prepare through it sets options.chainId with pinChainId (' +
            String(sends.length) +
            ' calls on ' +
            holder +
            ')';
        }
        callers.push({ file, line, given: ok ? given : undefined });
      }
      forEachChild(n, visit);
    };
    visit(sf);
  }
  return callers;
};

// Places outside the adapters and ContractCaller that ask an adapter for its chain id, as
// "file:line".
const rpcChainIdReads = ({
  readSource,
  sourceFiles
}: {
  readSource: SourceReader;
  sourceFiles: readonly string[];
}): string[] =>
  sourceFiles
    .filter(
      (file) =>
        !file.startsWith('adapters/') &&
        file !== 'internal/contract-caller.ts' &&
        file !== 'adapter.ts'
    )
    .flatMap((file) =>
      readOrEmpty({ readSource, file })
        .split('\n')
        .flatMap((l, i) => (/\.getChainId\(\)/.test(l) ? [file + ':' + String(i + 1)] : []))
    );

const countOf = ({ text, pattern }: { text: string; pattern: RegExp }): number =>
  (text.match(pattern) ?? []).length;

// The facts, in the order the table lists them.
export const testFacts = ({
  readSource,
  sourceFiles
}: {
  readSource: SourceReader;
  sourceFiles: readonly string[];
}): Fact[] => {
  const callers = findContractCallers({ readSource, sourceFiles });
  const rpcReads = rpcChainIdReads({ readSource, sourceFiles });
  const holds = ({ file, text }: { file: string; text: string }): boolean =>
    has({ readSource, file, text });
  const read = (file: string): string => readOrEmpty({ readSource, file });
  const prepareWrite = read('internal/contract-caller.ts')
    .split('async prepareWrite(...params')[1]
    ?.split('private async estimateFor')[0];
  return [
    {
      name: 'precedence',
      detail:
        "a write uses options.chainId, else the chain id its ContractCaller was built with, else the adapter's",
      holds: holds({
        file: 'internal/contract-caller.ts',
        text: 'const chainId = options.chainId ?? this.pinnedChainId ?? (await this.getChainId());'
      })
    },
    {
      name: 'pinned',
      detail:
        'every ContractCaller that sends is built with a chain id, or its writes set one (' +
        String(callers.length) +
        ' places, listed below)',
      holds: callers.length > 0 && callers.every((c) => c.given !== undefined)
    },
    {
      name: 'posIds',
      detail: "POSClient: chainIds of the config, else the network's",
      holds:
        holds({ file: 'pos-client.ts', text: 'const declared = config.chainIds;' }) &&
        holds({
          file: 'pos-client.ts',
          text: 'const l1ChainId = declared?.parent ?? L1_CHAIN_ID[config.network];'
        }) &&
        holds({
          file: 'pos-client.ts',
          text: 'const l2ChainId = declared?.child ?? L2_CHAIN_ID[config.network];'
        })
    },
    {
      name: 'plasmaIds',
      detail: "PlasmaClient: chainIds of the config, else the network's",
      holds:
        holds({ file: 'plasma/plasma-client.ts', text: 'const declared = config.chainIds;' }) &&
        holds({
          file: 'plasma/plasma-client.ts',
          text: 'const l1ChainId = declared?.parent ?? L1_CHAIN_ID[network];'
        }) &&
        holds({
          file: 'plasma/plasma-client.ts',
          text: 'const l2ChainId = declared?.child ?? L2_CHAIN_ID[network];'
        })
    },
    {
      name: 'stakingIds',
      detail:
        "StakingClient: the network's Ethereum chain id, no chainIds in its config; a call's own chainId wins",
      holds:
        holds({
          file: 'staking/staking-client.ts',
          text: 'l1ChainId: L1_CHAIN_ID[config.network]'
        }) &&
        !/chainIds/.test(read('staking/staking-client.ts')) &&
        holds({
          file: 'staking/stake-manager.ts',
          text: 'return { ...options, chainId: options?.chainId ?? l1ChainId };'
        })
    },
    {
      name: 'adapterCheck',
      detail:
        "each adapter's write compares the signing wallet's chain with the request's chain id (else the chain its client reads from) before it sends",
      holds: ['viem.ts', 'ethers-v6.ts', 'ethers-v5.ts'].every(
        (f) =>
          /await this\.assertChainId\((wallet|signer), req\.chainId\);/.test(
            read('adapters/' + f)
          ) &&
          holds({
            file: 'adapters/' + f,
            text: 'const expected = requested ?? (await this.getChainId());'
          })
      )
    },
    {
      name: 'rpcOnlyForMainnet',
      detail:
        "outside the adapters and ContractCaller, the RPC's chain id is asked for only by the depositWithGas methods, to refuse any chain but 1 (" +
        rpcReads.join(', ') +
        ')',
      holds:
        rpcReads.length === 4 &&
        rpcReads.every((r) => /^(pos-client\.ts|pos\/erc20\.ts):/.test(r)) &&
        countOf({ text: read('pos-client.ts'), pattern: /if \(chainId !== 1\)/g }) === 2 &&
        countOf({ text: read('pos/erc20.ts'), pattern: /if \(chainId !== 1\)/g }) === 2
    },
    {
      name: 'prepareNoCheck',
      detail: 'prepareWrite builds no chainId into its request',
      holds: prepareWrite !== undefined && !/chainId/.test(prepareWrite)
    }
  ];
};

// The first two parts of the table a person reads: each fact and whether it holds, then
// every place a ContractCaller is built and the chain id it is given.
export const factTable = ({
  facts,
  callers
}: {
  facts: readonly Fact[];
  callers: readonly ContractCallerSite[];
}): string =>
  'fact | holds\n' +
  facts.map((f) => f.name + ': ' + f.detail + ' | ' + (f.holds ? 'yes' : 'NO')).join('\n') +
  '\n\nwhere a ContractCaller is built | chain id it is given\n' +
  callers
    .map((c) => 'src/' + c.file + ':' + String(c.line) + ' | ' + (c.given ?? 'NONE'))
    .join('\n') +
  '\n';
