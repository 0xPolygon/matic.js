/**
 * Unit tests for the text the meta sync renders itself.
 *
 * The pull-request step commits and publishes only what these functions
 * produce, so each rule that decides a level, a listed item or a refusal
 * gets a case that flips the result if the rule is broken. The real-shaped
 * pair is the 1.1.1 -> 1.2.1 change of the StakeManager and StateReceiver
 * ABIs, cut down to the items that moved plus one that only changed format.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { renderAbiFile } from '../../scripts/abi-file-format.mjs';

interface Item {
  kind: string;
  signature: string;
}
interface Summary {
  added: Item[];
  removed: Item[];
  changed: Item[];
  formatOnly: number;
}
interface Contract {
  name: string;
  summary: Summary;
}
interface RenderModule {
  summarizeAbiChange: (params: { baseText: string; newText: string }) => Summary;
  deriveBump: (params: { contracts: Contract[] }) => 'empty' | 'patch' | 'minor';
  renderChangeset: (params: { target: string; bump: string }) => string;
  renderPrBody: (params: {
    from: string;
    to: string;
    bump: string;
    contracts: Contract[];
  }) => string;
}
interface PrepareModule {
  buildChangeset: (params: { target: string; abiChanged: boolean; diff: object }) => string;
}
interface DiffModule {
  diffAbis: (params: { beforeDir: string; afterDir: string }) => Promise<{
    onlyBefore: string[];
    onlyAfter: string[];
    contracts: Record<
      string,
      { added: Item[]; removed: Item[]; changed: Item[]; formatOnly: number }
    >;
  }>;
}

const base = new URL('../../../../.github/scripts/meta-sync/', import.meta.url);
const { deriveBump, renderChangeset, renderPrBody, summarizeAbiChange }: RenderModule =
  await import(new URL('render.mjs', base).href);
const { buildChangeset }: PrepareModule = await import(new URL('prepare.mjs', base).href);
const { diffAbis }: DiffModule = await import(
  new URL('../../../packages/maticjs/scripts/abi-diff.mjs', base).href
);

const SPECIFIER = '@polygonlabs/meta/abi/mainnet/v1/pos/ChildERC20';
const file = (abi: unknown) => renderAbiFile({ specifier: SPECIFIER, name: 'ChildERC20', abi });
const change = ({ before, after }: { before: unknown; after: unknown }) =>
  summarizeAbiChange({ baseText: file(before), newText: file(after) });
const signatures = (items: Item[]) => items.map((i) => `${i.kind} ${i.signature}`);

const param = (type: string, name = '') => ({ name, type, internalType: type });
const fn = ({
  name,
  inputs = [],
  outputs = [],
  stateMutability = 'nonpayable'
}: {
  name: string;
  inputs?: unknown[];
  outputs?: unknown[];
  stateMutability?: string;
}) => ({ type: 'function', name, inputs, outputs, stateMutability });

const real: Record<'StakeManager' | 'StateReceiver', { base: unknown[]; new: unknown[] }> =
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../fixtures/meta-sync/real-shaped-abis.json', import.meta.url)),
      'utf8'
    )
  );

const scratch = mkdtempSync(join(tmpdir(), 'meta-sync-render-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('summarizeAbiChange on the real 1.1.1 -> 1.2.1 shapes', () => {
  it('lists the removed and added StakeManager functions by canonical signature', () => {
    const summary = change({ before: real.StakeManager.base, after: real.StakeManager.new });
    expect(signatures(summary.removed)).to.have.length(14);
    expect(signatures(summary.removed)).to.include(
      'function dethroneAndStake(address,uint256,uint256,uint256,bool,bytes)'
    );
    expect(signatures(summary.added)).to.deep.equal([
      'function reinitializeValidatorState(uint256)'
    ]);
    expect(summary.changed).to.have.length(0);
    // currentEpoch() is spelled differently in the two releases, nothing more.
    expect(summary.formatOnly).to.equal(1);
  });

  it('lists the StateReceiver additions, including a fixed-size array parameter', () => {
    const summary = change({ before: real.StateReceiver.base, after: real.StateReceiver.new });
    expect(signatures(summary.added)).to.include(
      'function replayHistoricFailedStateSync(bytes32[16],uint256,uint256,address,bytes)'
    );
    expect(signatures(summary.added)).to.include('event StateCommitted(uint256,bool)');
    expect(summary.added.map((i) => i.signature)).to.include('constructor(address)');
    expect(signatures(summary.removed)).to.deep.equal(['function onStateReceive(uint256,bytes)']);
  });

  it('renders the whole pull request body for the StateReceiver change', () => {
    const summary = change({ before: real.StateReceiver.base, after: real.StateReceiver.new });
    expect(
      renderPrBody({
        from: '1.1.1',
        to: '1.2.1',
        bump: deriveBump({ contracts: [{ name: 'StateReceiver', summary }] }),
        contracts: [{ name: 'StateReceiver', summary }]
      })
    ).to.equal(
      [
        'Updates the build-time dependency `@polygonlabs/meta` from `1.1.1` to `1.2.1` and regenerates the',
        'vendored contract ABIs in `packages/maticjs/src/abi`.',
        '',
        '> [!NOTE]',
        '> **Removed or changed ABI items.** Check whether the SDK source uses any of them, fix the calling',
        '> code or confirm it is unaffected, and set the changeset level accordingly.',
        '',
        '## ABI changes',
        '',
        '| Contract | Added | Removed | Changed | Format only |',
        '|---|---|---|---|---|',
        '| `StateReceiver` | 13 | 1 | 0 | 3 |',
        '',
        '### `StateReceiver`',
        'Added',
        '- `event StateCommitted(uint256,bool)`',
        '- `event StateSyncReplay(uint256)`',
        '- `function TREE_DEPTH()`',
        '- `constructor(address)`',
        '- `function failedStateSyncs(uint256)`',
        '- `function failedStateSyncsRoot()`',
        '- `function leafCount()`',
        '- `function nullifier(bytes32)`',
        '- `function replayCount()`',
        '- `function replayFailedStateSync(uint256)`',
        '- `function replayHistoricFailedStateSync(bytes32[16],uint256,uint256,address,bytes)`',
        '- `function rootSetter()`',
        '- `function setRootAndLeafCount(bytes32,uint256)`',
        'Removed',
        '- `function onStateReceive(uint256,bytes)`',
        '',
        '## Changeset',
        '`minor` for `@polygonlabs/maticjs`, because the published ABI files lose or change an item, which breaks anyone using it through the `./abi` export (the major version is reserved for the SDK API). A person may still adjust the level.',
        '',
        '## Before merging',
        '- Read the removed and changed items, if any.',
        '- Mark the pull request ready; the automated review then runs.',
        '- This pull request was opened by automation and is never merged by it.',
        ''
      ].join('\n')
    );
  });
});

describe('summarizeAbiChange classification', () => {
  const f = fn({ name: 'f', inputs: [param('uint256', 'a')], outputs: [param('bool')] });

  it('reports an item with a new signature as added and the old one as removed', () => {
    const summary = change({
      before: [f],
      after: [fn({ name: 'f', inputs: [param('uint128', 'a')], outputs: [param('bool')] })]
    });
    expect(signatures(summary.added)).to.deep.equal(['function f(uint128)']);
    expect(signatures(summary.removed)).to.deep.equal(['function f(uint256)']);
  });

  it('reports the same signature with other outputs or mutability as changed', () => {
    for (const after of [
      fn({ name: 'f', inputs: [param('uint256', 'a')], outputs: [param('uint8')] }),
      fn({
        name: 'f',
        inputs: [param('uint256', 'a')],
        outputs: [param('bool')],
        stateMutability: 'view'
      })
    ]) {
      const summary = change({ before: [f], after: [after] });
      expect(signatures(summary.changed)).to.deep.equal(['function f(uint256)']);
      expect(summary.added).to.have.length(0);
      expect(summary.removed).to.have.length(0);
    }
  });

  it('reports a changed indexed flag or anonymous flag on an event as changed', () => {
    const event = ({ indexed, anonymous }: { indexed: boolean; anonymous: boolean }) => ({
      type: 'event',
      name: 'E',
      inputs: [{ ...param('address', 'who'), indexed }],
      anonymous
    });
    const original = event({ indexed: false, anonymous: false });
    for (const after of [
      event({ indexed: true, anonymous: false }),
      event({ indexed: false, anonymous: true })
    ]) {
      expect(signatures(change({ before: [original], after: [after] }).changed)).to.deep.equal([
        'event E(address)'
      ]);
    }
  });

  it('keys a tuple by its canonical type and an error by its name', () => {
    const tuple = { name: 't', type: 'tuple[2][]', components: [param('address'), param('bytes')] };
    const summary = change({
      before: [],
      after: [
        fn({ name: 'g', inputs: [tuple] }),
        { type: 'error', name: 'Nope', inputs: [param('uint256')] }
      ]
    });
    expect(signatures(summary.added)).to.deep.equal([
      'error Nope(uint256)',
      'function g((address,bytes)[2][])'
    ]);
  });

  it('counts key order, internalType and legacy keys as format only', () => {
    const summary = change({
      before: [f],
      after: [
        {
          stateMutability: 'nonpayable',
          outputs: [{ type: 'bool', name: '', internalType: 'bool' }],
          inputs: [{ type: 'uint256', name: 'a', internalType: 'uint256' }],
          name: 'f',
          type: 'function',
          payable: false
        }
      ]
    });
    expect(summary).to.deep.equal({ added: [], removed: [], changed: [], formatOnly: 1 });
  });

  it('reports a renamed parameter, event parameter or tuple component as changed', () => {
    const tuple = (names: [string, string]) => ({
      name: 't',
      type: 'tuple',
      components: [param('address', names[0]), param('uint8', names[1])]
    });
    const event = (name: string) => ({
      type: 'event',
      name: 'E',
      inputs: [{ ...param('address', name), indexed: true }],
      anonymous: false
    });
    const nested = (name: string) =>
      fn({
        name: 'n',
        inputs: [{ name: 'outer', type: 'tuple[]', components: [tuple(['a', name])] }]
      });
    const cases: [string, unknown, unknown, string][] = [
      [
        'an input',
        f,
        fn({ name: 'f', inputs: [param('uint256', 'b')], outputs: [param('bool')] }),
        'function f(uint256)'
      ],
      [
        'an output',
        f,
        fn({ name: 'f', inputs: [param('uint256', 'a')], outputs: [param('bool', 'ok')] }),
        'function f(uint256)'
      ],
      ['an event parameter', event('who'), event('account'), 'event E(address)'],
      [
        'a tuple component',
        fn({ name: 'g', inputs: [tuple(['x', 'y'])] }),
        fn({ name: 'g', inputs: [tuple(['x', 'z'])] }),
        'function g((address,uint8))'
      ],
      ['a nested tuple component', nested('y'), nested('z'), 'function n(((address,uint8))[])']
    ];
    for (const [what, before, after, signature] of cases) {
      const summary = change({ before: [before], after: [after] });
      expect(signatures(summary.changed), what).to.deep.equal([signature]);
      expect(summary.formatOnly, what).to.equal(0);
    }
  });

  it('reads the legacy constant and payable keys as mutability', () => {
    const legacy = { type: 'function', name: 'f', inputs: [], outputs: [], constant: true };
    const summary = change({
      before: [legacy],
      after: [fn({ name: 'f', stateMutability: 'view' })]
    });
    expect(summary.changed).to.have.length(0);
    expect(summary.formatOnly).to.equal(1);
  });

  it('classifies the same way as abi-diff.mjs', async () => {
    const tuple = { name: 't', type: 'tuple', components: [param('address'), param('uint8')] };
    const before = [
      f,
      fn({ name: 'gone' }),
      fn({ name: 'moved', outputs: [param('bool')] }),
      fn({ name: 'same', inputs: [param('uint256', 'x')] }),
      fn({
        name: 'comp',
        inputs: [{ name: 't', type: 'tuple', components: [param('uint8', 'p')] }]
      }),
      { type: 'event', name: 'E', inputs: [{ ...param('address', 'who'), indexed: true }] },
      { type: 'constructor', inputs: [param('address')], stateMutability: 'nonpayable' }
    ];
    const after = [
      f,
      fn({ name: 'moved', outputs: [param('uint8')] }),
      fn({ name: 'same', inputs: [param('uint256', 'y')] }),
      fn({
        name: 'comp',
        inputs: [{ name: 't', type: 'tuple', components: [param('uint8', 'q')] }]
      }),
      { type: 'event', name: 'E', inputs: [{ ...param('address', 'account'), indexed: true }] },
      fn({ name: 'fresh', inputs: [tuple] }),
      { type: 'constructor', inputs: [param('address')], stateMutability: 'payable' }
    ];
    const dirs = ['before', 'after'].map((name) => {
      const dir = join(scratch, name);
      mkdirSync(dir);
      return dir;
    });
    writeFileSync(join(dirs[0] ?? '', 'ChildERC20.ts'), file(before));
    writeFileSync(join(dirs[1] ?? '', 'ChildERC20.ts'), file(after));
    const oracle = (await diffAbis({ beforeDir: dirs[0] ?? '', afterDir: dirs[1] ?? '' })).contracts
      .ChildERC20;
    const ours = change({ before, after });
    const pick = (items: Item[] | undefined) =>
      (items ?? []).map(({ kind, signature }) => ({ kind, signature }));
    expect(ours.added).to.deep.equal(pick(oracle?.added));
    expect(ours.removed).to.deep.equal(pick(oracle?.removed));
    expect(ours.changed).to.deep.equal(pick(oracle?.changed));
    expect(ours.formatOnly).to.equal(oracle?.formatOnly);
    // moved, same (renamed input), comp (renamed component), E (renamed event
    // parameter) and the constructor.
    expect(ours.changed).to.have.length(5);
  });
});

describe('deriveBump', () => {
  const summary = (partial: Partial<Summary>): Contract => ({
    name: 'X',
    summary: { added: [], removed: [], changed: [], formatOnly: 0, ...partial }
  });
  const item: Item = { kind: 'function', signature: 'f()' };

  it('is empty when no ABI file changed', () => {
    expect(deriveBump({ contracts: [] })).to.equal('empty');
  });
  it('is minor when an item is removed or changed', () => {
    expect(deriveBump({ contracts: [summary({ removed: [item] })] })).to.equal('minor');
    expect(deriveBump({ contracts: [summary({ changed: [item] })] })).to.equal('minor');
    expect(
      deriveBump({ contracts: [summary({ added: [item] }), summary({ removed: [item] })] })
    ).to.equal('minor');
  });
  it('is patch when items were only added or only the format moved', () => {
    expect(deriveBump({ contracts: [summary({ added: [item] })] })).to.equal('patch');
    expect(deriveBump({ contracts: [summary({ formatOnly: 3 })] })).to.equal('patch');
    expect(deriveBump({ contracts: [summary({})] })).to.equal('patch');
  });
});

describe('renderChangeset', () => {
  it('renders fixed wording for each bump', () => {
    expect(renderChangeset({ target: '1.2.1', bump: 'empty' })).to.equal('---\n---\n');
    expect(renderChangeset({ target: '1.2.1', bump: 'patch' })).to.equal(
      "---\n'@polygonlabs/maticjs': patch\n---\n\nUpdate the vendored contract ABIs to `@polygonlabs/meta` 1.2.1.\n\nThe published ABI files only gain items or change format.\n"
    );
    expect(renderChangeset({ target: '1.2.1', bump: 'minor' })).to.equal(
      "---\n'@polygonlabs/maticjs': minor\n---\n\nUpdate the vendored contract ABIs to `@polygonlabs/meta` 1.2.1.\n\nThe published ABI files remove or change at least one item.\n"
    );
  });
  it('refuses a target that is not a stable version and a bump that is not listed', () => {
    expect(() => renderChangeset({ target: '1.2.1\n@everyone', bump: 'patch' })).to.throw(/stable/);
    expect(() => renderChangeset({ target: '1.2.1', bump: 'major' })).to.throw(/bump/);
  });
});

describe('the preparing job and the pull-request step', () => {
  const item: Item = { kind: 'function', signature: 'f()' };
  const diffOf = (partial: Partial<Summary>) => ({
    onlyBefore: [],
    onlyAfter: [],
    contracts: { X: { added: [], removed: [], changed: [], formatOnly: 0, ...partial } }
  });
  it('write the same changeset for the same level', () => {
    const cases: [boolean, Partial<Summary>, string][] = [
      [false, {}, 'empty'],
      [true, { added: [item] }, 'patch'],
      [true, { formatOnly: 2 }, 'patch'],
      [true, { removed: [item] }, 'minor'],
      [true, { changed: [item] }, 'minor']
    ];
    for (const [abiChanged, partial, bump] of cases) {
      expect(buildChangeset({ target: '1.2.1', abiChanged, diff: diffOf(partial) })).to.equal(
        renderChangeset({ target: '1.2.1', bump })
      );
    }
  });
});

describe('a Plasma ABI change', () => {
  const KEY = 'plasma/ChildERC20';
  const plasmaFile = (abi: unknown) =>
    renderAbiFile({
      specifier: '@polygonlabs/meta/abi/mainnet/v1/plasma/ChildERC20',
      name: 'PlasmaChildERC20',
      abi
    });
  const before = [fn({ name: 'gone' }), fn({ name: 'kept' })];
  const after = [fn({ name: 'kept' }), fn({ name: 'fresh' })];

  it('is named, summarised and levelled the same by abi-diff.mjs and the pull-request step', async () => {
    const [beforeDir = '', afterDir = ''] = ['plasma-before', 'plasma-after'].map((name) => {
      const dir = join(scratch, name);
      mkdirSync(join(dir, 'plasma'), { recursive: true });
      return dir;
    });
    writeFileSync(join(beforeDir, 'plasma', 'ChildERC20.ts'), plasmaFile(before));
    writeFileSync(join(afterDir, 'plasma', 'ChildERC20.ts'), plasmaFile(after));
    const diff = await diffAbis({ beforeDir, afterDir });
    expect(Object.keys(diff.contracts)).to.deep.equal([KEY]);
    const summary = summarizeAbiChange({
      baseText: plasmaFile(before),
      newText: plasmaFile(after)
    });
    expect(summary.removed.map((i) => i.signature)).to.deep.equal(['gone()']);
    expect(diff.contracts[KEY]?.removed.map((i) => i.signature)).to.deep.equal(['gone()']);
    expect(summary.added.map((i) => i.signature)).to.deep.equal(['fresh()']);
    expect(diff.contracts[KEY]?.added.map((i) => i.signature)).to.deep.equal(['fresh()']);
    // The Plasma ABIs are exported at ./plasma/abi, so a removed item is minor like any other.
    const bump = deriveBump({ contracts: [{ name: KEY, summary }] });
    expect(bump).to.equal('minor');
    expect(buildChangeset({ target: '1.2.1', abiChanged: true, diff })).to.equal(
      renderChangeset({ target: '1.2.1', bump })
    );
    expect(
      renderPrBody({ from: '1.1.1', to: '1.2.1', bump, contracts: [{ name: KEY, summary }] })
    ).to.include(`### \`${KEY}\``);
  });

  it('is the only folder a contract name may carry', () => {
    const empty = { added: [], removed: [], changed: [], formatOnly: 0 };
    for (const name of ['plasma/sub/X', 'other/X', 'plasma/plasma/X', 'plasma/']) {
      expect(() =>
        renderPrBody({
          from: '1.1.1',
          to: '1.2.1',
          bump: 'patch',
          contracts: [{ name, summary: empty }]
        })
      ).to.throw(/name/);
    }
  });
});

describe('what may reach the pull request', () => {
  const hostileNames = [
    '@everyone',
    '[x](https://evil.example)',
    'a`b',
    'a\nb',
    'a b',
    'a-b',
    '1abc',
    ''
  ];
  it('refuses a function, event or error name outside the identifier grammar', () => {
    for (const name of hostileNames) {
      for (const type of ['function', 'event', 'error']) {
        expect(() =>
          change({ before: [], after: [{ type, name, inputs: [], outputs: [] }] })
        ).to.throw(/identifier/);
      }
    }
  });
  it('refuses a parameter type outside the Solidity type grammar', () => {
    for (const type of [
      '@everyone',
      '[x](https://evil.example)',
      'uint256\n',
      'uint7',
      'uint512',
      'bytes33',
      'bytes0',
      'fixed8x81',
      'mapping(uint256=>uint256)',
      'uint256[x]',
      'tuple[',
      'Address'
    ]) {
      expect(() =>
        change({ before: [], after: [fn({ name: 'f', inputs: [{ name: 'a', type }] })] })
      ).to.throw(/type grammar/);
    }
  });
  it('refuses a type in a parameter that is never rendered, such as an output', () => {
    expect(() =>
      change({
        before: [],
        after: [fn({ name: 'f', outputs: [{ name: '', type: '@everyone' }] })]
      })
    ).to.throw(/type grammar/);
  });
  it('refuses a tuple without components, a deeply nested tuple and an unknown item type', () => {
    expect(() =>
      change({ before: [], after: [fn({ name: 'f', inputs: [{ name: 't', type: 'tuple' }] })] })
    ).to.throw(/array/);
    let nested: unknown = param('uint8');
    for (let i = 0; i < 10; i += 1) nested = { name: 't', type: 'tuple', components: [nested] };
    expect(() => change({ before: [], after: [fn({ name: 'f', inputs: [nested] })] })).to.throw(
      /nested/
    );
    expect(() =>
      change({ before: [], after: [{ type: '@everyone', name: 'f', inputs: [] }] })
    ).to.throw(/type outside/);
  });
  it('refuses an ABI that holds one item twice, in the base file and in the new one', () => {
    const balanceOf = (output: string) =>
      fn({ name: 'balanceOf', inputs: [param('address', 'a')], outputs: [param(output)] });
    const doubled = [balanceOf('bool'), balanceOf('uint256')];
    const single = [balanceOf('uint256')];
    expect(() => change({ before: single, after: doubled })).to.throw(
      /function balanceOf\(address\)`? more than once/
    );
    expect(() => change({ before: doubled, after: single })).to.throw(/more than once/);
    const constructor = { type: 'constructor', inputs: [], stateMutability: 'nonpayable' };
    expect(() => change({ before: [], after: [constructor, constructor] })).to.throw(
      /more than once/
    );
  });
  it('refuses a signature too long to list', () => {
    const inputs = Array.from({ length: 60 }, () => param('uint256'));
    expect(() => change({ before: [], after: [fn({ name: 'f', inputs })] })).to.throw(/too long/);
  });
  it('refuses a stateMutability that is not one of the four', () => {
    expect(() =>
      change({ before: [], after: [fn({ name: 'f', stateMutability: '@everyone' })] })
    ).to.throw(/stateMutability/);
  });
  it('refuses a contract name, a base version or a target that is not plain', () => {
    const empty = { added: [], removed: [], changed: [], formatOnly: 0 };
    const render = (overrides: object) =>
      renderPrBody({
        from: '1.1.1',
        to: '1.2.0',
        bump: 'patch',
        contracts: [{ name: 'ChildERC20', summary: empty }],
        ...overrides
      });
    expect(() => render({ contracts: [{ name: '@everyone', summary: empty }] })).to.throw(/name/);
    expect(() => render({ from: '1.1.1\n@everyone' })).to.throw(/version/);
    expect(() => render({ to: '1.2.0-rc.1' })).to.throw(/stable/);
    expect(() => render({ bump: 'major' })).to.throw(/bump/);
  });
  it('lists at most 100 items and counts the rest, so a body stays under GitHub limit', () => {
    const items = Array.from({ length: 150 }, (_, i) => fn({ name: `f${i}` }));
    const summary = change({ before: [], after: items });
    const body = renderPrBody({
      from: '1.1.1',
      to: '1.2.0',
      bump: 'patch',
      contracts: [{ name: 'ChildERC20', summary }]
    });
    expect(body.match(/^- `function /gm) ?? []).to.have.length(100);
    expect(body).to.contain('- and 50 more');
    expect(body).to.contain('| `ChildERC20` | 150 | 0 | 0 | 0 |');
  });
  it('says nothing about ABI files when none changed', () => {
    const body = renderPrBody({ from: '1.1.1', to: '1.2.0', bump: 'empty', contracts: [] });
    expect(body).to.contain('No vendored ABI file changed.');
    expect(body).to.contain('Empty, because no published file changed.');
    expect(body).not.to.contain('[!NOTE]');
  });
});
