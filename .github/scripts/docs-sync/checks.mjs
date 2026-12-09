/**
 * The rules of the docs sync, as pure functions with no I/O.
 *
 * Why they are separate from `prepare.mjs` and `open-pr.cjs`: `open-pr.cjs`
 * holds a token that can write to the docs repository, so it must treat the
 * artifact `prepare.mjs` built as hostile and check it itself. Both scripts
 * and the tests import these functions, which keeps the rules in one place
 * and lets a test run each rule on its own, without GitHub.
 *
 * Plain ESM, Node builtins only: the job that calls this installs nothing.
 */
import { createHash } from 'node:crypto';

export const TAG_PREFIX = '@polygonlabs/maticjs@';

// Where the generated docs live in this repository, and the two folders of
// the docs repository they are copied to. The folders keep the same names on
// both sides, below SOURCE_DIR here and at the root there.
export const SOURCE_DIR = 'packages/maticjs/docs/reference';
export const FOLDERS = ['tools/matic-js', 'snippets/matic-js'];
export const DOCS_JSON = 'docs.json';

// The navigation group of the docs repository whose pages are replaced, and
// the generated group appended to them.
export const GROUP = 'Matic.js';
export const API_GROUP = 'API reference';

export const BRANCH = 'docs/matic-js-sync';
export const DRY_RUN_BRANCH = 'docs/matic-js-sync-dryrun';
export const REVIEW_TEAM = 'product-applications';

// Bounds for one sync. The generated reference is about 130 pages of at most
// 40 KB; the limits are well above that and well below what GitHub's commit
// API accepts, so a runaway generator fails here, not at the API.
export const LIMITS = {
  maxFiles: 1000,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxNavDepth: 8,
  maxNavNodes: 2000,
  maxPathLength: 200
};

const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}$/;
// One path segment: no leading dot, so `..` and hidden files cannot match.
const SEGMENT = '[A-Za-z0-9_-][A-Za-z0-9._-]*';
const FOLDER_ALTERNATIVES = FOLDERS.map((f) => f.replaceAll('/', '\\/')).join('|');
const DOC_PATH = new RegExp(`^(?:${FOLDER_ALTERNATIVES})(?:/${SEGMENT})*/${SEGMENT}\\.mdx$`);
const FOLDER_PREFIXES = FOLDERS.map((f) => `${f}/`);
// A page as navigation names it: the file path without its extension.
const PAGE = new RegExp(`^tools/matic-js(?:/${SEGMENT})+$`);

export const isStableVersion = (version) => typeof version === 'string' && STABLE.test(version);

export const tagFor = (version) => `${TAG_PREFIX}${version}`;

export const isCommitId = (value) => typeof value === 'string' && COMMIT.test(value);

/** A path the sync may write: an `.mdx` file below one of the two folders. */
export const isDocsPath = (path) =>
  typeof path === 'string' && path.length <= LIMITS.maxPathLength && DOC_PATH.test(path);

/** Whether a path of the docs repository is in a folder the sync owns. */
export const isOwnedPath = (path) => FOLDER_PREFIXES.some((prefix) => path.startsWith(prefix));

export const compareVersions = ({ a, b }) => {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
};

/**
 * The version to sync. An exact `requested` version must be stable, have a
 * tag, and `isReleased(tag)` must hold for it. With none, the highest stable
 * tag for which `isReleased` holds wins: tags of prereleases are ignored, and
 * the order of tag pushes does not matter, so a late patch of an older line
 * can never move the docs backwards.
 *
 * `isReleased` says whether the tag's commit is on the default branch. A tag
 * can be pushed on any commit by anyone who may push tags, so a stray
 * `@polygonlabs/maticjs@99.0.0` on an unmerged commit would otherwise be the
 * highest tag and win; here it is skipped, and named when it is requested.
 */
export const resolveTarget = ({ tags, requested, isReleased }) => {
  const versions = tags
    .filter((tag) => tag.startsWith(TAG_PREFIX))
    .map((tag) => tag.slice(TAG_PREFIX.length))
    .filter(isStableVersion);
  const wanted = typeof requested === 'string' ? requested.trim() : '';
  if (wanted !== '') {
    if (!isStableVersion(wanted)) {
      throw new Error(`target_version "${wanted}" is not an exact stable version (X.Y.Z)`);
    }
    if (!versions.includes(wanted)) throw new Error(`There is no tag ${tagFor(wanted)}`);
    if (!isReleased(tagFor(wanted))) {
      throw new Error(`The commit of ${tagFor(wanted)} is not on the default branch`);
    }
    return { version: wanted, tag: tagFor(wanted) };
  }
  const highest = [...versions]
    .sort((a, b) => compareVersions({ a: b, b: a }))
    .find((version) => isReleased(tagFor(version)));
  if (highest === undefined) {
    throw new Error(`There is no stable tag ${TAG_PREFIX}X.Y.Z on the default branch`);
  }
  return { version: highest, tag: tagFor(highest) };
};

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const NAV_GROUP_KEYS = new Set(['group', 'pages', 'expanded']);

/**
 * Throws unless `nav` is a list of page paths and groups. A group has a
 * `group` title, a `pages` list and optionally `expanded`; any other key is
 * refused, because the sync copies the nav into the docs repository's
 * `docs.json` and must not carry a key it has not looked at.
 */
export const validateNav = ({ nav }) => {
  if (!Array.isArray(nav) || nav.length === 0) throw new Error('The navigation is not a list');
  let nodes = 0;
  const walk = ({ list, depth }) => {
    if (depth > LIMITS.maxNavDepth) throw new Error('The navigation is nested too deeply');
    for (const item of list) {
      nodes += 1;
      if (nodes > LIMITS.maxNavNodes) throw new Error('The navigation has too many entries');
      if (typeof item === 'string') {
        if (!PAGE.test(item) || item.length > LIMITS.maxPathLength) {
          throw new Error(`The navigation names a page outside tools/matic-js: ${item}`);
        }
        continue;
      }
      if (!isRecord(item)) throw new Error('A navigation entry is neither a page nor a group');
      const unknown = Object.keys(item).filter((key) => !NAV_GROUP_KEYS.has(key));
      if (unknown.length > 0) {
        throw new Error(`A navigation group has unexpected keys: ${unknown.join(', ')}`);
      }
      if (typeof item.group !== 'string' || item.group === '' || item.group.length > 100) {
        throw new Error('A navigation group has no title');
      }
      if (item.expanded !== undefined && typeof item.expanded !== 'boolean') {
        throw new Error(`The navigation group "${item.group}" has a non-boolean expanded`);
      }
      if (!Array.isArray(item.pages) || item.pages.length === 0) {
        throw new Error(`The navigation group "${item.group}" has no pages`);
      }
      walk({ list: item.pages, depth: depth + 1 });
    }
  };
  walk({ list: nav, depth: 1 });
};

/** Every page path a navigation names, in order, groups flattened. */
export const navPages = ({ nav }) =>
  nav.flatMap((item) => (typeof item === 'string' ? [item] : navPages({ nav: item.pages })));

/**
 * The navigation this repository generates for the docs repository's
 * "Matic.js" group: the pages of its own "Matic.js" group followed by its
 * "API reference" group as one object. The shape of the generated `docs.json`
 * is checked and a mismatch throws, so a change to the generator fails the
 * run instead of syncing a navigation nobody has looked at.
 */
export const extractNav = ({ docs }) => {
  const groups = docs?.navigation?.tabs?.[0]?.groups;
  if (!Array.isArray(groups) || groups.length !== 2) {
    throw new Error('docs.json: navigation.tabs[0].groups must hold exactly two groups');
  }
  const [first, second] = groups;
  if (!isRecord(first) || first.group !== GROUP || !Array.isArray(first.pages)) {
    throw new Error(`docs.json: the first group must be "${GROUP}" with a pages list`);
  }
  if (!isRecord(second) || second.group !== API_GROUP || !Array.isArray(second.pages)) {
    throw new Error(`docs.json: the second group must be "${API_GROUP}" with a pages list`);
  }
  const nav = [...first.pages, second];
  validateNav({ nav });
  return nav;
};

const stringify = (value) => `${JSON.stringify(value, null, 2)}\n`;

const findGroups = ({ node, found }) => {
  if (Array.isArray(node)) {
    for (const item of node) findGroups({ node: item, found });
  } else if (isRecord(node)) {
    if (node.group === GROUP) found.push(node);
    for (const value of Object.values(node)) findGroups({ node: value, found });
  }
  return found;
};

/**
 * The docs repository's `docs.json` with only the `pages` array of its single
 * "Matic.js" group replaced by `nav`. Everything else, redirects included,
 * is written back as parsed, so the file may differ only inside that array.
 * The original must survive a parse and stringify unchanged first; if it does
 * not, the write would also reformat unrelated lines, so the run fails and a
 * person decides.
 */
export const replaceGroupPages = ({ docsText, nav }) => {
  validateNav({ nav });
  const docs = JSON.parse(docsText);
  if (stringify(docs) !== docsText) {
    throw new Error(
      'The docs repository docs.json is not in canonical form (2-space JSON and a final newline); refusing to rewrite it'
    );
  }
  const groups = findGroups({ node: docs, found: [] });
  if (groups.length !== 1) {
    throw new Error(
      `The docs repository docs.json must hold exactly one group named "${GROUP}", found ${groups.length}`
    );
  }
  const [group] = groups;
  group.pages = nav;
  return stringify(docs);
};

/** The id git gives a file's content. */
export const blobSha = ({ buffer }) =>
  createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');

/**
 * What a sync does to the two folders. `existing` maps each path of the docs
 * repository's main branch to its git blob id; `next` maps each new path to
 * its bytes. A path in `next` that `existing` lacks is an addition, one whose
 * blob differs is a change, and a path of `existing` inside the two folders
 * that `next` lacks is a deletion, whatever its extension: the folders are
 * wholly owned by this sync.
 */
export const diffFileSets = ({ existing, next }) => {
  const additions = [];
  const changes = [];
  let unchanged = 0;
  for (const [path, buffer] of next) {
    const have = existing.get(path);
    if (have === undefined) additions.push(path);
    else if (have !== blobSha({ buffer })) changes.push(path);
    else unchanged += 1;
  }
  const deletions = [...existing.keys()].filter((path) => isOwnedPath(path) && !next.has(path));
  return {
    additions: additions.sort(),
    changes: changes.sort(),
    deletions: deletions.sort(),
    unchanged
  };
};

// Page content rules. They are a narrow deny-list, not a sanitiser: the docs
// site renders MDX, which can carry script, so the sync refuses the
// constructs that run code or load a foreign document and that the generator
// never writes. Content inside a fenced code block, and inline code, is text
// to the renderer, so it is not read. The pull request review in the docs
// repository is the control for everything these patterns do not name.
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INLINE_CODE = /`[^`\n]*`/g;
const SNIPPET_IMPORT =
  /^import\s+[A-Za-z_$][\w$]*\s+from\s+(['"])\/snippets\/matic-js\/(?!.*\.\.)[A-Za-z0-9_/.-]+\.mdx\1;?\s*$/;
const CONTENT_RULES = [
  {
    name: 'a script, iframe, object or embed tag',
    test: /<\s*(?:script|iframe|object|embed)\b/i
  },
  {
    name: 'a component definition (export const or export default)',
    test: /^[ \t]*export\s+(?:const|default)\b/m
  },
  {
    name: 'a javascript:, vbscript: or data: URL',
    test: /(?:\]\(|\b(?:href|src)\s*=\s*["'{]?|^[ \t]*\[[^\]]+\]:)\s*(?:javascript|vbscript|data)\s*:/im
  },
  {
    name: 'an event handler attribute',
    test: /<[A-Za-z][^>]*\son[a-z]+\s*=/i
  },
  { name: 'a dynamic import', test: /\bimport\s*\(/ }
];

/**
 * The text of a page outside its fenced code blocks and inline code, one entry
 * per line (`null` for a line inside a fence, so line numbers stay true). A
 * fence closes at a line of the same character at least as long as its opener;
 * one that never closes runs to the end, as the renderer reads it.
 */
const proseLines = ({ text }) => {
  let open = null;
  return text.split('\n').map((line) => {
    const match = FENCE.exec(line);
    if (open === null) {
      if (match) {
        open = match[1];
        return null;
      }
      return line.replace(INLINE_CODE, '');
    }
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (close && close[1][0] === open[0] && close[1].length >= open.length) open = null;
    return null;
  });
};

/**
 * Throws if the page `path` holds a construct on the deny-list outside its
 * code. Pages (`tools/matic-js/`) may import only a snippet of this package
 * with an MDX import of `/snippets/matic-js/...`; snippets may import nothing
 * outside a code fence. The message names the path, the line number and the
 * rule, never the line.
 */
export const checkContent = ({ path, text }) => {
  const isSnippet = path.startsWith('snippets/matic-js/');
  const lines = proseLines({ text });
  // The rules read the whole prose at once, because a tag can span lines; code
  // lines are blanked, not removed, so a match's line number is the page's.
  const prose = lines.map((line) => line ?? '').join('\n');
  for (const { name, test } of CONTENT_RULES) {
    const match = test.exec(prose);
    if (match) {
      const line = prose.slice(0, match.index).split('\n').length;
      throw new Error(`${path}:${line} holds ${name}`);
    }
  }
  lines.forEach((line, index) => {
    if (line === null) return;
    const where = `${path}:${index + 1}`;
    if (/^\s*import\b/.test(line) && (isSnippet || !SNIPPET_IMPORT.test(line))) {
      throw new Error(
        `${where} holds an import ${isSnippet ? 'outside a code fence' : 'that is not a snippet import'}`
      );
    }
  });
};

/**
 * Validates a manifest and its files and returns them as trusted values.
 * `readFile` returns the bytes the artifact holds for a path (it reads the
 * path under the artifact's `files/` folder), or throws. Every refusal names
 * the rule and, at most, a path of this repository.
 */
export const checkArtifact = ({ manifest, readFile }) => {
  if (!isRecord(manifest)) throw new Error('manifest.json is not an object');
  const { version, tag, commitSha, dryRun, nav, files: listed } = manifest;
  if (!isStableVersion(version)) throw new Error('manifest.json version is not X.Y.Z');
  if (tag !== tagFor(version)) throw new Error('manifest.json tag does not match its version');
  if (!isCommitId(commitSha)) throw new Error('manifest.json commitSha is not a commit id');
  if (typeof dryRun !== 'boolean') throw new Error('manifest.json dryRun is not a boolean');
  validateNav({ nav });
  if (!Array.isArray(listed) || listed.length === 0) {
    throw new Error('manifest.json lists no files');
  }
  if (listed.length > LIMITS.maxFiles) throw new Error('manifest.json lists too many files');
  if (new Set(listed).size !== listed.length) throw new Error('manifest.json repeats a path');
  const refused = listed.filter((path) => !isDocsPath(path));
  if (refused.length > 0) {
    throw new Error(
      `Paths outside tools/matic-js and snippets/matic-js, or not .mdx: ${refused.join(', ')}`
    );
  }
  const files = new Map();
  let total = 0;
  for (const path of listed) {
    const buffer = readFile(path);
    if (buffer.length === 0) throw new Error(`${path} is empty`);
    if (buffer.length > LIMITS.maxFileBytes) throw new Error(`${path} is larger than the limit`);
    total += buffer.length;
    if (total > LIMITS.maxTotalBytes) throw new Error('The files together exceed the limit');
    // Invalid UTF-8 would be committed raw but read lossily by every check.
    if (!Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer)) {
      throw new Error(`${path} is not valid UTF-8`);
    }
    if (buffer.includes(0)) throw new Error(`${path} contains a NUL byte`);
    checkContent({ path, text: buffer.toString('utf8') });
    files.set(path, buffer);
  }
  // Every page the navigation names must exist in the set, or the docs site
  // would link to a page that is not there. The reverse is not required.
  const missing = navPages({ nav }).filter((page) => !files.has(`${page}.mdx`));
  if (missing.length > 0) {
    throw new Error(`The navigation names ${missing.length} pages the file set lacks`);
  }
  return { version, tag, commitSha, dryRun, nav, files };
};

/**
 * Every blob below `folder` in a git tree, keyed by its path from the
 * repository root, with the blob's id as the value. `getTree({ treeSha,
 * recursive })` returns `{ tree: [{ path, type, sha }], truncated }` as the
 * GitHub API does. A folder that does not exist yields an empty map. The
 * walk goes down one folder at a time, so the repository's whole tree, which
 * can be too large for one recursive call, is never requested; a listing
 * GitHub truncated throws, since a missing entry would read as "not there"
 * and be deleted.
 */
export const listFolder = async ({ getTree, treeSha, folder }) => {
  let sha = treeSha;
  for (const name of folder.split('/')) {
    const { tree } = await getTree({ treeSha: sha, recursive: false });
    const entry = tree.find((item) => item.path === name && item.type === 'tree');
    if (entry === undefined) return new Map();
    sha = entry.sha;
  }
  const { tree, truncated } = await getTree({ treeSha: sha, recursive: true });
  if (truncated) throw new Error(`The listing of ${folder} in the docs repository is truncated`);
  const files = new Map();
  for (const item of tree) {
    if (item.type === 'blob') files.set(`${folder}/${item.path}`, item.sha);
    else if (item.type === 'commit') {
      throw new Error(`The docs repository holds a submodule below ${folder}`);
    }
  }
  return files;
};
