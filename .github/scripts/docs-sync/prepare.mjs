/**
 * Reads the generated docs of a released `@polygonlabs/maticjs` version from
 * the git tag that marks it and writes everything the pull-request step
 * needs to a directory: a manifest and the files.
 *
 * Why a plain script and not workflow YAML: the same code runs on a runner
 * and on a laptop (`node prepare.mjs --out DIR` in a clone with the tags), so
 * a sync can be rehearsed before the workflow touches anything. Why it reads
 * git objects and not the working tree: the files must be exactly the ones
 * the tag holds, whatever commit the workflow run started on. It runs no code
 * from them, makes no network call and holds no token for the docs
 * repository; `open-pr.cjs` validates everything it writes again before the
 * first API write.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  checkArtifact,
  checkSourceRef,
  DOCS_JSON,
  extractNav,
  FOLDERS,
  isCommitId,
  resolveTarget,
  SOURCE_DIR,
  SOURCES,
  TAG_PREFIX
} from './checks.mjs';

// Deliberately a second copy of the path rule in checks.mjs: each side checks
// the files independently, so a mistake in one cannot widen the other. Paths
// here are repository paths, with the generated folder in front.
const SEGMENT = '[A-Za-z0-9_-][A-Za-z0-9._-]*';
const SOURCE_PATH = new RegExp(
  `^packages/maticjs/docs/reference/(?:tools|snippets)/matic-js(?:/${SEGMENT})*/${SEGMENT}\\.mdx$`
);
const REGULAR_FILE_MODES = new Set(['100644', '100755']);
const MAX_BUFFER = 64 * 1024 * 1024;

const git = ({ cwd, args }) => {
  const result = spawnSync('git', args, { cwd, maxBuffer: MAX_BUFFER });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.toString('utf8').trim()}`);
  }
  return result.stdout;
};

export const DEFAULT_BASE_REF = 'origin/master';

/**
 * Whether the tag's commit is reachable from `baseRef`, the default branch.
 * Exit 1 means "not an ancestor"; any other failure (a missing ref, a tag that
 * does not resolve) throws, because reading it as "not an ancestor" would hide
 * a broken checkout behind a plausible refusal.
 */
export const isOnBaseBranch = ({ cwd, tag, baseRef }) => {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', `${tag}^{commit}`, baseRef], {
    cwd
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base failed for ${tag}: ${result.stderr.toString('utf8').trim()}`);
};

export const resolveOutDir = ({ out }) =>
  out === undefined ? mkdtempSync(join(tmpdir(), 'docs-sync-out-')) : resolve(out);

/** The names of the tags in the repository at `cwd` that carry the package's prefix. */
export const listTags = ({ cwd }) =>
  git({ cwd, args: ['tag', '--list', `${TAG_PREFIX}*`] })
    .toString('utf8')
    .split('\n')
    .filter((tag) => tag !== '');

/**
 * The generated `.mdx` files at a commit, keyed by their path in the docs
 * repository. A symlink, a submodule or a file that is not `.mdx` below the
 * two folders fails the run: the generator does not produce them, so one
 * means something changed that a person should look at.
 */
export const readTagFiles = ({ cwd, commit }) => {
  const roots = FOLDERS.map((folder) => `${SOURCE_DIR}/${folder}`);
  const listing = git({ cwd, args: ['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...roots] })
    .toString('utf8')
    .split('\0')
    .filter((record) => record !== '');
  const files = new Map();
  for (const record of listing) {
    const tab = record.indexOf('\t');
    const [mode, type, sha] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (type !== 'blob' || !REGULAR_FILE_MODES.has(mode)) {
      throw new Error(`${path} is not a regular file (mode ${mode})`);
    }
    if (!SOURCE_PATH.test(path)) throw new Error(`${path} is not an .mdx file the sync may copy`);
    files.set(path.slice(SOURCE_DIR.length + 1), git({ cwd, args: ['cat-file', 'blob', sha] }));
  }
  if (files.size === 0) throw new Error(`No generated docs under ${SOURCE_DIR} at ${commit}`);
  return files;
};

export const readTagNav = ({ cwd, commit }) => {
  const text = git({ cwd, args: ['show', `${commit}:${SOURCE_DIR}/${DOCS_JSON}`] }).toString(
    'utf8'
  );
  return extractNav({ docs: JSON.parse(text) });
};

const parseArgs = ({ argv }) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      i += 1;
      args.out = argv[i];
    } else if (arg === '--target') {
      i += 1;
      args.target = argv[i];
    } else if (arg === '--base-ref') {
      i += 1;
      args.baseRef = argv[i];
    } else if (arg === '--source') {
      i += 1;
      args.source = argv[i];
    } else if (arg === '--ref') {
      i += 1;
      args.ref = argv[i];
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }
  return args;
};

const HELP = `Usage: node prepare.mjs [--out DIR] [--source release|master] [--target X.Y.Z] [--base-ref REF] [--ref GITHUB_REF] [--dry-run]

Reads packages/maticjs/docs/reference/{${FOLDERS.join(',')}} and docs.json at the tag of
the highest stable ${TAG_PREFIX}X.Y.Z (or --target) and writes manifest.json and files/ to DIR.
Only a tag whose commit is reachable from REF (default ${DEFAULT_BASE_REF}) can be the target.
With --source master it reads them from the current tip of REF instead, for a docs change that has no
release; it needs --ref refs/heads/master (in Actions, GITHUB_REF) and no --target.
Run it in a clone that has the tags and that branch. It changes nothing in the repository.
`;

const setOutputs = ({ values }) => {
  const file = process.env.GITHUB_OUTPUT;
  const text = Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
  if (file) appendFileSync(file, text);
  else process.stdout.write(text);
};

export const main = () => {
  const args = parseArgs({ argv: process.argv.slice(2) });
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const cwd = process.cwd();
  const requested = args.target ?? process.env.DOCS_SYNC_TARGET ?? '';
  const dryRun = args.dryRun === true || process.env.DOCS_SYNC_DRY_RUN === 'true';
  const out = resolveOutDir({ out: args.out });

  const baseRef = args.baseRef ?? process.env.DOCS_SYNC_BASE_REF ?? DEFAULT_BASE_REF;
  // An empty input (a tag push, the schedule) is the release source.
  const source = args.source ?? (process.env.DOCS_SYNC_SOURCE || 'release');
  if (!SOURCES.includes(source)) throw new Error(`source must be one of ${SOURCES.join(', ')}`);
  checkSourceRef({ source, ref: args.ref ?? process.env.GITHUB_REF });

  let version = null;
  let tag = null;
  let commit;
  if (source === 'master') {
    if (requested.trim() !== '')
      throw new Error('target_version cannot be combined with source=master');
    // Resolved once: the files and the navigation are read from this commit
    // and it is the one the manifest records, even if the branch moves on.
    commit = git({ cwd, args: ['rev-parse', '--verify', `${baseRef}^{commit}`] })
      .toString('utf8')
      .trim();
  } else {
    ({ version, tag } = resolveTarget({
      tags: listTags({ cwd }),
      requested,
      isReleased: (candidate) => isOnBaseBranch({ cwd, tag: candidate, baseRef })
    }));
    commit = git({ cwd, args: ['rev-parse', '--verify', `${tag}^{commit}`] })
      .toString('utf8')
      .trim();
  }
  if (!isCommitId(commit)) throw new Error(`${tag ?? baseRef} does not resolve to a commit`);

  const files = readTagFiles({ cwd, commit });
  const nav = readTagNav({ cwd, commit });
  const manifest = {
    source,
    ...(source === 'release' ? { version, tag } : {}),
    commitSha: commit,
    dryRun,
    nav,
    files: [...files.keys()].sort()
  };
  // The same checks open-pr.cjs runs, so a bad set fails here with the same
  // message instead of after the artifact is uploaded.
  checkArtifact({ manifest, readFile: (path) => files.get(path) });

  for (const [path, buffer] of files) {
    const target = join(out, 'files', path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buffer);
  }
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  setOutputs({ values: { source, version: version ?? 'unreleased', commit_sha: commit } });
  console.log(
    `Prepared ${tag ?? `master ${baseRef}`} (${commit.slice(0, 12)}): ${files.size} files.`
  );
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
