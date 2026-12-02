#!/usr/bin/env node
// Build step: every sentence a reader can see about which chain id a write uses or is
// checked against is tied to a fact read from the source.
//
// Usage: node checks/check-chain-id-sentences.mjs <packageDir> <typescript dir> <siteDir> <table file>
//
// 1. The facts, each tested on the source; a fact that no longer holds fails the build,
//    as does a sentence that rests on it. Written to the table file with every place a
//    ContractCaller is built and what chain id it is given.
// 2. Every sentence of every built page (prose, snippets expanded, code left out) that
//    holds "chain id", chainId, chainIds, "network's own", "another / other / wrong /
//    different chain" or "IDs" must match one of the sentence rules below. Each rule
//    names the facts the sentence rests on, or says why the sentence is not about which
//    chain id a write uses. A sentence no rule matches fails the build.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const [, , pkg, tsDir, siteDir, tableFile] = process.argv;
const ts = createRequire(import.meta.url)(tsDir);
const T = String.fromCharCode(96);
const FENCE = T.repeat(3);
const src = (f) => fs.readFileSync(path.join(pkg, 'src', f), 'utf8');
const has = (f, s) => src(f).replace(/\s+/g, ' ').includes(s);
const srcFiles = fs
  .readdirSync(path.join(pkg, 'src'), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('abi' + path.sep))
  .sort();

// ---- where a ContractCaller is built, and the chain id it is given
const callers = [];
for (const rel of srcFiles) {
  const sf = ts.createSourceFile(rel, src(rel), ts.ScriptTarget.ES2022, true);
  (function visit(n) {
    if (
      ts.isNewExpression(n) &&
      n.expression.getText(sf) === 'ContractCaller' &&
      n.arguments?.[0] &&
      ts.isObjectLiteralExpression(n.arguments[0])
    ) {
      const props = n.arguments[0].properties;
      const direct = props.find((p) => p.name?.getText(sf) === 'chainId');
      const spread = props.find((p) => ts.isSpreadAssignment(p) && /chainId/.test(p.getText(sf)));
      // a spread of a local object, as in { ...shared, abi }: the chainId of that object
      const viaLocal = props
        .filter((p) => ts.isSpreadAssignment(p) && ts.isIdentifier(p.expression))
        .map(
          (p) =>
            new RegExp('const ' + p.expression.text + ' = \\{[^}]*\\bchainId: ([\\w.]+)').exec(
              src(rel)
            )?.[1]
        )
        .find(Boolean);
      const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      // the name the caller is kept under, to see what is called on it
      const holder = ts.isVariableDeclaration(n.parent)
        ? n.parent.name.getText(sf)
        : ts.isBinaryExpression(n.parent)
          ? n.parent.left.getText(sf).replace(/^this\./, '')
          : ts.isConditionalExpression(n.parent) && ts.isBinaryExpression(n.parent.parent)
            ? n.parent.parent.left.getText(sf).replace(/^this\./, '')
            : '?';
      const esc = holder.replace(/[#$]/g, (c) => '\\' + c);
      const sends = [
        ...src(rel).matchAll(
          new RegExp(
            '(?:this\\.)?' + esc + '\\.(write|prepareWrite|estimateGas)\\(([\\s\\S]{0,160})',
            'g'
          )
        )
      ];
      let given = direct
        ? ts.isPropertyAssignment(direct)
          ? direct.initializer.getText(sf)
          : 'chainId'
        : viaLocal
          ? viaLocal + ' (through a local object)'
          : undefined;
      let ok = given !== undefined;
      if (!ok && spread) {
        // given only when the config has one: every place that builds the owner must pass one
        const owner =
          n.parent &&
          (function up(x) {
            return !x ? undefined : ts.isClassDeclaration(x) ? x.name?.text : up(x.parent);
          })(n);
        const builds = srcFiles.flatMap((f) =>
          [...src(f).matchAll(new RegExp('new ' + owner + '\\(\\{([\\s\\S]*?)\\}\\)', 'g'))].map(
            (m) => [f, m[1]]
          )
        );
        ok = builds.length > 0 && builds.every(([, body]) => /\bchainId: \w+/.test(body));
        given =
          'the chainId of its config, which every place that builds a ' +
          owner +
          ' passes (' +
          builds.map(([f]) => f).join(', ') +
          ')' +
          (ok ? '' : ' -- NOT ALL');
      }
      if (!ok && sends.length === 0) {
        ok = true;
        given = 'none; only read() is called on it (' + holder + ')';
      }
      if (!ok && sends.every((m) => /pinChainId\(/.test(m[2]))) {
        ok = true;
        given =
          'none; every write and prepare through it sets options.chainId with pinChainId (' +
          sends.length +
          ' calls on ' +
          holder +
          ')';
      }
      callers.push({ rel, line, given: ok ? given : undefined });
    }
    n.forEachChild(visit);
  })(sf);
}
const rpcReads = []; // places outside the adapters and ContractCaller that ask an adapter for its chain id
for (const rel of srcFiles)
  if (
    !rel.startsWith('adapters' + path.sep) &&
    rel !== path.join('internal', 'contract-caller.ts') &&
    rel !== 'adapter.ts'
  ) {
    src(rel)
      .split('\n')
      .forEach((l, i) => {
        if (/\.getChainId\(\)/.test(l)) rpcReads.push(rel + ':' + (i + 1));
      });
  }
const FACTS = {
  precedence: [
    "a write uses options.chainId, else the chain id its ContractCaller was built with, else the adapter's",
    has(
      'internal/contract-caller.ts',
      'const chainId = options.chainId ?? this.pinnedChainId ?? (await this.getChainId());'
    )
  ],
  pinned: [
    'every ContractCaller that sends is built with a chain id, or its writes set one (' +
      callers.length +
      ' places, listed below)',
    callers.length > 0 && callers.every((c) => c.given !== undefined)
  ],
  posIds: [
    "POSClient: chainIds of the config, else the network's",
    has('pos-client.ts', 'const declared = config.chainIds;') &&
      has('pos-client.ts', 'const l1ChainId = declared?.parent ?? L1_CHAIN_ID[config.network];') &&
      has('pos-client.ts', 'const l2ChainId = declared?.child ?? L2_CHAIN_ID[config.network];')
  ],
  plasmaIds: [
    "PlasmaClient: chainIds of the config, else the network's",
    has('plasma/plasma-client.ts', 'const declared = config.chainIds;') &&
      has(
        'plasma/plasma-client.ts',
        'const l1ChainId = declared?.parent ?? L1_CHAIN_ID[network];'
      ) &&
      has('plasma/plasma-client.ts', 'const l2ChainId = declared?.child ?? L2_CHAIN_ID[network];')
  ],
  stakingIds: [
    "StakingClient: the network's Ethereum chain id, no chainIds in its config; a call's own chainId wins",
    has('staking/staking-client.ts', 'l1ChainId: L1_CHAIN_ID[config.network]') &&
      !/chainIds/.test(src('staking/staking-client.ts')) &&
      has(
        'staking/stake-manager.ts',
        'return { ...options, chainId: options?.chainId ?? l1ChainId };'
      )
  ],
  adapterCheck: [
    "each adapter's write compares the signing wallet's chain with the request's chain id (else the chain its client reads from) before it sends",
    ['viem.ts', 'ethers-v6.ts', 'ethers-v5.ts'].every(
      (f) =>
        /await this\.assertChainId\((wallet|signer), req\.chainId\);/.test(src('adapters/' + f)) &&
        has('adapters/' + f, 'const expected = requested ?? (await this.getChainId());')
    )
  ],
  rpcOnlyForMainnet: [
    "outside the adapters and ContractCaller, the RPC's chain id is asked for only by the depositWithGas methods, to refuse any chain but 1 (" +
      rpcReads.join(', ') +
      ')',
    rpcReads.length === 4 &&
      rpcReads.every((r) => /^(pos-client\.ts|pos\/erc20\.ts):/.test(r)) &&
      (src('pos-client.ts').match(/if \(chainId !== 1\)/g) ?? []).length === 2 &&
      (src('pos/erc20.ts').match(/if \(chainId !== 1\)/g) ?? []).length === 2
  ],
  prepareNoCheck: [
    'prepareWrite builds no chainId into its request',
    !/chainId/.test(
      src('internal/contract-caller.ts')
        .split('async prepareWrite(...params')[1]
        .split('private async estimateFor')[0]
    )
  ]
};
fs.writeFileSync(
  tableFile,
  'fact | holds\n' +
    Object.entries(FACTS)
      .map(([k, [text, ok]]) => k + ': ' + text + ' | ' + (ok ? 'yes' : 'NO'))
      .join('\n') +
    '\n\nwhere a ContractCaller is built | chain id it is given\n' +
    callers.map((c) => 'src/' + c.rel + ':' + c.line + ' | ' + (c.given ?? 'NONE')).join('\n') +
    '\n'
);
const failures = [];
for (const [k, [text, ok]] of Object.entries(FACTS))
  if (!ok) failures.push('the source no longer shows: ' + k + ' (' + text + ')');

// ---- the sentence rules: [pattern, facts it rests on] or [pattern, 'reason it is not about the chain id a write uses']
const RULES = [
  [
    /When omitted, the client's chain id for that chain is used: the one in .chainIds. of the client config when you set it there, otherwise the one of the client's .network./,
    ['precedence', 'pinned', 'posIds', 'plasmaIds', 'stakingIds']
  ],
  [
    /^Chain id the write must go to;$|^signing is refused when the wallet is on another chain\.$/,
    ['precedence', 'adapterCheck']
  ],
  [
    /is checked against these IDs, unless the call sets its own .chainId. in its options, which is then checked instead:/,
    ['precedence', 'pinned', 'posIds', 'adapterCheck']
  ],
  [
    /must be on .chainIds\.parent. and every write through .child. on .chainIds\.child., unless the call sets its own .chainId. in its options, which is then checked instead:/,
    ['precedence', 'pinned', 'plasmaIds', 'adapterCheck']
  ],
  [/^Chain IDs to use instead of the ones for .network., for forks and devnets\.$/, ['posIds']],
  [
    /^Chain ids to use instead of the .network. defaults, for a fork or devnet\.$|and .chainIds. \(.\{ parent, child \}. for a fork or devnet\)\.$/,
    ['plasmaIds']
  ],
  [
    /^The IDs that writes are checked against are never read from the RPC;$/,
    ['precedence', 'pinned', 'posIds']
  ],
  [
    /^only the .depositWithGas. and .depositEtherWithGas. methods and their .prepare\.\.\.. forms ask the Ethereum RPC for its chain id, to refuse any chain but 1\.$/,
    ['rpcOnlyForMainnet']
  ],
  [
    /^.chainId. defaults to Ethereum's \(Sepolia's on amoy\), so the send is refused if the wallet is on another chain\.$/,
    ['stakingIds', 'adapterCheck']
  ],
  [
    /so .from.,\s*.gasLimit., the fee fields, .nonce. and .chainId. change nothing in it/,
    ['prepareNoCheck']
  ],
  [/but estimates no gas and checks no chain ID\.$/, ['prepareNoCheck']],
  [
    /^Chain ID the transaction must be signed for\.$|^The write is refused before anything is sent if the signing wallet is on a different chain;$/,
    ['adapterCheck']
  ],
  [
    /The wallet is connected to a different chain than the call needs|The signing wallet is connected to a different chain than the one the write targets|the wallet is on the wrong chain/,
    ['adapterCheck']
  ],
  [/^Chain id the signing wallet reported\.$|^Chain id the write targets\.$/, ['adapterCheck']],
  [
    /^Chain id the Ethereum-side adapter reported;$|^On any other chain it rejects with a \[DepositError\] whose cause is \[OnlyAllowedOnMainnetError\]/,
    ['rpcOnlyForMainnet']
  ],
  [
    /^Chain id of the chain the write (targeted|targets)\.$|.info\.chainId. is the chain that refused them/,
    ['precedence']
  ],
  [/for a write, .chainId.;$/, ['precedence']],
  [
    /whatever the call knew, such as .tokenAddress., .chainId./,
    'a list of info fields of operation errors'
  ],
  [
    /.proofConcurrency. and .chainIds. must be positive integers|such as a .chainIds. entry/,
    'the validation of the config values'
  ],
  [
    /eip712Domain\.chainId|EIP-712 domain: its name, version, chain id|^\*\*Type:\*\* .\{ chainId: number;$/,
    "the chain id of the token's EIP-712 domain, read from the token"
  ],
  [/^\| .chainId.$/, 'the name of an info field in a table'],
  [
    /The chain ID, for example 1 for Ethereum mainnet or 137 for Polygon|request \('eth_chainId', \[\]\)/,
    "the Adapter interface's own getChainId and request"
  ],
  [/validator IDs/, 'validator ids']
];
const WORD =
  /[Cc]hain (id|ID)s?\b|chainIds?\b|network.s own|(another|other|wrong|different) chain|\bIDs\b|refuse any chain/;
let read = 0;
const seen = new Map();
for (const rel of fs
  .readdirSync(path.join(siteDir, 'tools'), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.mdx'))
  .sort()) {
  let page = fs.readFileSync(path.join(siteDir, 'tools', rel), 'utf8');
  const imports = new Map();
  for (const m of page.matchAll(/^import (\w+) from '(\/snippets\/[^']+\.mdx)';?$/gm))
    imports.set(m[1], path.join(siteDir, m[2]));
  page = page.replace(/^import \w+ from '\/snippets\/[^']+\.mdx';?$/gm, '');
  for (const [name, file] of imports)
    page = page.replace(new RegExp('<' + name + ' */>', 'g'), () => fs.readFileSync(file, 'utf8'));
  page = page.replace(/^---[\s\S]*?\n---\n/, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  page = page.replace(
    new RegExp('^( *)' + FENCE + '[^\\n]*\\n[\\s\\S]*?\\n\\1' + FENCE + ' *$', 'gm'),
    ''
  );
  const text = page
    .replace(/<[^>]+>/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/^#{1,4} .*$/gm, '')
    .replace(/\s+/g, ' ');
  for (const s of text
    .split(/(?<=[.;])\s+|\s\|\s/)
    .map((x) => x.trim())
    .filter(Boolean)) {
    if (!WORD.test(s)) continue;
    read += 1;
    const where = 'tools/' + rel.replace(/\.mdx$/, '');
    if (/network.s own chain id/.test(s))
      failures.push(
        where +
          ': says the network\'s own chain id is used; chainIds of the client config comes first :: "' +
          s.slice(0, 160) +
          '"'
      );
    const rule = RULES.find(([re]) => re.test(s));
    if (!rule) {
      failures.push(
        where +
          ': a sentence about a chain id that no rule of this check covers :: "' +
          s.slice(0, 200) +
          '"'
      );
      continue;
    }
    const basis = Array.isArray(rule[1]) ? rule[1] : undefined;
    if (basis)
      for (const k of basis)
        if (!FACTS[k][1])
          failures.push(
            where +
              ': rests on a fact the source no longer shows (' +
              k +
              ') :: "' +
              s.slice(0, 160) +
              '"'
          );
    const verdict = basis
      ? 'rests on: ' + basis.join(', ')
      : 'not about the chain id a write uses: ' + rule[1];
    seen.set(s, {
      pages: [...(seen.get(s)?.pages ?? []), rel.split('/').pop().replace('.mdx', '')],
      verdict
    });
  }
}
fs.appendFileSync(
  tableFile,
  '\nsentence | pages | what it rests on\n' +
    [...seen]
      .map(([s, v]) => s + ' | ' + [...new Set(v.pages)].join(', ') + ' | ' + v.verdict)
      .join('\n') +
    '\n'
);
console.log(
  'chain-id sentences: ' +
    Object.keys(FACTS).length +
    ' facts tested on the source, ' +
    callers.length +
    ' ContractCaller constructions listed (' +
    tableFile +
    ')'
);
console.log(
  'chain-id sentences: ' +
    read +
    ' sentences read (' +
    seen.size +
    ' distinct), each matched to a rule'
);
const unique = [...new Set(failures)];
if (unique.length > 0) {
  console.error(unique.length + ' failures:\n' + unique.join('\n'));
  process.exit(1);
}
