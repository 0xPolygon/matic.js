/**
 * Tests for `open-pr.cjs`, the step that holds the App token. The docs
 * repository is replaced by a small in-memory model of the parts of GitHub
 * the script uses (refs, commits, trees, pull requests), and every
 * assertion is about the state it ends in: which files the branch holds,
 * how many commits and pull requests exist, and what the log says. The
 * script, the checks and the file reads are the real ones, working on a temp
 * directory.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

interface Params {
  github: object;
  context: object;
  core: object;
}
const scripts = new URL('../../../../.github/scripts/docs-sync/', import.meta.url);
const { default: openPr }: { default: (params: Params) => Promise<void> } = await import(
  new URL('open-pr.cjs', scripts).href
);
const { blobSha }: { blobSha: (params: { buffer: Buffer }) => string } = await import(
  new URL('checks.mjs', scripts).href
);

const BOT = 'docs-sync-bot[bot]';
const COMMIT_SHA = 'c'.repeat(40);
const BRANCH = 'docs/matic-js-sync';

interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
}
interface Commit {
  sha: string;
  parent: string | null;
  author: string;
  // Whether GitHub signed the commit; only commits made through the API as the App are.
  verified: boolean;
  files: Map<string, string>;
}
interface Pr {
  number: number;
  state: 'open' | 'closed';
  title: string;
  body: string;
  draft: boolean;
  head: string;
  // The head commit as GitHub reports it: the branch's current head while the
  // pull request is open, the commit it had when it was closed afterwards.
  headSha: string;
  reviewers: string[];
}

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');

class DocsRepo {
  commits = new Map<string, Commit>();
  refs = new Map<string, string>();
  prs: Pr[] = [];
  private trees = new Map<string, TreeEntry[]>();
  private blobs = new Map<string, string>();
  private counter = 0;

  constructor({ files }: { files: Record<string, string> }) {
    this.refs.set(
      'main',
      this.addCommit({ parent: null, author: 'human', files: new Map(Object.entries(files)) })
    );
  }

  addCommit({
    parent,
    author,
    files,
    verified = author === BOT
  }: {
    parent: string | null;
    author: string;
    files: Map<string, string>;
    verified?: boolean;
  }) {
    this.counter += 1;
    const sha = sha1(`commit ${this.counter}`);
    this.commits.set(sha, { sha, parent, author, verified, files });
    return sha;
  }

  // Builds the git tree objects of a commit, as GitHub stores them.
  private build({ files }: { files: [string, string][] }): string {
    const entries: TreeEntry[] = [];
    const dirs = new Map<string, [string, string][]>();
    for (const [path, content] of files) {
      const slash = path.indexOf('/');
      if (slash < 0) {
        const sha = blobSha({ buffer: Buffer.from(content, 'utf8') });
        this.blobs.set(sha, content);
        entries.push({ path, type: 'blob', sha });
      } else {
        const dir = path.slice(0, slash);
        dirs.set(dir, [...(dirs.get(dir) ?? []), [path.slice(slash + 1), content]]);
      }
    }
    for (const [dir, inner] of dirs) {
      entries.push({ path: dir, type: 'tree', sha: this.build({ files: inner }) });
    }
    const sha = sha1(JSON.stringify(entries));
    this.trees.set(sha, entries);
    return sha;
  }

  treeOf({ commit }: { commit: string }) {
    const found = this.commits.get(commit);
    if (!found) throw new Error(`no commit ${commit}`);
    return this.build({ files: [...found.files] });
  }

  flatten({ treeSha }: { treeSha: string }): TreeEntry[] {
    return (this.trees.get(treeSha) ?? []).flatMap((entry) =>
      entry.type === 'blob'
        ? [entry]
        : [
            entry,
            ...this.flatten({ treeSha: entry.sha }).map((e) => ({
              ...e,
              path: `${entry.path}/${e.path}`
            }))
          ]
    );
  }

  entries({ treeSha }: { treeSha: string }) {
    return this.trees.get(treeSha) ?? [];
  }

  blob({ sha }: { sha: string }) {
    const content = this.blobs.get(sha);
    if (content === undefined) throw new Error(`no blob ${sha}`);
    return content;
  }

  files({ ref }: { ref: string }) {
    const head = this.refs.get(ref);
    return head
      ? (this.commits.get(head)?.files ?? new Map<string, string>())
      : new Map<string, string>();
  }

  private chain({ sha }: { sha: string }) {
    const out: string[] = [];
    for (let at: string | null = sha; at; at = this.commits.get(at)?.parent ?? null) out.push(at);
    return out;
  }

  compare({ base, head }: { base: string; head: string }) {
    const baseChain = this.chain({ sha: base });
    const headChain = this.chain({ sha: head });
    const ahead = headChain.filter((sha) => !baseChain.includes(sha));
    return {
      ahead_by: ahead.length,
      behind_by: baseChain.filter((sha) => !headChain.includes(sha)).length,
      commits: ahead.map((sha) => ({
        sha,
        author: { login: this.commits.get(sha)?.author },
        commit: { verification: { verified: this.commits.get(sha)?.verified } },
        parents: [{ sha: this.commits.get(sha)?.parent }]
      }))
    };
  }

  /** Closes a pull request the way GitHub does: its head is frozen at the commit it had. */
  close({ number }: { number: number }) {
    const pr = this.prs.find((item) => item.number === number);
    if (!pr) throw new Error(`no pull request ${number}`);
    pr.headSha = this.refs.get(pr.head) ?? pr.headSha;
    pr.state = 'closed';
  }

  /** The object the script receives as `github`. */
  api() {
    const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
    const ref = (name: string) => name.replace(/^(refs\/)?heads\//, '');
    const rest = {
      repos: {
        get: async () => ({ data: { default_branch: 'main', node_id: 'R_1' } }),
        compareCommitsWithBasehead: async ({ basehead }: { basehead: string }) => {
          const [base, head] = basehead.split('...');
          const baseSha = this.refs.get(base ?? '') ?? '';
          return { data: this.compare({ base: baseSha, head: head ?? '' }) };
        }
      },
      git: {
        getRef: async (p: { ref: string }) => {
          const sha = this.refs.get(ref(p.ref));
          if (!sha) throw notFound();
          return { data: { object: { sha } } };
        },
        createRef: async (p: { ref: string; sha: string }) => {
          this.refs.set(ref(p.ref), p.sha);
          return { data: {} };
        },
        deleteRef: async (p: { ref: string }) => {
          this.refs.delete(ref(p.ref));
          return { data: {} };
        },
        getCommit: async (p: { commit_sha: string }) => ({
          data: { tree: { sha: this.treeOf({ commit: p.commit_sha }) } }
        }),
        getTree: async (p: { tree_sha: string; recursive?: string }) => ({
          data: {
            tree: p.recursive
              ? this.flatten({ treeSha: p.tree_sha })
              : this.entries({ treeSha: p.tree_sha }),
            truncated: false
          }
        }),
        getBlob: async (p: { file_sha: string }) => ({
          data: { content: Buffer.from(this.blob({ sha: p.file_sha }), 'utf8').toString('base64') }
        })
      },
      pulls: {
        list: async (p: { head: string }) => ({
          data: this.prs
            .filter((pr) => p.head.endsWith(`:${pr.head}`))
            .map((pr) => {
              if (pr.state === 'open') pr.headSha = this.refs.get(pr.head) ?? pr.headSha;
              return { ...pr, head: { ref: pr.head, sha: pr.headSha } };
            })
        }),
        create: async (p: { title: string; body: string; head: string; draft: boolean }) => {
          const pr: Pr = {
            number: this.prs.length + 1,
            state: 'open',
            title: p.title,
            body: p.body,
            draft: p.draft,
            head: p.head,
            headSha: this.refs.get(p.head) ?? '',
            reviewers: []
          };
          this.prs.push(pr);
          return { data: pr };
        },
        update: async (p: { pull_number: number; title: string; body: string }) => {
          const pr = this.prs.find((item) => item.number === p.pull_number);
          if (pr) Object.assign(pr, { title: p.title, body: p.body });
          return { data: pr };
        },
        requestReviewers: async (p: { pull_number: number; team_reviewers: string[] }) => {
          this.prs
            .find((item) => item.number === p.pull_number)
            ?.reviewers.push(...p.team_reviewers);
          return { data: {} };
        }
      }
    };
    interface CommitInput {
      branch: { branchName: string };
      expectedHeadOid: string;
      fileChanges: {
        additions: { path: string; contents: string }[];
        deletions: { path: string }[];
      };
    }
    interface UpdateInput {
      refUpdates: { name: string; beforeOid: string; afterOid: string }[];
    }
    const graphql = async (query: string, variables: { input: CommitInput | UpdateInput }) => {
      if (query.includes('createCommitOnBranch')) {
        const input = variables.input as CommitInput;
        const branch = input.branch.branchName;
        const head = this.refs.get(branch);
        if (head !== input.expectedHeadOid) throw new Error('expectedHeadOid mismatch');
        const files = new Map(this.commits.get(head)?.files);
        for (const { path, contents } of input.fileChanges.additions) {
          files.set(path, Buffer.from(contents, 'base64').toString('utf8'));
        }
        for (const { path } of input.fileChanges.deletions) files.delete(path);
        const oid = this.addCommit({ parent: head, author: BOT, files });
        this.refs.set(branch, oid);
        return { createCommitOnBranch: { commit: { oid } } };
      }
      for (const update of (variables.input as UpdateInput).refUpdates) {
        if (this.refs.get(ref(update.name)) !== update.beforeOid) throw new Error('stale ref');
        this.refs.set(ref(update.name), update.afterOid);
      }
      return { updateRefs: {} };
    };
    const paginate = async (fn: (p: object) => Promise<{ data: unknown }>, p: object) =>
      (await fn(p)).data;
    return { rest, graphql, paginate };
  }
}

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

interface ManifestOptions {
  source?: 'release' | 'master';
  version?: string;
  dryRun?: boolean;
  files?: Record<string, string>;
  nav?: unknown[];
  extra?: Record<string, unknown>;
}
const NEW_FILES = {
  'tools/matic-js/reference-overview.mdx': '# overview v2\n',
  'tools/matic-js/reference/A.mdx': '# A\n',
  'snippets/matic-js/examples/x.mdx': 'x\n'
};
const NAV = [
  'tools/matic-js/reference-overview',
  { group: 'API reference', pages: ['tools/matic-js/reference/A'] }
];

const makeArtifact = ({
  source = 'release',
  version = '4.1.0',
  dryRun = false,
  files = NEW_FILES,
  nav = NAV,
  extra
}: ManifestOptions = {}) => {
  const out = mkdtempSync(join(tmpdir(), 'docs-sync-artifact-'));
  created.push(out);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(out, 'files', path)), { recursive: true });
    writeFileSync(join(out, 'files', path), content);
  }
  writeFileSync(
    join(out, 'manifest.json'),
    JSON.stringify({
      source,
      ...(source === 'release' ? { version, tag: `@polygonlabs/maticjs@${version}` } : {}),
      commitSha: COMMIT_SHA,
      dryRun,
      nav,
      files: Object.keys(files),
      ...extra
    })
  );
  return out;
};

const docsJson = (pages: unknown[]) =>
  `${JSON.stringify(
    {
      theme: 'aspen',
      redirects: [{ source: '/old', destination: '/new' }],
      navigation: {
        tabs: [
          {
            groups: [
              { group: 'Other', pages: ['tools/other/page'] },
              { group: 'Matic.js', pages }
            ]
          }
        ]
      }
    },
    null,
    2
  )}\n`;

const mainFiles = () => ({
  'docs.json': docsJson(['tools/matic-js/old-page']),
  'tools/matic-js/reference-overview.mdx': '# overview v1\n',
  'tools/matic-js/reference/Gone.mdx': '# gone\n',
  'snippets/matic-js/examples/x.mdx': 'x\n',
  'tools/other/page.mdx': '# other tool\n'
});

class Core {
  infos: string[] = [];
  warnings: string[] = [];
  failures: string[] = [];
  info = (message: string) => void this.infos.push(message);
  warning = (message: string) => void this.warnings.push(message);
  setFailed = (message: string) => void this.failures.push(message);
  summary = { addRaw: () => ({ write: async () => undefined }) };
  get log() {
    return [...this.infos, ...this.warnings, ...this.failures].join('\n');
  }
}

const run = async ({
  repo,
  out,
  ref = 'refs/heads/master'
}: {
  repo: DocsRepo;
  out: string;
  ref?: string;
}) => {
  const core = new Core();
  process.env.DOCS_SYNC_OUT = out;
  process.env.DOCS_SYNC_APP_SLUG = 'docs-sync-bot';
  await openPr({ github: repo.api(), context: { runId: 99, ref }, core });
  return core;
};

describe('open-pr.cjs', () => {
  let repo: DocsRepo;
  beforeEach(() => {
    repo = new DocsRepo({ files: mainFiles() });
  });

  it('commits the new files, the deletions and the new nav to the branch and opens one draft pull request', async () => {
    const mainHead = repo.refs.get('main');
    const core = await run({ repo, out: makeArtifact() });
    expect(core.failures).to.deep.equal([]);

    const branch = repo.files({ ref: BRANCH });
    expect(Object.fromEntries(branch)).to.deep.equal({
      'docs.json': docsJson(NAV),
      'tools/matic-js/reference-overview.mdx': '# overview v2\n',
      'tools/matic-js/reference/A.mdx': '# A\n',
      'snippets/matic-js/examples/x.mdx': 'x\n',
      'tools/other/page.mdx': '# other tool\n'
    });
    // Exactly one commit on top of main, authored by the App, with no
    // temporary branch left behind and main untouched.
    expect(repo.compare({ base: mainHead ?? '', head: repo.refs.get(BRANCH) ?? '' })).to.include({
      ahead_by: 1,
      behind_by: 0
    });
    expect([...repo.refs.keys()].sort()).to.deep.equal(['docs/matic-js-sync', 'main']);
    expect(repo.refs.get('main')).equal(mainHead);

    expect(repo.prs).lengthOf(1);
    expect(repo.prs[0]).to.include({
      state: 'open',
      draft: true,
      head: BRANCH,
      title: 'docs(matic-js): sync the reference from @polygonlabs/maticjs 4.1.0'
    });
    expect(repo.prs[0]?.reviewers).to.deep.equal(['product-applications']);
    expect(repo.prs[0]?.body).to.include('added: 1');
    expect(repo.prs[0]?.body).to.include('Changed: 1');
    expect(repo.prs[0]?.body).to.include('Deleted: 1');
  });

  it('never prints a path, a file or the docs.json of the docs repository', async () => {
    const core = await run({ repo, out: makeArtifact() });
    for (const secret of [
      'Gone',
      'old-page',
      'overview v1',
      'other tool',
      'redirects',
      'tools/other'
    ]) {
      expect(core.log, secret).not.include(secret);
    }
    expect(core.log).to.include('1 added, 1 changed, 1 deleted, 1 unchanged');
  });

  it('does nothing the second time it runs with the same artifact', async () => {
    await run({ repo, out: makeArtifact() });
    const head = repo.refs.get(BRANCH);
    const commits = repo.commits.size;
    const core = await run({ repo, out: makeArtifact() });
    expect(core.failures).to.deep.equal([]);
    expect(core.log).to.include('already holds this update');
    expect(repo.refs.get(BRANCH)).equal(head);
    expect(repo.commits.size).equal(commits);
    expect(repo.prs).lengthOf(1);
  });

  it('moves the branch to one new commit and updates the pull request when a newer version arrives', async () => {
    await run({ repo, out: makeArtifact() });
    const first = repo.refs.get(BRANCH);
    const files = { ...NEW_FILES, 'tools/matic-js/reference/A.mdx': '# A changed\n' };
    await run({ repo, out: makeArtifact({ version: '4.2.0', files }) });
    expect(repo.refs.get(BRANCH)).not.equal(first);
    expect(repo.files({ ref: BRANCH }).get('tools/matic-js/reference/A.mdx')).equal(
      '# A changed\n'
    );
    expect(
      repo.compare({ base: repo.refs.get('main') ?? '', head: repo.refs.get(BRANCH) ?? '' })
        .ahead_by
    ).equal(1);
    expect(repo.prs).lengthOf(1);
    expect(repo.prs[0]?.title).to.include('4.2.0');
    expect(repo.prs[0]?.body).to.include('`@polygonlabs/maticjs@4.2.0`');
  });

  it('rebuilds the branch from the new main when main moved after the branch was made', async () => {
    await run({ repo, out: makeArtifact() });
    const moved = repo.addCommit({
      parent: repo.refs.get('main') ?? null,
      author: 'human',
      files: new Map([
        ...repo.files({ ref: 'main' }),
        ['tools/other/page.mdx', '# other tool v2\n']
      ])
    });
    repo.refs.set('main', moved);
    await run({ repo, out: makeArtifact() });
    expect(repo.compare({ base: moved, head: repo.refs.get(BRANCH) ?? '' })).to.include({
      ahead_by: 1,
      behind_by: 0
    });
    expect(repo.files({ ref: BRANCH }).get('tools/other/page.mdx')).equal('# other tool v2\n');
    expect(repo.prs).lengthOf(1);
  });

  it('ends green and writes nothing when main already holds the version', async () => {
    const synced = new Map(Object.entries(NEW_FILES));
    synced.set('docs.json', docsJson(NAV));
    synced.set('tools/other/page.mdx', '# other tool\n');
    repo = new DocsRepo({ files: Object.fromEntries(synced) });
    const core = await run({ repo, out: makeArtifact() });
    expect(core.failures).to.deep.equal([]);
    expect(core.log).to.include('nothing to do');
    expect([...repo.refs.keys()]).to.deep.equal(['main']);
    expect(repo.prs).lengthOf(0);
  });

  describe('a master source', () => {
    const master = { source: 'master' as const };

    it('opens a draft pull request that says it is the docs at a master commit and not a release', async () => {
      const core = await run({ repo, out: makeArtifact(master) });
      expect(core.failures).to.deep.equal([]);
      expect(repo.prs).lengthOf(1);
      const [pr] = repo.prs;
      expect(pr).to.include({
        state: 'open',
        draft: true,
        title: 'docs(matic-js): sync the reference from matic.js master ccccccc (unreleased)'
      });
      expect(pr?.body).include('**This is not a release.**');
      expect(pr?.body).include('- Version: unreleased');
      expect(pr?.body).include(`/commit/${COMMIT_SHA}`);
      expect(pr?.body).not.include('@polygonlabs/maticjs@');
      expect(pr?.reviewers).to.deep.equal(['product-applications']);
      expect(core.log).include('matic.js master cccccccccccc (unreleased)');
      // The same files and navigation land on the branch as for a release.
      expect(repo.files({ ref: BRANCH }).get('tools/matic-js/reference/A.mdx')).equal('# A\n');
    });

    it('uses the scratch branch, the dry run title and no reviewer for a master dry run', async () => {
      await run({ repo, out: makeArtifact({ ...master, dryRun: true }) });
      expect([...repo.refs.keys()].sort()).to.deep.equal(['docs/matic-js-sync-dryrun', 'main']);
      expect(repo.prs[0]?.title).to.match(
        /^\[dry run\] docs\(matic-js\): sync the reference from matic\.js master/
      );
      expect(repo.prs[0]?.reviewers).to.deep.equal([]);
    });

    it('is refused, before any write, when the run is not on refs/heads/master', async () => {
      for (const ref of ['refs/heads/feature', 'refs/tags/@polygonlabs/maticjs@4.1.0', '']) {
        const core = await run({ repo, out: makeArtifact(master), ref });
        expect(core.failures.join('\n'), ref).include('only allowed from refs/heads/master');
        expect([...repo.refs.keys()]).to.deep.equal(['main']);
        expect(repo.prs).lengthOf(0);
      }
    });

    it('is refused when the manifest also names a version or a tag', async () => {
      const core = await run({
        repo,
        out: makeArtifact({
          ...master,
          extra: { version: '4.1.0', tag: '@polygonlabs/maticjs@4.1.0' }
        })
      });
      expect(core.failures.join('\n')).include('names a version or a tag');
      expect([...repo.refs.keys()]).to.deep.equal(['main']);
    });

    it('does not apply the master rule to a release', async () => {
      const core = await run({
        repo,
        out: makeArtifact(),
        ref: 'refs/tags/@polygonlabs/maticjs@4.1.0'
      });
      expect(core.failures).to.deep.equal([]);
      expect(repo.prs).lengthOf(1);
    });
  });

  it('uses the scratch branch and a dry run title for a dry run', async () => {
    await run({ repo, out: makeArtifact({ dryRun: true }) });
    expect([...repo.refs.keys()].sort()).to.deep.equal(['docs/matic-js-sync-dryrun', 'main']);
    expect(repo.prs[0]?.title).to.match(/^\[dry run\] docs\(matic-js\): sync/);
    expect(repo.prs[0]?.reviewers).to.deep.equal([]);
  });

  it('fails the run, leaving the branch alone, when it holds a commit that is not the bot’s', async () => {
    await run({ repo, out: makeArtifact() });
    const bot = repo.refs.get(BRANCH) ?? '';
    const human = repo.addCommit({
      parent: bot,
      author: 'someone',
      files: new Map(repo.files({ ref: BRANCH }))
    });
    repo.refs.set(BRANCH, human);
    const core = await run({ repo, out: makeArtifact({ version: '4.2.0' }) });
    expect(repo.refs.get(BRANCH)).equal(human);
    expect(core.failures.join('\n')).to.include('not the bot');
    expect(core.failures.join('\n')).to.include(`delete the branch ${BRANCH}`);
  });

  it('fails the run, leaving the branch alone, when a commit has the bot’s name but is not signed by GitHub', async () => {
    await run({ repo, out: makeArtifact() });
    const forged = repo.addCommit({
      parent: repo.refs.get('main') ?? null,
      author: BOT,
      verified: false,
      files: new Map(repo.files({ ref: BRANCH }))
    });
    repo.refs.set(BRANCH, forged);
    const core = await run({ repo, out: makeArtifact({ version: '4.2.0' }) });
    expect(repo.refs.get(BRANCH)).equal(forged);
    expect(core.failures.join('\n')).to.include('not signed by GitHub');
  });

  it('fails the run, leaving the branch alone, when its pull request was closed', async () => {
    await run({ repo, out: makeArtifact() });
    const head = repo.refs.get(BRANCH);
    repo.close({ number: 1 });
    const core = await run({ repo, out: makeArtifact({ version: '4.2.0' }) });
    expect(repo.refs.get(BRANCH)).equal(head);
    expect(core.failures.join('\n')).to.include('pull request #1 is closed');
    expect(core.failures.join('\n')).to.include(`delete the branch ${BRANCH}`);
    expect(repo.prs).lengthOf(1);
  });

  it('is not stopped by an old pull request of the same branch name whose head is another commit', async () => {
    // The first sync was merged and its branch deleted; GitHub still lists
    // that pull request for the name when the branch is made again.
    await run({ repo, out: makeArtifact() });
    repo.close({ number: 1 });
    repo.refs.delete(BRANCH);
    const core = await run({ repo, out: makeArtifact({ version: '4.2.0' }) });
    expect(core.failures).to.deep.equal([]);
    expect(repo.prs.map((pr) => [pr.number, pr.state])).to.deep.equal([
      [1, 'closed'],
      [2, 'open']
    ]);
    expect(repo.prs[1]?.title).to.include('4.2.0');
    // And a branch that is still there, bot-only, with only such an old pull
    // request, is finished and not skipped.
    repo.close({ number: 2 });
    const stale = repo.refs.get(BRANCH) ?? '';
    repo.refs.set(
      BRANCH,
      repo.addCommit({
        parent: repo.refs.get('main') ?? null,
        author: BOT,
        files: new Map(repo.files({ ref: 'main' }))
      })
    );
    expect(repo.refs.get(BRANCH)).not.equal(stale);
    const again = await run({ repo, out: makeArtifact({ version: '4.3.0' }) });
    expect(again.failures).to.deep.equal([]);
    expect(repo.prs.at(-1)).to.include({ number: 3, state: 'open' });
  });

  it('finishes a branch that a run left without a pull request, and fails if it is not the bot’s', async () => {
    await run({ repo, out: makeArtifact() });
    repo.prs.length = 0;
    const core = await run({ repo, out: makeArtifact() });
    expect(core.failures).to.deep.equal([]);
    expect(repo.prs).lengthOf(1);
    expect(repo.prs[0]).to.include({ state: 'open', draft: true });

    repo.prs.length = 0;
    repo.refs.set(
      BRANCH,
      repo.addCommit({
        parent: repo.refs.get(BRANCH) ?? null,
        author: 'someone',
        files: new Map(repo.files({ ref: BRANCH }))
      })
    );
    const refused = await run({ repo, out: makeArtifact() });
    expect(refused.failures.join('\n')).to.include('not the bot');
    expect(repo.prs).lengthOf(0);
  });

  describe('refuses an artifact before any write', () => {
    const expectNothingWritten = (core: Core, message: string) => {
      expect(core.failures.join('\n')).to.include(message);
      expect([...repo.refs.keys()]).to.deep.equal(['main']);
      expect(repo.prs).lengthOf(0);
    };

    it('with a path outside the two folders', async () => {
      const files = { ...NEW_FILES, '.github/workflows/evil.mdx': 'x\n' };
      expectNothingWritten(await run({ repo, out: makeArtifact({ files }) }), 'Paths outside');
    });

    it('with a navigation that names a page the files lack', async () => {
      const nav = [...NAV, 'tools/matic-js/ghost'];
      expectNothingWritten(await run({ repo, out: makeArtifact({ nav }) }), 'file set lacks');
    });

    it('with a manifest that names a file the artifact does not hold', async () => {
      const out = makeArtifact();
      rmSync(join(out, 'files/tools/matic-js/reference/A.mdx'));
      expectNothingWritten(await run({ repo, out }), 'ENOENT');
    });

    it('with a symlinked file', async () => {
      const out = makeArtifact();
      rmSync(join(out, 'files/tools/matic-js/reference/A.mdx'));
      symlinkSync(join(out, 'manifest.json'), join(out, 'files/tools/matic-js/reference/A.mdx'));
      expectNothingWritten(await run({ repo, out }), 'resolves outside the artifact');
    });

    it('with a symlinked folder that leads out of the artifact', async () => {
      const out = makeArtifact();
      const elsewhere = mkdtempSync(join(tmpdir(), 'docs-sync-elsewhere-'));
      created.push(elsewhere);
      writeFileSync(join(elsewhere, 'A.mdx'), '# stolen\n');
      rmSync(join(out, 'files/tools/matic-js/reference'), { recursive: true });
      symlinkSync(elsewhere, join(out, 'files/tools/matic-js/reference'));
      expectNothingWritten(await run({ repo, out }), 'resolves outside the artifact');
    });
  });

  it('does not print the text of a docs.json that is not valid JSON', async () => {
    repo = new DocsRepo({
      files: { ...mainFiles(), 'docs.json': '{ "internal": "private-token-123" oops }\n' }
    });
    const core = await run({ repo, out: makeArtifact() });
    expect(core.failures.join('\n')).to.include('not valid JSON');
    expect(core.log).not.include('private-token-123');
    expect(core.log).not.include('oops');
    expect([...repo.refs.keys()]).to.deep.equal(['main']);
  });

  it('refuses to rewrite a docs.json that is not in canonical form', async () => {
    repo = new DocsRepo({
      files: { ...mainFiles(), 'docs.json': JSON.stringify(JSON.parse(mainFiles()['docs.json'])) }
    });
    const core = await run({ repo, out: makeArtifact() });
    expect(core.failures.join('\n')).to.include('canonical form');
    expect([...repo.refs.keys()]).to.deep.equal(['main']);
  });
});
