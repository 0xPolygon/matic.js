/**
 * `prepare.mjs` reads the generated docs from a git tag. These tests run it
 * against a real throwaway repository, because what matters is what git
 * holds at the tag: the files at the tag and not the working tree, no
 * symlinks, and nothing that is not `.mdx` below the two folders.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

interface PrepareModule {
  listTags: (params: { cwd: string }) => string[];
  isOnBaseBranch: (params: { cwd: string; tag: string; baseRef: string }) => boolean;
  readTagFiles: (params: { cwd: string; commit: string }) => Map<string, Buffer>;
  readTagNav: (params: { cwd: string; commit: string }) => unknown[];
}
const prepareUrl = new URL('../../../../.github/scripts/docs-sync/prepare.mjs', import.meta.url);
const { isOnBaseBranch, listTags, readTagFiles, readTagNav }: PrepareModule = await import(
  prepareUrl.href
);

const SOURCE = 'packages/maticjs/docs/reference';
const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const git = ({ cwd, args }: { cwd: string; args: string[] }) => {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' }
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const docsJson = (pages: string[]) =>
  `${JSON.stringify({
    navigation: {
      tabs: [
        {
          groups: [
            { group: 'Matic.js', pages: ['tools/matic-js/reference-overview'] },
            { group: 'API reference', pages }
          ]
        }
      ]
    }
  })}\n`;

const makeRepo = ({ files }: { files: Record<string, string> }) => {
  const cwd = mkdtempSync(join(tmpdir(), 'docs-sync-repo-'));
  created.push(cwd);
  git({ cwd, args: ['init', '-q', '-b', 'master'] });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  return cwd;
};

const commitAll = ({ cwd, message }: { cwd: string; message: string }) => {
  git({ cwd, args: ['add', '-A'] });
  git({ cwd, args: ['commit', '-q', '-m', message] });
  return git({ cwd, args: ['rev-parse', 'HEAD'] });
};

const baseFiles = {
  [`${SOURCE}/tools/matic-js/reference-overview.mdx`]: '# overview\n',
  [`${SOURCE}/tools/matic-js/reference/A.mdx`]: '# A v1\n',
  [`${SOURCE}/snippets/matic-js/examples/x.mdx`]: 'x\n',
  [`${SOURCE}/docs.json`]: docsJson(['tools/matic-js/reference/A']),
  // Not below the two folders: must never be read.
  [`${SOURCE}/.mintignore`]: 'ignored\n',
  [`${SOURCE}/other/readme.md`]: 'other\n',
  'packages/maticjs/package.json': '{}\n'
};

describe('prepare.mjs reading a tag', () => {
  // Each of these builds throwaway repositories and spawns git a dozen times or more,
  // which can take longer than the 5 s default when the test workers share the machine.
  it(
    'reads the files and the navigation as the tag holds them, not as the working tree does',
    { timeout: 30_000 },
    () => {
      const cwd = makeRepo({ files: baseFiles });
      const tagged = commitAll({ cwd, message: 'release' });
      git({ cwd, args: ['tag', '@polygonlabs/maticjs@4.1.0', tagged] });

      // A later commit changes a page and the navigation; the tag must not see it.
      writeFileSync(join(cwd, SOURCE, 'tools/matic-js/reference/A.mdx'), '# A v2\n');
      writeFileSync(join(cwd, SOURCE, 'tools/matic-js/reference/B.mdx'), '# B\n');
      writeFileSync(join(cwd, SOURCE, 'docs.json'), docsJson(['tools/matic-js/reference/B']));
      commitAll({ cwd, message: 'later' });

      const files = readTagFiles({ cwd, commit: tagged });
      expect([...files.keys()].sort()).to.deep.equal([
        'snippets/matic-js/examples/x.mdx',
        'tools/matic-js/reference-overview.mdx',
        'tools/matic-js/reference/A.mdx'
      ]);
      expect(files.get('tools/matic-js/reference/A.mdx')?.toString('utf8')).equal('# A v1\n');
      expect(JSON.stringify(readTagNav({ cwd, commit: tagged }))).to.include(
        'tools/matic-js/reference/A'
      );
      expect(JSON.stringify(readTagNav({ cwd, commit: tagged }))).not.include('reference/B');
    }
  );

  it('lists only the package tags', () => {
    const cwd = makeRepo({ files: baseFiles });
    commitAll({ cwd, message: 'release' });
    for (const tag of [
      '@polygonlabs/maticjs@4.1.0',
      '@polygonlabs/maticjs@4.2.0-pre.1',
      'v1',
      '@x/y@1.0.0'
    ]) {
      git({ cwd, args: ['tag', tag] });
    }
    expect(listTags({ cwd }).sort()).to.deep.equal([
      '@polygonlabs/maticjs@4.1.0',
      '@polygonlabs/maticjs@4.2.0-pre.1'
    ]);
  });

  it('fails when the commit has no generated docs', () => {
    const cwd = makeRepo({ files: { 'README.md': 'hi\n' } });
    const commit = commitAll({ cwd, message: 'no docs' });
    expect(() => readTagFiles({ cwd, commit })).to.throw('No generated docs');
  });

  it('refuses a symlink below the two folders', () => {
    const cwd = makeRepo({ files: baseFiles });
    symlinkSync('/etc/passwd', join(cwd, SOURCE, 'tools/matic-js/link.mdx'));
    const commit = commitAll({ cwd, message: 'symlink' });
    expect(() => readTagFiles({ cwd, commit })).to.throw('not a regular file');
  });

  it('refuses a file that is not .mdx below the two folders', { timeout: 30_000 }, () => {
    for (const path of ['tools/matic-js/diagram.png', 'snippets/matic-js/examples/run.sh']) {
      const cwd = makeRepo({ files: { ...baseFiles, [`${SOURCE}/${path}`]: 'x' } });
      const commit = commitAll({ cwd, message: 'extra' });
      expect(() => readTagFiles({ cwd, commit }), path).to.throw('not an .mdx file');
    }
  });

  it('runs end to end as a script and writes the manifest and the files of the highest stable tag', () => {
    const cwd = makeRepo({ files: baseFiles });
    const tagged = commitAll({ cwd, message: 'release' });
    git({ cwd, args: ['tag', '@polygonlabs/maticjs@4.1.0', tagged] });
    git({ cwd, args: ['tag', '@polygonlabs/maticjs@4.2.0-pre.1', tagged] });
    const out = join(mkdtempSync(join(tmpdir(), 'docs-sync-out-test-')), 'out');
    created.push(join(out, '..'));
    const run = spawnSync(
      process.execPath,
      [prepareUrl.pathname, '--out', out, '--base-ref', 'master', '--dry-run'],
      {
        cwd,
        encoding: 'utf8'
      }
    );
    expect(run.status, run.stderr).equal(0);
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    expect(manifest).to.include({
      version: '4.1.0',
      tag: '@polygonlabs/maticjs@4.1.0',
      commitSha: tagged,
      dryRun: true
    });
    expect(manifest.files).to.deep.equal([
      'snippets/matic-js/examples/x.mdx',
      'tools/matic-js/reference-overview.mdx',
      'tools/matic-js/reference/A.mdx'
    ]);
    expect(readFileSync(join(out, 'files/tools/matic-js/reference/A.mdx'), 'utf8')).equal(
      '# A v1\n'
    );
  });

  describe('only a tag on the default branch', () => {
    // master holds the 4.1.0 release; a stray 99.0.0 tag sits on a commit of
    // another branch that was never merged.
    const makeStrayRepo = () => {
      const cwd = makeRepo({ files: baseFiles });
      const released = commitAll({ cwd, message: 'release' });
      git({ cwd, args: ['tag', '@polygonlabs/maticjs@4.1.0', released] });
      git({ cwd, args: ['checkout', '-q', '-b', 'stray'] });
      writeFileSync(join(cwd, SOURCE, 'tools/matic-js/reference/A.mdx'), '# A stray\n');
      const stray = commitAll({ cwd, message: 'stray' });
      git({ cwd, args: ['tag', '@polygonlabs/maticjs@99.0.0', stray] });
      git({ cwd, args: ['checkout', '-q', 'master'] });
      return { cwd, released, stray };
    };
    const prepare = ({
      cwd,
      args,
      env
    }: {
      cwd: string;
      args: string[];
      env?: Record<string, string>;
    }) => {
      const out = join(mkdtempSync(join(tmpdir(), 'docs-sync-out-test-')), 'out');
      created.push(join(out, '..'));
      const run = spawnSync(
        process.execPath,
        [prepareUrl.pathname, '--out', out, '--base-ref', 'master', ...args],
        { cwd, encoding: 'utf8', env: { ...process.env, ...env } }
      );
      return { run, out };
    };

    it('tells a tag that is an ancestor of the base ref from one that is not', () => {
      const { cwd } = makeStrayRepo();
      expect(isOnBaseBranch({ cwd, tag: '@polygonlabs/maticjs@4.1.0', baseRef: 'master' })).equal(
        true
      );
      expect(isOnBaseBranch({ cwd, tag: '@polygonlabs/maticjs@99.0.0', baseRef: 'master' })).equal(
        false
      );
    });

    it('fails, and does not read it as "not on the branch", when the base ref does not exist', () => {
      const { cwd } = makeStrayRepo();
      expect(() =>
        isOnBaseBranch({ cwd, tag: '@polygonlabs/maticjs@4.1.0', baseRef: 'origin/missing' })
      ).throw('git merge-base failed');
    });

    it('skips a higher stray tag and syncs the highest tag that is on the branch', () => {
      const { cwd, released } = makeStrayRepo();
      const { run, out } = prepare({ cwd, args: [] });
      expect(run.status, run.stderr).equal(0);
      const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
      expect(manifest).include({ version: '4.1.0', commitSha: released });
      expect(readFileSync(join(out, 'files/tools/matic-js/reference/A.mdx'), 'utf8')).equal(
        '# A v1\n'
      );
    });

    it('refuses an explicit version whose tag is on an unmerged commit, and writes nothing', () => {
      const { cwd } = makeStrayRepo();
      const { run, out } = prepare({ cwd, args: ['--target', '99.0.0'] });
      expect(run.status).equal(1);
      expect(run.stderr).include('not on the default branch');
      expect(existsSync(out)).equal(false);
    });
  });

  describe('the master source', () => {
    const MASTER = { GITHUB_REF: 'refs/heads/master', DOCS_SYNC_SOURCE: 'master' };

    // A tag marks release 4.1.0; master has since changed a page and holds a
    // new one, and there is a branch with yet another change.
    const makeMasterRepo = () => {
      const cwd = makeRepo({ files: baseFiles });
      const released = commitAll({ cwd, message: 'release' });
      git({ cwd, args: ['tag', '@polygonlabs/maticjs@4.1.0', released] });
      writeFileSync(join(cwd, SOURCE, 'tools/matic-js/reference/A.mdx'), '# A on master\n');
      writeFileSync(join(cwd, SOURCE, 'tools/matic-js/reference/B.mdx'), '# B on master\n');
      writeFileSync(
        join(cwd, SOURCE, 'docs.json'),
        docsJson(['tools/matic-js/reference/A', 'tools/matic-js/reference/B'])
      );
      const tip = commitAll({ cwd, message: 'docs only' });
      git({ cwd, args: ['checkout', '-q', '-b', 'topic'] });
      writeFileSync(join(cwd, SOURCE, 'tools/matic-js/reference/A.mdx'), '# A on topic\n');
      commitAll({ cwd, message: 'topic' });
      git({ cwd, args: ['checkout', '-q', 'master'] });
      return { cwd, released, tip };
    };
    const prepare = ({
      cwd,
      args = [],
      env = MASTER
    }: {
      cwd: string;
      args?: string[];
      env?: Record<string, string>;
    }) => {
      const out = join(mkdtempSync(join(tmpdir(), 'docs-sync-out-test-')), 'out');
      created.push(join(out, '..'));
      const run = spawnSync(
        process.execPath,
        [prepareUrl.pathname, '--out', out, '--base-ref', 'master', ...args],
        { cwd, encoding: 'utf8', env: { ...process.env, DOCS_SYNC_SOURCE: '', ...env } }
      );
      return { run, out };
    };

    it('reads the files and the navigation from the tip of master and records that commit, with no version or tag', () => {
      const { cwd, tip } = makeMasterRepo();
      const { run, out } = prepare({ cwd });
      expect(run.status, run.stderr).equal(0);
      const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
      expect(manifest).include({ source: 'master', commitSha: tip, dryRun: false });
      expect(manifest).not.have.any.keys('version', 'tag');
      expect(manifest.files).deep.equal([
        'snippets/matic-js/examples/x.mdx',
        'tools/matic-js/reference-overview.mdx',
        'tools/matic-js/reference/A.mdx',
        'tools/matic-js/reference/B.mdx'
      ]);
      expect(JSON.stringify(manifest.nav)).include('reference/B');
      expect(readFileSync(join(out, 'files/tools/matic-js/reference/A.mdx'), 'utf8')).equal(
        '# A on master\n'
      );
    });

    it('works with no tag at all, and applies the dry run flag', () => {
      const cwd = makeRepo({ files: baseFiles });
      commitAll({ cwd, message: 'docs' });
      const { run, out } = prepare({ cwd, args: ['--dry-run'] });
      expect(run.status, run.stderr).equal(0);
      expect(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))).include({
        source: 'master',
        dryRun: true
      });
    });

    it('is refused unless the run is on refs/heads/master, and writes nothing', () => {
      const { cwd } = makeMasterRepo();
      for (const GITHUB_REF of ['refs/heads/topic', 'refs/tags/@polygonlabs/maticjs@4.1.0', '']) {
        const { run, out } = prepare({ cwd, env: { ...MASTER, GITHUB_REF } });
        expect(run.status, GITHUB_REF).equal(1);
        expect(run.stderr, GITHUB_REF).include('only allowed from refs/heads/master');
        expect(existsSync(out)).equal(false);
      }
    });

    it('refuses a target_version together with the master source, and an unknown source', () => {
      const { cwd } = makeMasterRepo();
      const target = prepare({ cwd, args: ['--target', '4.1.0'] });
      expect(target.run.status).equal(1);
      expect(target.run.stderr).include('cannot be combined with source=master');
      const unknown = prepare({ cwd, env: { ...MASTER, DOCS_SYNC_SOURCE: 'main' } });
      expect(unknown.run.status).equal(1);
      expect(unknown.run.stderr).include('source must be one of release, master');
    });

    it('leaves the release source as it was, whatever the ref, and keeps the tag-on-master rule', () => {
      const { cwd, released } = makeMasterRepo();
      for (const env of [
        { GITHUB_REF: 'refs/tags/@polygonlabs/maticjs@4.1.0', DOCS_SYNC_SOURCE: '' },
        { GITHUB_REF: 'refs/heads/master', DOCS_SYNC_SOURCE: 'release' }
      ]) {
        const { run, out } = prepare({ cwd, env });
        expect(run.status, run.stderr).equal(0);
        const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
        expect(manifest).include({ source: 'release', version: '4.1.0', commitSha: released });
        expect(readFileSync(join(out, 'files/tools/matic-js/reference/A.mdx'), 'utf8')).equal(
          '# A v1\n'
        );
      }
      // A stray tag on the unmerged topic branch is still refused in release mode.
      git({ cwd, args: ['tag', '@polygonlabs/maticjs@99.0.0', 'topic'] });
      const stray = prepare({
        cwd,
        args: ['--target', '99.0.0'],
        env: { GITHUB_REF: 'refs/heads/master', DOCS_SYNC_SOURCE: 'release' }
      });
      expect(stray.run.stderr).include('not on the default branch');
    });
  });
});
