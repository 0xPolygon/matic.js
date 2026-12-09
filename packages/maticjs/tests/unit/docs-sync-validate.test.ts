/**
 * The workflow validates the artifact in a step of its own, before the App
 * token is minted, with `validate.cjs`. These tests run that script on real
 * artifact directories and pin the order of the steps in the workflow, since
 * a refused artifact is only kept from the token if the step comes first.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

const root = new URL('../../../../', import.meta.url);
const validate = new URL('.github/scripts/docs-sync/validate.cjs', root).pathname;
const workflow = readFileSync(new URL('.github/workflows/docs-sync.yml', root), 'utf8');

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const makeArtifact = ({
  page,
  source = 'release'
}: {
  page: string;
  source?: 'release' | 'master';
}) => {
  const out = mkdtempSync(join(tmpdir(), 'docs-sync-validate-'));
  created.push(out);
  const path = 'tools/matic-js/reference-overview.mdx';
  mkdirSync(dirname(join(out, 'files', path)), { recursive: true });
  writeFileSync(join(out, 'files', path), page);
  writeFileSync(
    join(out, 'manifest.json'),
    JSON.stringify({
      source,
      ...(source === 'release' ? { version: '4.1.0', tag: '@polygonlabs/maticjs@4.1.0' } : {}),
      commitSha: 'a'.repeat(40),
      dryRun: false,
      nav: ['tools/matic-js/reference-overview'],
      files: [path]
    })
  );
  return out;
};

const run = ({ out, ref }: { out: string; ref?: string }) =>
  spawnSync(process.execPath, [validate, out], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REF: ref ?? 'refs/heads/master' }
  });

describe('validate.cjs', () => {
  it('accepts a valid artifact', () => {
    const result = run({ out: makeArtifact({ page: '# Overview\n' }) });
    expect(result.status, result.stderr).equal(0);
    expect(result.stdout).include('is valid: 1 files');
  });

  it('refuses an artifact whose page holds a script, exiting non-zero with the reason', () => {
    const result = run({ out: makeArtifact({ page: '# Overview\n\n<script>x</script>\n' }) });
    expect(result.status).equal(1);
    expect(result.stderr).include('tools/matic-js/reference-overview.mdx:3');
  });

  it('accepts a master artifact on refs/heads/master and refuses it anywhere else, before the token', () => {
    const out = makeArtifact({ page: '# Overview\n', source: 'master' });
    const ok = run({ out, ref: 'refs/heads/master' });
    expect(ok.status, ok.stderr).equal(0);
    expect(ok.stdout).include('master (unreleased)');
    for (const ref of [
      'refs/heads/feature',
      'refs/tags/@polygonlabs/maticjs@4.1.0',
      'refs/pull/1/merge'
    ]) {
      const refused = run({ out, ref });
      expect(refused.status, ref).equal(1);
      expect(refused.stderr, ref).include('only allowed from refs/heads/master');
    }
  });

  it('does not ask a release artifact for any particular ref', () => {
    const out = makeArtifact({ page: '# Overview\n' });
    for (const ref of ['refs/tags/@polygonlabs/maticjs@4.1.0', 'refs/heads/master']) {
      expect(run({ out, ref }).status, ref).equal(0);
    }
  });

  it('refuses a directory that is not an artifact', () => {
    const empty = mkdtempSync(join(tmpdir(), 'docs-sync-validate-empty-'));
    created.push(empty);
    expect(run({ out: empty }).status).equal(1);
  });
});

describe('docs-sync.yml', () => {
  it('validates the artifact in a step before the App token is minted', () => {
    const validation = workflow.indexOf('docs-sync/validate.cjs');
    const token = workflow.indexOf('actions/create-github-app-token');
    expect(validation).greaterThan(-1);
    expect(token).greaterThan(-1);
    expect(validation).lessThan(token);
  });

  it('offers a manual source choice of release (the default) or master, and no push to master', () => {
    expect(workflow).match(
      /^ {6}source:\n(?: {8}.*\n)*? {8}type: choice\n {8}options:\n {10}- release\n {10}- master\n {8}default: release$/m
    );
    expect(workflow).match(/^ {10}DOCS_SYNC_SOURCE: \$\{\{ inputs\.source \}\}$/m);
    // Only tags push, so a push to master starts nothing.
    expect(workflow).not.match(/^ {4}branches:/m);
    expect(workflow).match(/^ {2}push:\n {4}tags:\n {6}- '@polygonlabs\/maticjs@\*'\n/m);
  });

  it('asks for a token for the docs repository only', () => {
    expect(workflow).match(/^ {10}repositories: new-polygon-docs$/m);
    expect(workflow).not.match(/^ {10}permission-(?!contents|pull-requests)/m);
  });
});
