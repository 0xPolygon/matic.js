/**
 * Content checks for the meta sync artifact, run by `open-pr.cjs` before it
 * commits anything, and the release provenance check both scripts share.
 *
 * Why they exist: the artifact comes from a job that installed and ran a
 * freshly published third-party package, so every byte of it is attacker
 * controlled. A path allowlist alone would still let a hostile release put
 * an extra dependency in package.json, a tarball URL in the lockfile or a
 * trailing statement in an ABI file, and the App token would then sign it.
 * Each check therefore pins a file to the exact shape the legitimate bump
 * produces and throws a plain Error on anything else.
 *
 * Plain ESM, Node builtins only (plus the shared ABI file format, read from
 * the trusted checkout): the job that calls this installs nothing. The
 * attestation lookup uses the runtime's global `fetch`.
 */
// A relative path, not the package name: the job that runs this installs
// nothing, so only the checkout's own files can be imported.
// eslint-disable-next-line import-x/no-relative-packages
import { parseAbiFile, renderAbiFile } from '../../../packages/maticjs/scripts/abi-file-format.mjs';
import {
  deriveBump,
  describeAll,
  isIdentifier,
  isInternalType,
  renderChangeset,
  summarizeAbiChange,
  typeList
} from './render.mjs';

const META = '@polygonlabs/meta';
const PACKAGE_JSON = 'packages/maticjs/package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const ABI_DIR = 'packages/maticjs/src/abi/';
// The Plasma bridge's ABIs sit one folder down; each file's binding carries
// this prefix so it cannot be mistaken for a PoS contract of the same name.
const PLASMA_FOLDER = 'plasma/';
const PLASMA_BINDING_PREFIX = 'Plasma';
const NOT_GENERATED = new Set(['index.ts', 'failed-state-sync.ts']);
const BRANCH = 'automation/meta-sync';
const DRY_RUN_BRANCH = 'automation/meta-sync-dryrun';
// What prepare.mjs emits and nothing else: a label outside this set would
// reach the repository through the App's token.
const LABELS = new Set(['dependencies', 'automation', 'run-e2e']);
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}$/;
export const REGISTRY = 'https://registry.npmjs.org';
// What the generator's input can legitimately carry, from the real ABIs the
// SDK vendors and the ones `@polygonlabs/meta` publishes. A key outside these
// is free text that would be committed and shown in the pull request diff.
const ITEM_KEYS = new Set([
  'type',
  'name',
  'inputs',
  'outputs',
  'stateMutability',
  'anonymous',
  'constant',
  'payable'
]);
const PARAM_KEYS = new Set(['name', 'type', 'internalType', 'indexed', 'components']);

const fail = (message) => {
  throw new Error(message);
};

export const isStableVersion = ({ version }) => typeof version === 'string' && STABLE.test(version);

const requireTarget = ({ target }) => {
  if (!isStableVersion({ version: target }))
    fail(`Target "${target}" is not a stable x.y.z version`);
};

/**
 * The artifact must be built on the commit this run executes and on the
 * live head of the default branch. The first makes the scripts that
 * validate it the ones that were reviewed for that commit; the second stops
 * a stale or crafted base from rewinding the bot branch onto old history.
 */
export const checkBase = ({ baseSha, contextSha, liveHead }) => {
  if (!COMMIT.test(baseSha ?? '')) fail('The manifest base is not a commit id');
  if (baseSha !== contextSha) fail('The artifact base is not the commit this run checked out');
  if (baseSha !== liveHead) {
    fail(
      'The artifact base is not the current head of the default branch; start a new run (re-running reuses the old commit)'
    );
  }
};

/**
 * package.json may differ from the base only by the version string of the
 * meta devDependency. Replacing that one string in the base text and
 * comparing bytes also rules out reordered keys, changed formatting and
 * smuggled fields, which a parsed comparison would let through.
 */
export const checkPackageJson = ({ baseText, newText, target }) => {
  requireTarget({ target });
  const base = JSON.parse(baseText);
  const current = base.devDependencies?.[META];
  if (typeof current !== 'string') fail(`The base package.json has no ${META} devDependency`);
  const entry = `"${META}": "${current}"`;
  if (baseText.split(entry).length !== 2) fail(`The base package.json is not shaped as expected`);
  const expected = baseText.replace(entry, () => `"${META}": "^${target}"`);
  if (newText !== expected) {
    fail(`${PACKAGE_JSON} differs from the base by more than ${META} ^${target}`);
  }
};

const indentOf = (line) => line.length - line.trimStart().length;

// Index range of the lines under a header line, up to the next line at the
// header's indent or shallower (blank lines belong to the block).
const blockRange = ({ lines, headerIndex }) => {
  const indent = indentOf(lines[headerIndex]);
  let end = headerIndex + 1;
  while (end < lines.length && (lines[end].trim() === '' || indentOf(lines[end]) > indent))
    end += 1;
  return { start: headerIndex + 1, end };
};

const findOne = ({ lines, from, to, test, what }) => {
  const hits = [];
  for (let i = from; i < to; i += 1) if (test(lines[i])) hits.push(i);
  if (hits.length !== 1) fail(`pnpm-lock.yaml: expected one ${what}, found ${hits.length}`);
  return hits[0];
};

const RESOLUTION_PREFIX = '    resolution: {integrity: ';
const SHA512 = /^ {4}resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}$/;
const integrityOf = ({ resolution }) => resolution.slice(RESOLUTION_PREFIX.length, -1);
// The one shape pnpm writes for a node range (`{node: '>=20'}`); anything else
// on that line, such as a comment or an anchor, is not engines metadata.
const ENGINES = /^ {4}engines: \{node: '[0-9<>=^~. |xX*-]+'\}$/;

/**
 * Cuts the three meta-specific pieces out of a lockfile and returns them
 * beside what is left, so the caller can demand that the remainders match
 * byte for byte and that only the pieces differ.
 */
const splitLockfile = ({ text, label }) => {
  const lines = text.split('\n');
  const topLevel = (name) =>
    findOne({
      lines,
      from: 0,
      to: lines.length,
      test: (l) => l === `${name}:`,
      what: `top-level "${name}:" section in the ${label} lockfile`
    });

  // (i) importers → packages/maticjs → devDependencies → meta
  const importers = blockRange({ lines, headerIndex: topLevel('importers') });
  const importer = findOne({
    lines,
    from: importers.start,
    to: importers.end,
    test: (l) => l === '  packages/maticjs:',
    what: `packages/maticjs importer in the ${label} lockfile`
  });
  const importerRange = blockRange({ lines, headerIndex: importer });
  const dev = findOne({
    lines,
    from: importerRange.start,
    to: importerRange.end,
    test: (l) => l === '    devDependencies:',
    what: `packages/maticjs devDependencies in the ${label} lockfile`
  });
  const devRange = blockRange({ lines, headerIndex: dev });
  const importerKey = findOne({
    lines,
    from: devRange.start,
    to: devRange.end,
    test: (l) => l === `      '${META}':`,
    what: `${META} importer entry in the ${label} lockfile`
  });
  const importerPiece = lines.slice(importerKey, importerKey + 3);

  // (ii) packages: block
  const packages = blockRange({ lines, headerIndex: topLevel('packages') });
  const metaKey = (l) => /^ {2}'@polygonlabs\/meta@[^']*':$/.test(l);
  const pkgKey = findOne({
    lines,
    from: packages.start,
    to: packages.end,
    test: metaKey,
    what: `${META} entry under packages in the ${label} lockfile`
  });
  let pkgEnd = pkgKey + 1;
  while (pkgEnd < packages.end && lines[pkgEnd].trim() !== '') pkgEnd += 1;
  const packagePiece = lines.slice(pkgKey, pkgEnd);

  // (iii) snapshots: block
  const snapshots = blockRange({ lines, headerIndex: topLevel('snapshots') });
  const snapKey = findOne({
    lines,
    from: snapshots.start,
    to: snapshots.end,
    test: (l) => /^ {2}'@polygonlabs\/meta@[^']*':/.test(l),
    what: `${META} entry under snapshots in the ${label} lockfile`
  });
  const snapshotPiece = [lines[snapKey]];

  const drop = new Set([
    ...importerPiece.map((_, i) => importerKey + i),
    ...packagePiece.map((_, i) => pkgKey + i),
    snapKey
  ]);
  const rest = lines.filter((_, i) => !drop.has(i)).join('\n');
  return { rest, importerPiece, packagePiece, snapshotPiece };
};

/**
 * pnpm-lock.yaml may differ from the base only in the meta entries of the
 * importer, the packages block and the snapshots block. The packages entry
 * must be integrity-only: a `tarball:` URL, a git or directory source would
 * point installs at something other than the npm registry. Returns the
 * integrity the entry pins, which the release provenance must agree with.
 */
export const checkLockfile = ({ baseText, newText, target }) => {
  requireTarget({ target });
  const base = splitLockfile({ text: baseText, label: 'base' });
  const next = splitLockfile({ text: newText, label: 'new' });
  if (base.rest !== next.rest) fail(`${LOCKFILE} changes something other than the ${META} entries`);

  const [key, specifier, version] = next.importerPiece;
  if (
    key !== `      '${META}':` ||
    specifier !== `        specifier: ^${target}` ||
    version !== `        version: ${target}`
  ) {
    fail(`${LOCKFILE} importer entry for ${META} is not ^${target} resolved to ${target}`);
  }

  const [pkgKey, resolution, ...more] = next.packagePiece;
  if (pkgKey !== `  '${META}@${target}':`)
    fail(`${LOCKFILE} packages entry is not ${META}@${target}`);
  if (!SHA512.test(resolution ?? '')) {
    fail(`${LOCKFILE} packages entry must be an integrity-only resolution`);
  }
  if (more.length > 1 || (more.length === 1 && !ENGINES.test(more[0]))) {
    fail(`${LOCKFILE} packages entry has lines beyond resolution and engines`);
  }

  if (next.snapshotPiece[0] !== `  '${META}@${target}': {}`) {
    fail(`${LOCKFILE} snapshots entry must be an empty ${META}@${target}`);
  }
  return { integrity: integrityOf({ resolution }) };
};

/** The integrity a lockfile pins for `@polygonlabs/meta`, or a thrown error. */
export const readMetaIntegrity = ({ lockText }) => {
  const { packagePiece } = splitLockfile({ text: lockText, label: 'new' });
  const resolution = packagePiece[1] ?? '';
  if (!SHA512.test(resolution)) {
    fail(`${LOCKFILE} packages entry for ${META} has no sha512 integrity`);
  }
  return integrityOf({ resolution });
};

// JSON.parse makes `__proto__` an own property, and JSON.stringify writes it
// back out, so the round-trip comparison cannot see it. Once the file is
// imported, an object literal with that key sets the object's prototype.
const hasProtoKey = (value) =>
  value !== null &&
  typeof value === 'object' &&
  Object.keys(value).some((key) => key === '__proto__' || hasProtoKey(value[key]));

const checkParams = ({ path, params }) => {
  for (const param of params ?? []) {
    if (Object.keys(param).some((key) => !PARAM_KEYS.has(key))) {
      fail(`${path} holds a parameter key outside ${[...PARAM_KEYS].join(', ')}`);
    }
    if ('name' in param && param.name !== '' && !isIdentifier({ value: param.name })) {
      fail(`${path} holds a parameter name outside the identifier grammar`);
    }
    if ('internalType' in param && !isInternalType({ value: param.internalType })) {
      fail(`${path} holds an internalType outside the Solidity grammar`);
    }
    if ('indexed' in param && typeof param.indexed !== 'boolean') {
      fail(`${path} holds an indexed flag that is not a boolean`);
    }
    if ('components' in param) {
      if (!param.type.startsWith('tuple')) fail(`${path} holds components on a non-tuple`);
      checkParams({ path, params: param.components });
    }
  }
};

/**
 * Every item of a changed ABI, recursively. The generator copies the package's
 * JSON, and the file is committed and shown in the pull request diff, so a
 * parameter named like an instruction would otherwise ride along. Keys come
 * from a fixed set, names are identifiers, `internalType` is a Solidity type
 * and the types, item names and mutabilities pass the same grammar the body
 * rendering uses (`describeAll`, which also refuses a repeated item).
 */
const checkAbiItems = ({ path, abi }) => {
  for (const item of abi) {
    if (Object.keys(item).some((key) => !ITEM_KEYS.has(key))) {
      fail(`${path} holds an item key outside ${[...ITEM_KEYS].join(', ')}`);
    }
  }
  describeAll({ abi });
  for (const item of abi) {
    if ('name' in item && !isIdentifier({ value: item.name })) {
      fail(`${path} holds an item name outside the identifier grammar`);
    }
    for (const flag of ['anonymous', 'constant', 'payable']) {
      if (flag in item && typeof item[flag] !== 'boolean') {
        fail(`${path} holds a ${flag} flag that is not a boolean`);
      }
    }
    // describeAll validates the types of the lists it reads; `outputs` of a
    // non-function item is not one of them, and a free-text name must not hide there.
    typeList({ params: item.outputs });
    checkParams({ path, params: item.inputs });
    checkParams({ path, params: item.outputs });
  }
};

/**
 * A changed ABI file must be byte-for-byte what the generator writes for the
 * ABI it holds. Rendering the parsed parts and comparing is the whole test:
 * a trailing statement, a different header or a re-indented body all fail
 * it. It also pins the file to a contract name and to the specifier the base
 * version of the same file was generated from, so a release cannot repoint a
 * vendored ABI at another module.
 */
export const checkAbiFile = ({ path, text, baseText }) => {
  if (!path.startsWith(ABI_DIR) || !path.endsWith('.ts')) fail(`${path} is not an ABI file`);
  const key = path.slice(ABI_DIR.length, -'.ts'.length);
  const plasma = key.startsWith(PLASMA_FOLDER);
  const file = plasma ? key.slice(PLASMA_FOLDER.length) : key;
  // Only the ABI folder itself and its plasma folder hold generated files; a
  // deeper path or any other folder leaves a slash in the file name.
  if (file.includes('/')) fail(`${path} is not an ABI file`);
  if (NOT_GENERATED.has(`${file}.ts`)) fail(`${path} is not a generated file and may not change`);
  const binding = plasma ? `${PLASMA_BINDING_PREFIX}${file}` : file;
  const parsed = parseAbiFile({ text });
  if (parsed.name !== binding) fail(`${path} declares ${parsed.name}ABI, not ${binding}ABI`);
  const { specifier: baseSpecifier } = parseAbiFile({ text: baseText });
  if (parsed.specifier !== baseSpecifier) {
    fail(
      `${path} is generated from "${parsed.specifier}", not from "${baseSpecifier}" as in the base`
    );
  }
  const { abi } = parsed;
  if (
    !Array.isArray(abi) ||
    abi.some((x) => x === null || typeof x !== 'object' || Array.isArray(x))
  ) {
    fail(`${path} does not hold an array of ABI objects`);
  }
  if (hasProtoKey(abi)) fail(`${path} holds a "__proto__" key`);
  checkAbiItems({ path, abi });
  if (renderAbiFile(parsed) !== text) fail(`${path} is not in the generator's exact output format`);
};

/**
 * The changeset must be exactly the text `renderChangeset` writes for this
 * target and the bump derived from the ABI files, front matter and body
 * alike: the body is published to the changelog, so no word of it may come
 * from the artifact. The file name must carry the target so a changeset
 * cannot masquerade as another.
 */
export const checkChangeset = ({ path, text, target, bump }) => {
  requireTarget({ target });
  const expected = `.changeset/meta-sync-${target.replaceAll('.', '-')}.md`;
  if (path !== expected) fail(`${path} is not the changeset file for ${target} (${expected})`);
  if (text !== renderChangeset({ target, bump })) {
    fail(`${path} is not the changeset rendered for a ${bump} bump to ${target}`);
  }
};

const BASE_VERSION = /^ {8}version: (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?)$/;

/** The meta version the base lockfile resolves, for the pull request body. */
export const readBaseMetaVersion = ({ lockText }) => {
  const { importerPiece } = splitLockfile({ text: lockText, label: 'base' });
  const match = BASE_VERSION.exec(importerPiece[2] ?? '');
  if (!match) fail(`The base ${LOCKFILE} does not resolve ${META} to a plain version`);
  return match[1];
};

/** Manifest fields prepare.mjs derives from the target, re-derived here. */
export const checkManifest = ({ manifest }) => {
  const { to, branch, dryRun, title, labels, changed, deleted } = manifest;
  requireTarget({ target: to });
  if (branch !== BRANCH && branch !== DRY_RUN_BRANCH) fail(`Refusing branch "${branch}"`);
  if (dryRun !== (branch === DRY_RUN_BRANCH))
    fail('The manifest dryRun flag disagrees with its branch');
  const expectedTitle = `${dryRun ? '[dry run] ' : ''}chore(maticjs): update vendored ABIs to ${META} ${to}`;
  if (title !== expectedTitle) fail('The manifest title is not the expected one for this target');
  if (
    !Array.isArray(labels) ||
    labels.some((l) => !LABELS.has(l)) ||
    new Set(labels).size !== labels.length
  ) {
    fail(`Labels must come from: ${[...LABELS].join(', ')}`);
  }
  if (!Array.isArray(deleted) || deleted.length > 0) fail('A meta bump deletes nothing');
  if (!Array.isArray(changed) || new Set(changed).size !== changed.length) {
    fail('The manifest changed list is malformed');
  }
  for (const required of [PACKAGE_JSON, LOCKFILE]) {
    if (!changed.includes(required)) fail(`A meta bump always changes ${required}`);
  }
  return { target: to };
};

/**
 * Runs every content check over the artifact. `readNew` returns the artifact
 * bytes of a changed path; `readBase` returns the trusted checkout's text
 * for a path, or null when it does not exist there.
 *
 * Returns what the pull request is rendered from: the target, the base
 * version, the per-file ABI summaries and the bump derived from them. All of
 * it comes from validated files and the trusted base, never from the
 * artifact's own prose. It also returns the integrity the lockfile pins for
 * the target, which the release provenance must match.
 */
export const checkArtifact = ({ manifest, readNew, readBase }) => {
  const { target } = checkManifest({ manifest });
  const baseOf = (path) => {
    const text = readBase(path);
    if (text === null) fail(`${path} does not exist in the base commit`);
    return text;
  };
  const changesets = [];
  const contracts = [];
  let from;
  let integrity;
  for (const path of manifest.changed) {
    const text = readNew(path);
    if (path === PACKAGE_JSON) {
      checkPackageJson({ baseText: baseOf(path), newText: text, target });
    } else if (path === LOCKFILE) {
      const baseText = baseOf(path);
      ({ integrity } = checkLockfile({ baseText, newText: text, target }));
      from = readBaseMetaVersion({ lockText: baseText });
    } else if (path.startsWith(ABI_DIR)) {
      const baseText = baseOf(path);
      // A new contract needs a generator change, which is not on this path.
      checkAbiFile({ path, text, baseText });
      // The generator writes only files whose bytes changed, so an unchanged
      // file in the list means the artifact is not what it claims to be.
      if (text === baseText) fail(`${path} is listed as changed but equals the base file`);
      contracts.push({
        name: path.slice(ABI_DIR.length, -'.ts'.length),
        summary: summarizeAbiChange({ baseText, newText: text })
      });
    } else {
      changesets.push({ path, text });
    }
  }
  if (changesets.length !== 1) fail('A meta bump carries exactly one changeset file');
  // The level comes from the diff computed here, not from the artifact.
  const bump = deriveBump({ contracts });
  const [{ path, text }] = changesets;
  checkChangeset({ path, text, target, bump });
  return { target, from, bump, contracts, integrity };
};

// The one workflow allowed to publish `@polygonlabs/meta`. npm checked the signed
// provenance attestation when it accepted the publish, so a version pushed
// with a stolen token instead of this workflow has no such attestation. It
// does not protect against a compromised default branch or release workflow:
// those would produce a legitimately attested release.
const EXPECTED_WORKFLOW = {
  repository: 'https://github.com/0xPolygon/static',
  path: '.github/workflows/npm-release-trigger.yml',
  ref: 'refs/heads/master'
};
const SLSA_PREDICATE = 'https://slsa.dev/provenance/v1';
const INTEGRITY = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const HEX_SHA512 = /^[0-9a-f]{128}$/;

const decodeStatement = ({ attestation, target }) => {
  try {
    const statement = JSON.parse(
      Buffer.from(attestation.bundle.dsseEnvelope.payload, 'base64').toString('utf8')
    );
    if (statement === null || typeof statement !== 'object') throw new Error('not an object');
    return statement;
  } catch {
    throw new Error(`The provenance attestation for ${META}@${target} is malformed`);
  }
};

/**
 * Throws unless `attestations` (the `attestations` array of the registry's
 * attestations endpoint) holds an SLSA provenance statement for exactly this
 * package version, built by the expected release workflow on the default
 * branch. Returns the sha512 of the attested package, as lower-case hex. Pure:
 * it reads the data it is given and nothing else.
 */
export const readProvenance = ({ attestations, target }) => {
  if (!Array.isArray(attestations) || attestations.length === 0) {
    throw new Error(`${META}@${target} has no npm attestations`);
  }
  const attestation = attestations.find((a) => a?.predicateType === SLSA_PREDICATE);
  if (!attestation) {
    throw new Error(`${META}@${target} has no SLSA provenance attestation`);
  }
  const statement = decodeStatement({ attestation, target });
  if (statement.predicateType !== SLSA_PREDICATE) {
    throw new Error(`The provenance statement for ${META}@${target} is not SLSA provenance`);
  }
  const expectedSubject = `pkg:npm/${encodeURIComponent('@polygonlabs')}/meta@${target}`;
  const names = Array.isArray(statement.subject) ? statement.subject.map((s) => s?.name) : [];
  if (names.length !== 1 || names[0] !== expectedSubject) {
    throw new Error(
      `The provenance subject is ${JSON.stringify(names)}, expected [${JSON.stringify(expectedSubject)}]`
    );
  }
  const sha512 = statement.subject[0].digest?.sha512;
  if (typeof sha512 !== 'string' || !HEX_SHA512.test(sha512)) {
    throw new Error(`The provenance subject for ${META}@${target} has no sha512 digest`);
  }
  const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
  if (workflow === null || typeof workflow !== 'object') {
    throw new Error(`The provenance for ${META}@${target} names no build workflow`);
  }
  const problems = [];
  for (const [key, expected] of Object.entries(EXPECTED_WORKFLOW)) {
    if (workflow[key] !== expected) {
      problems.push(
        `workflow.${key} is ${JSON.stringify(workflow[key])}, expected ${JSON.stringify(expected)}`
      );
    }
  }
  for (const key of Object.keys(workflow)) {
    if (!(key in EXPECTED_WORKFLOW)) problems.push(`workflow has unexpected field "${key}"`);
  }
  if (problems.length > 0) {
    throw new Error(
      `${META}@${target} was not built by the expected release workflow: ${problems.join('; ')}`
    );
  }
  return { sha512 };
};

/**
 * Throws unless the attested sha512 (hex) is the digest `integrity` (the
 * lockfile's base64 `sha512-…`) names. Without it a release could be attested
 * and a different tarball still be what the lockfile installs.
 */
export const checkIntegrity = ({ sha512, integrity }) => {
  const match = typeof integrity === 'string' ? INTEGRITY.exec(integrity) : null;
  if (!match) throw new Error(`The lockfile integrity for ${META} is not a sha512 integrity`);
  if (Buffer.from(match[1], 'base64').toString('hex') !== sha512) {
    throw new Error(`The lockfile integrity for ${META} is not the digest the provenance attests`);
  }
};

/** `readProvenance` plus the match against the lockfile's integrity. */
export const checkProvenance = ({ attestations, target, integrity }) => {
  checkIntegrity({ ...readProvenance({ attestations, target }), integrity });
};

/** The attestations npm holds for one published version; 404 means none. */
export const fetchAttestations = async ({ target, fetchImpl = fetch }) => {
  const url = `${REGISTRY}/-/npm/v1/attestations/${META.replaceAll('/', '%2f')}@${encodeURIComponent(target)}`;
  const res = await fetchImpl(url);
  if (res.status === 404) throw new Error(`${META}@${target} has no npm attestations`);
  if (!res.ok)
    throw new Error(`Attestation lookup for ${META}@${target} failed: HTTP ${res.status}`);
  const body = await res.json();
  return body?.attestations;
};
