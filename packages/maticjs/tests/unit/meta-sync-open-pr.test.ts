/**
 * Tests for the refusals in `open-pr.cjs` that run while the App token is
 * held. Only GitHub's API objects are mocked; the script, the content checks
 * and the file reads are the real ones, working on a temp directory.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderAbiFile } from '../../scripts/abi-file-format.mjs';
import { ALLOWED_PATHS, REFUSED_PATHS } from '../fixtures/meta-sync-paths.js';

interface Params {
  github: object;
  context: object;
  core: object;
}
const openPrUrl = new URL('../../../../.github/scripts/meta-sync/open-pr.cjs', import.meta.url)
  .href;
const { default: openPr }: { default: (params: Params) => Promise<void> } = await import(openPrUrl);
const {
  renderChangeset
}: { renderChangeset: (params: { target: string; bump: string }) => string } = await import(
  new URL('../../../../.github/scripts/meta-sync/render.mjs', import.meta.url).href
);

const TARGET = '1.2.1';
// What npm records for @polygonlabs/meta@1.2.1; the registry's real attestation
// for it is the fixture the stubbed lookup serves.
const INTEGRITY =
  'sha512-QVcME+UND9O6l383gATYA2h7QQWLE5M22tf8xuv3xoCYZy+cSiXJiFzAzwHMQqr/a3Zx2sCkZNir6RiU0fasXA==';
const attestations = readFileSync(
  new URL('../fixtures/attestations/polygonlabs-meta-1.2.1.json', import.meta.url),
  'utf8'
);
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
// The commit GitHub reports for the one the script asks it to build.
const NEW = 'd'.repeat(40);
const BRANCH = 'automation/meta-sync';
const CHANGESET = '.changeset/meta-sync-1-2-1.md';
const PACKAGE_JSON = 'packages/maticjs/package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const ABI_PATH = 'packages/maticjs/src/abi/ChildERC20.ts';
const SPECIFIER = '@polygonlabs/meta/abi/mainnet/v1/pos/ChildERC20';
const PLASMA_ABI_PATH = 'packages/maticjs/src/abi/plasma/ChildERC20.ts';
const PLASMA_SPECIFIER = '@polygonlabs/meta/abi/mainnet/v1/plasma/ChildERC20';
const fn = (name: string) => ({ type: 'function', name, inputs: [], outputs: [] });
const abiFile = (abi: unknown[]) =>
  renderAbiFile({ specifier: SPECIFIER, name: 'ChildERC20', abi });

const plasmaAbiFile = (abi: unknown[]) =>
  renderAbiFile({ specifier: PLASMA_SPECIFIER, name: 'PlasmaChildERC20', abi });

const packageJson = (range: string) =>
  `{\n  "devDependencies": {\n    "@polygonlabs/meta": "${range}"\n  }\n}\n`;
const lockfile = (version: string, integrity = `sha512-${'A'.repeat(86)}==`) => `importers:

  packages/maticjs:
    devDependencies:
      '@polygonlabs/meta':
        specifier: ^${version}
        version: ${version}

packages:

  '@polygonlabs/meta@${version}':
    resolution: {integrity: ${integrity}}

snapshots:

  '@polygonlabs/meta@${version}': {}
`;

const manifest = {
  from: '1.1.1',
  to: TARGET,
  baseSha: BASE,
  dryRun: false,
  title: `chore(maticjs): update vendored ABIs to @polygonlabs/meta ${TARGET}`,
  branch: BRANCH,
  labels: ['dependencies'],
  changed: [CHANGESET, PACKAGE_JSON, LOCKFILE],
  deleted: []
};
const artifactFiles: Record<string, string | Buffer> = {
  [CHANGESET]: renderChangeset({ target: TARGET, bump: 'empty' }),
  [PACKAGE_JSON]: packageJson(`^${TARGET}`),
  [LOCKFILE]: lockfile(TARGET, INTEGRITY)
};

const scratch = mkdtempSync(join(tmpdir(), 'meta-sync-open-pr-'));
const startDir = process.cwd();
let counter = 0;

/** Writes an artifact the way prepare.mjs lays it out and points the script at it. */
const stage = ({
  manifestFields = {},
  files = artifactFiles
}: { manifestFields?: object; files?: Record<string, string | Buffer> } = {}) => {
  counter += 1;
  const out = join(scratch, `out-${counter}`);
  mkdirSync(out);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ ...manifest, ...manifestFields }));
  // Free text that would notify everyone and load a remote image if it were
  // ever published; the script must not read this file.
  writeFileSync(join(out, 'pr-body.md'), '@everyone ![x](https://evil.example/x.png)');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(out, 'files', path)), { recursive: true });
    writeFileSync(join(out, 'files', path), content);
  }
  process.env.META_SYNC_OUT = out;
  return out;
};

const failure = (run: Promise<void>) =>
  run.then(
    () => undefined,
    (err: unknown) => err
  );

// Set per test: makes GitHub reject the guarded ref update.
let casFails = false;

// What a test needs from the variables of the two ref-writing mutations.
interface MutationVariables {
  input: {
    branch?: { branchName: string };
    expectedHeadOid?: string;
    refUpdates?: { name: string; beforeOid: string; afterOid: string }[];
  };
}

// The registry lookup is the one network call besides GitHub's; the stub
// serves the real attestation unless a test swaps the response.
const lookups: string[] = [];
let registryResponse: () => Promise<Response> = async () =>
  new Response(attestations, { status: 200 });

const mocks = ({ branchExists = true }: { branchExists?: boolean } = {}) => {
  const github = {
    rest: {
      git: {
        getRef: vi.fn(async ({ ref }: { ref: string }) => {
          if (ref === `heads/${BRANCH}` && !branchExists)
            throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { object: { sha: ref === 'heads/master' ? BASE : HEAD } } };
        }),
        createRef: vi.fn<(params: { ref: string; sha: string }) => Promise<void>>(),
        deleteRef: vi.fn<(params: { ref: string }) => Promise<void>>()
      },
      repos: {
        get: vi.fn(async () => ({ data: { node_id: 'R_node' } })),
        compareCommitsWithBasehead: vi.fn<(params: { basehead: string }) => Promise<object>>(
          async () => ({
            data: {
              ahead_by: 1,
              commits: [{ author: { login: 'app[bot]' }, parents: [{ sha: 'c'.repeat(40) }] }]
            }
          })
        ),
        getCommit: vi.fn<(params: { ref: string }) => Promise<object>>()
      },
      pulls: {
        list: vi.fn(),
        create: vi.fn<(params: { body: string }) => Promise<object>>(async () => ({
          data: { number: 7 }
        })),
        update: vi.fn()
      },
      issues: { addLabels: vi.fn() }
    },
    paginate: vi.fn(async () => []),
    graphql: vi.fn<(query: string, variables: MutationVariables) => Promise<object>>(
      async (query) => {
        if (query.includes('updateRefs') && casFails) throw new Error('beforeOid mismatch');
        return { createCommitOnBranch: { commit: { oid: NEW } } };
      }
    )
  };
  const core = { setFailed: vi.fn(), info: vi.fn(), warning: vi.fn() };
  const context = {
    repo: { owner: 'o', repo: 'r' },
    sha: BASE,
    payload: { repository: { default_branch: 'master' } }
  };
  return { github, core, run: () => openPr({ github, context, core }) };
};

interface RefWrite {
  op: 'create' | 'update' | 'delete' | 'commit';
  name: string;
  to?: string;
  before?: string;
}
// Every ref the script writes or asks GitHub to write, whichever API it uses.
const refWrites = ({ github }: { github: ReturnType<typeof mocks>['github'] }) => {
  const writes: RefWrite[] = [];
  for (const [{ ref, sha }] of github.rest.git.createRef.mock.calls)
    writes.push({ op: 'create', name: ref, to: sha });
  for (const [{ ref }] of github.rest.git.deleteRef.mock.calls)
    writes.push({ op: 'delete', name: `refs/${ref}` });
  for (const [, { input }] of github.graphql.mock.calls) {
    for (const update of input.refUpdates ?? [])
      writes.push({
        op: 'update',
        name: update.name,
        to: update.afterOid,
        before: update.beforeOid
      });
    if (input.branch)
      writes.push({
        op: 'commit',
        name: `refs/heads/${input.branch.branchName}`,
        before: input.expectedHeadOid
      });
  }
  return writes;
};
const stagingOf = (writes: RefWrite[]) =>
  writes.filter((w) => w.op === 'create' && w.name.startsWith(`refs/heads/${BRANCH}-staging-`));

beforeAll(() => {
  // The checks read base files relative to the working directory, as the
  // workflow runs them from the checkout root.
  const root = join(scratch, 'checkout');
  mkdirSync(join(root, 'packages/maticjs'), { recursive: true });
  writeFileSync(join(root, PACKAGE_JSON), packageJson('^1.1.1'));
  writeFileSync(join(root, LOCKFILE), lockfile('1.1.1'));
  mkdirSync(join(root, 'packages/maticjs/src/abi'), { recursive: true });
  writeFileSync(join(root, ABI_PATH), abiFile([fn('f')]));
  mkdirSync(join(root, 'packages/maticjs/src/abi/plasma'), { recursive: true });
  writeFileSync(join(root, PLASMA_ABI_PATH), plasmaAbiFile([fn('f')]));
  process.chdir(root);
  process.env.META_SYNC_APP_SLUG = 'app';
});
beforeEach(() => {
  casFails = false;
  lookups.length = 0;
  registryResponse = async () => new Response(attestations, { status: 200 });
  vi.stubGlobal('fetch', async (url: string) => {
    lookups.push(url);
    return registryResponse();
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  process.chdir(startDir);
  rmSync(scratch, { recursive: true, force: true });
});

describe('open-pr.cjs refusals', () => {
  it('refuses a manifest whose lists are not arrays', async () => {
    stage({ manifestFields: { changed: 'packages/maticjs/package.json' } });
    const err = await failure(mocks().run());
    expect(err)
      .property('message')
      .match(/malformed/);
  });

  // The artifact holds no file for these paths: a path the allowlist lets
  // through fails later on the missing file, never on the allowlist.
  it.each(REFUSED_PATHS)('refuses the manifest path %s', async (path) => {
    stage({ manifestFields: { changed: [path] } });
    const err = await failure(mocks().run());
    expect(err).property('message').include(`Paths outside the allowlist: ${path}`);
  });

  it.each(ALLOWED_PATHS)('does not refuse the manifest path %s', async (path) => {
    stage({ manifestFields: { changed: [path] } });
    const err = await failure(mocks().run());
    expect(String(err)).not.match(/outside the allowlist/);
  });

  it('refuses an artifact file that is a symlink', async () => {
    const out = stage();
    const target = join(scratch, 'secret.txt');
    writeFileSync(target, '---\n---\n');
    rmSync(join(out, 'files', CHANGESET));
    symlinkSync(target, join(out, 'files', CHANGESET));
    const err = await failure(mocks().run());
    expect(err)
      .property('message')
      .match(/not a regular file/);
  });

  it(
    'refuses an artifact file that is a FIFO without waiting for a writer',
    { timeout: 5000 },
    async () => {
      const out = stage();
      rmSync(join(out, 'files', CHANGESET));
      expect(spawnSync('mkfifo', [join(out, 'files', CHANGESET)]).status).to.equal(0);
      const err = await failure(mocks().run());
      expect(err)
        .property('message')
        .match(/not a regular file/);
    }
  );

  it('refuses an artifact file that is not valid UTF-8, writing nothing', async () => {
    stage({ files: { ...artifactFiles, [CHANGESET]: Buffer.from([0xff, 0xfe, 0x2d]) } });
    const { github, core, run } = mocks();
    await run();
    expect(core.setFailed.mock.calls).to.have.length(1);
    expect(core.setFailed.mock.calls[0]?.[0]).match(/not valid UTF-8/);
    expect(github.graphql.mock.calls).to.have.length(0);
    expect(github.rest.git.createRef.mock.calls).to.have.length(0);
  });
});

describe('open-pr.cjs rendering what it publishes', () => {
  const withAbi = ({ abi, changeset }: { abi: unknown[]; changeset: string }) => ({
    // `from` is the artifact's own claim; the body must use the base lockfile's version.
    manifestFields: { changed: [CHANGESET, ABI_PATH, PACKAGE_JSON, LOCKFILE], from: '@everyone' },
    files: { ...artifactFiles, [ABI_PATH]: abiFile(abi), [CHANGESET]: changeset }
  });

  it('opens the pull request with a body rendered from validated data, not the artifact body', async () => {
    stage(
      withAbi({
        abi: [fn('f'), fn('g')],
        changeset: renderChangeset({ target: TARGET, bump: 'patch' })
      })
    );
    const { github, core, run } = mocks({ branchExists: false });
    await run();
    expect(core.setFailed.mock.calls).to.have.length(0);
    const created = github.rest.pulls.create.mock.calls[0]?.[0];
    expect(created).property('body').contain('from `1.1.1` to `1.2.1`');
    expect(created).property('body').contain('- `function g()`');
    expect(created).property('body').not.contain('@everyone');
    expect(created).property('body').not.contain('evil.example');
  });

  it('opens the pull request for a changed Plasma ABI file, under the name plasma/<File>', async () => {
    stage({
      manifestFields: { changed: [CHANGESET, PLASMA_ABI_PATH, PACKAGE_JSON, LOCKFILE] },
      files: {
        ...artifactFiles,
        [PLASMA_ABI_PATH]: plasmaAbiFile([fn('f'), fn('g')]),
        [CHANGESET]: renderChangeset({ target: TARGET, bump: 'patch' })
      }
    });
    const { github, core, run } = mocks({ branchExists: false });
    await run();
    expect(core.setFailed.mock.calls).to.have.length(0);
    const created = github.rest.pulls.create.mock.calls[0]?.[0];
    expect(created).property('body').contain('| `plasma/ChildERC20` | 1 | 0 | 0 | 0 |');
    expect(created).property('body').contain('- `function g()`');
  });

  it('refuses a changeset whose body is not the rendered one, writing nothing', async () => {
    const text = renderChangeset({ target: TARGET, bump: 'patch' });
    stage(withAbi({ abi: [fn('f'), fn('g')], changeset: `${text}\n@everyone\n` }));
    const { github, core, run } = mocks({ branchExists: false });
    await run();
    expect(core.setFailed.mock.calls[0]?.[0]).match(/not the changeset rendered/);
    expect(github.graphql.mock.calls).to.have.length(0);
    expect(github.rest.git.createRef.mock.calls).to.have.length(0);
    expect(github.rest.pulls.create.mock.calls).to.have.length(0);
  });

  it('refuses a new ABI file with a name that is not an identifier, writing nothing', async () => {
    stage(
      withAbi({
        abi: [fn('f'), fn('@everyone')],
        changeset: renderChangeset({ target: TARGET, bump: 'patch' })
      })
    );
    const { github, core, run } = mocks({ branchExists: false });
    await run();
    expect(core.setFailed.mock.calls[0]?.[0]).match(/identifier/);
    expect(github.rest.git.createRef.mock.calls).to.have.length(0);
    expect(github.rest.pulls.create.mock.calls).to.have.length(0);
  });
});

describe('open-pr.cjs checking the release provenance', () => {
  // Every API call that could change something on GitHub.
  const writes = ({ github }: { github: ReturnType<typeof mocks>['github'] }) => [
    github.graphql,
    github.rest.git.createRef,
    github.rest.git.deleteRef,
    github.rest.pulls.create,
    github.rest.pulls.update,
    github.rest.issues.addLabels
  ];
  const refusesWritingNothing = async ({
    message,
    branchExists
  }: {
    message: RegExp;
    branchExists: boolean;
  }) => {
    const { github, core, run } = mocks({ branchExists });
    await run();
    expect(core.setFailed.mock.calls).to.have.length(1);
    expect(core.setFailed.mock.calls[0]?.[0]).match(message);
    for (const write of writes({ github })) expect(write.mock.calls).to.have.length(0);
  };

  it('asks npm once for the validated target, then opens the pull request', async () => {
    stage();
    const { github, core, run } = mocks({ branchExists: false });
    await run();
    expect(lookups).to.deep.equal([
      'https://registry.npmjs.org/-/npm/v1/attestations/@polygonlabs%2fmeta@1.2.1'
    ]);
    expect(core.setFailed.mock.calls).to.have.length(0);
    expect(github.rest.pulls.create.mock.calls).to.have.length(1);
  });

  it('refuses a target npm has no attestation for, writing nothing', async () => {
    registryResponse = async () => new Response('{}', { status: 404 });
    for (const branchExists of [false, true]) {
      stage();
      await refusesWritingNothing({ message: /no npm attestations/, branchExists });
    }
  });

  it('refuses when the lookup fails, writing nothing', async () => {
    registryResponse = async () => new Response('{}', { status: 503 });
    stage();
    await refusesWritingNothing({ message: /HTTP 503/, branchExists: false });
    registryResponse = async () => {
      throw new Error('socket hang up');
    };
    stage();
    await refusesWritingNothing({ message: /socket hang up/, branchExists: false });
  });

  it('refuses attestations that name another workflow, writing nothing', async () => {
    const parsed: { attestations: { bundle: { dsseEnvelope: { payload: string } } }[] } =
      JSON.parse(attestations);
    for (const { bundle } of parsed.attestations) {
      const statement = Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8');
      bundle.dsseEnvelope.payload = Buffer.from(
        statement.replace('npm-release-trigger.yml', 'other.yml')
      ).toString('base64');
    }
    registryResponse = async () => new Response(JSON.stringify(parsed), { status: 200 });
    stage();
    await refusesWritingNothing({ message: /workflow\.path/, branchExists: false });
  });

  it('refuses a lockfile that pins another tarball than the attested one, writing nothing', async () => {
    const other = INTEGRITY.replace('sha512-Q', 'sha512-R');
    stage({ files: { ...artifactFiles, [LOCKFILE]: lockfile(TARGET, other) } });
    await refusesWritingNothing({
      message: /not the digest the provenance attests/,
      branchExists: false
    });
  });

  it('looks nothing up for an artifact that fails a content check', async () => {
    stage({ files: { ...artifactFiles, [CHANGESET]: '---\n---\n\n@everyone\n' } });
    await refusesWritingNothing({ message: /not the changeset rendered/, branchExists: false });
    expect(lookups).to.have.length(0);
  });
});

describe('open-pr.cjs moving an existing branch', () => {
  it('moves the branch only from the commit it read and checked', async () => {
    stage();
    const { github, run } = mocks();
    await run();
    const [query, variables] = github.graphql.mock.calls[1] ?? [];
    expect(query).match(/updateRefs/);
    expect(variables).deep.equal({
      input: {
        repositoryId: 'R_node',
        refUpdates: [{ name: `refs/heads/${BRANCH}`, beforeOid: HEAD, afterOid: NEW, force: true }]
      }
    });
  });

  it('asks GitHub about the commit it will guard, not the branch name', async () => {
    stage();
    const { github, run } = mocks();
    // One bot commit directly on the base, so the up-to-date check runs too.
    github.rest.repos.compareCommitsWithBasehead.mockResolvedValue({
      data: {
        ahead_by: 1,
        commits: [{ author: { login: 'app[bot]' }, parents: [{ sha: BASE }] }]
      }
    });
    github.rest.repos.getCommit.mockResolvedValue({ data: { files: [] } });
    await run();
    expect(github.rest.repos.compareCommitsWithBasehead.mock.calls[0]?.[0])
      .property('basehead')
      .equal(`master...${HEAD}`);
    expect(github.rest.repos.getCommit.mock.calls[0]?.[0]).property('ref').equal(HEAD);
  });

  it('writes nothing further when the branch moved in the meantime', async () => {
    stage();
    casFails = true;
    const { github, core, run } = mocks();
    await run();
    expect(core.setFailed.mock.calls).to.have.length(1);
    expect(core.setFailed.mock.calls[0]?.[0]).match(/left branch .* as it was/);
    // The commit and the refused guarded update, nothing else.
    expect(github.graphql.mock.calls).to.have.length(2);
    expect(refWrites({ github }).filter((w) => w.name === `refs/heads/${BRANCH}`)).to.deep.equal([
      { op: 'update', name: `refs/heads/${BRANCH}`, before: HEAD, to: NEW }
    ]);
    expect(github.rest.git.createRef.mock.calls).to.have.length(1);
    expect(github.rest.pulls.create.mock.calls).to.have.length(0);
    expect(github.rest.pulls.update.mock.calls).to.have.length(0);
    expect(github.rest.issues.addLabels.mock.calls).to.have.length(0);
  });
});

// A pull request whose head is reachable from the default branch counts as
// merged and closes, so the bot branch must go from where it is to a commit
// built on the base without ever resting on the base or an ancestor of it.
describe('open-pr.cjs never parks the branch on the base', () => {
  it.each([true, false])(
    'writes the branch once, to the new commit (branch exists: %s)',
    async (branchExists) => {
      stage();
      const { github, run } = mocks({ branchExists });
      await run();
      const writes = refWrites({ github });
      const bot = writes.filter((w) => w.name === `refs/heads/${BRANCH}`);
      expect(bot).to.deep.equal([
        branchExists
          ? { op: 'update', name: `refs/heads/${BRANCH}`, before: HEAD, to: NEW }
          : { op: 'create', name: `refs/heads/${BRANCH}`, to: NEW }
      ]);
      expect(bot.filter((w) => w.to === BASE)).to.have.length(0);
      // The commit is built on the base, on a branch that is not the bot's.
      const [staging] = stagingOf(writes);
      expect(staging).property('to').equal(BASE);
      expect(writes.filter((w) => w.op === 'commit')).to.deep.equal([
        { op: 'commit', name: staging?.name, before: BASE }
      ]);
    }
  );

  it('creates no branch and still deletes the temporary one when GitHub returns no commit id', async () => {
    stage();
    const { github, run } = mocks();
    github.graphql.mockResolvedValueOnce({});
    expect(await failure(run()))
      .property('message')
      .match(/no commit id/);
    const writes = refWrites({ github });
    const [staging] = stagingOf(writes);
    expect(writes.filter((w) => w.name === `refs/heads/${BRANCH}`)).to.have.length(0);
    expect(writes.filter((w) => w.op === 'delete')).to.deep.equal([
      { op: 'delete', name: staging?.name }
    ]);
    expect(github.graphql.mock.calls).to.have.length(1);
    expect(github.rest.pulls.create.mock.calls).to.have.length(0);
  });

  it.each(['it is made', 'the guarded update is refused', 'the commit is refused'])(
    'deletes the temporary branch when %s',
    async (when) => {
      stage();
      casFails = when === 'the guarded update is refused';
      const { github, run } = mocks();
      if (when === 'the commit is refused') {
        github.graphql.mockRejectedValueOnce(new Error('expectedHeadOid mismatch'));
        expect(await failure(run()))
          .property('message')
          .match(/expectedHeadOid/);
      } else {
        await run();
      }
      const writes = refWrites({ github });
      const [staging] = stagingOf(writes);
      expect(writes.filter((w) => w.op === 'delete')).to.deep.equal([
        { op: 'delete', name: staging?.name }
      ]);
      expect(writes.filter((w) => w.name === `refs/heads/${BRANCH}`)).to.have.length(
        when === 'the commit is refused' ? 0 : 1
      );
    }
  );
});
