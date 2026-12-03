/**
 * Text the meta sync writes into GitHub, rendered from validated data only.
 *
 * Why it exists: the artifact comes from a job that ran a freshly published
 * third-party package, so any free text in it (a pull request body, a
 * changeset body) could carry mentions, links or images into a pull request
 * the App opens. The pull-request step therefore never reads those texts.
 * It validates the ABI files, derives what changed from the trusted base
 * checkout and the validated new files, and renders everything here from
 * fixed wording plus values that matched a strict grammar. A value that
 * does not match fails the run; nothing is escaped or sanitised.
 *
 * Plain ESM, Node builtins only: the job that calls this installs nothing,
 * so there is no keccak implementation and no selector or topic hash is
 * rendered. The classification of items mirrors
 * packages/maticjs/scripts/abi-diff.mjs, so the level this derives is the
 * one the preparing job derives from the same files.
 */
// A relative path, not the package name: the job that runs this installs
// nothing, so only the checkout's own files can be imported.
// eslint-disable-next-line import-x/no-relative-packages
import { parseAbiFile } from '../../../packages/maticjs/scripts/abi-file-format.mjs';

const META = '@polygonlabs/meta';
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
const BUMPS = ['empty', 'patch', 'minor'];

// Solidity identifiers; real ABIs use nothing outside this.
const IDENTIFIER = '[A-Za-z_$][A-Za-z0-9_$]*';
const NAME = new RegExp(`^${IDENTIFIER}$`);
const MAX_NAME = 128;
const MAX_SIGNATURE = 400;
const MAX_PARAMS = 128;
const MAX_DEPTH = 8;
const NAMED_KINDS = new Set(['function', 'event', 'error']);
const UNNAMED_KINDS = new Set(['constructor', 'fallback', 'receive']);
const MUTABILITIES = new Set(['pure', 'view', 'nonpayable', 'payable']);
// The most item lines one pull request body lists; the table still counts all.
const MAX_LISTED = 100;
// GitHub rejects a body above 65536 characters.
const MAX_BODY = 60000;

const fail = (message) => {
  throw new Error(message);
};

/** A Solidity identifier of at most 128 characters, the only shape a name may take. */
export const isIdentifier = ({ value }) =>
  typeof value === 'string' && value.length <= MAX_NAME && NAME.test(value);

/**
 * A contract is named by its ABI file, the key abi-diff.mjs uses: an identifier,
 * or one under `plasma/` for the Plasma bridge's ABIs. No other folder.
 */
const isContractName = ({ value }) =>
  isIdentifier({ value: typeof value === 'string' ? value.replace(/^plasma\//, '') : value });

const isSolidityInteger = ({ bits }) => bits >= 8 && bits <= 256 && bits % 8 === 0;

// An elementary Solidity type as the ABI JSON spells it. Contract and enum
// types never appear: the compiler lowers them to address and uintN.
const isElementary = ({ base }) => {
  if (
    ['address', 'bool', 'string', 'bytes', 'function', 'int', 'uint', 'fixed', 'ufixed'].includes(
      base
    )
  ) {
    return true;
  }
  let match = /^u?int(\d{1,3})$/.exec(base);
  if (match) return isSolidityInteger({ bits: Number(match[1]) });
  match = /^bytes(\d{1,2})$/.exec(base);
  if (match) return Number(match[1]) >= 1 && Number(match[1]) <= 32;
  match = /^u?fixed(\d{1,3})x(\d{1,2})$/.exec(base);
  if (match) return isSolidityInteger({ bits: Number(match[1]) }) && Number(match[2]) <= 80;
  return false;
};

const ARRAY_SUFFIXES = /^(.*?)((?:\[[0-9]{0,6}\])*)$/;
const QUALIFIED = new RegExp(`^(?:contract|struct|enum) ${IDENTIFIER}(?:\\.${IDENTIFIER})?$`);

/**
 * Whether a parameter's `internalType` has the shape the compiler writes: an
 * elementary type, `address payable`, or `contract`, `struct` or `enum` and a
 * (once-qualified) name, each with array suffixes. Free text fails.
 */
export const isInternalType = ({ value }) => {
  if (typeof value !== 'string' || value.length > 2 * MAX_NAME + 16) return false;
  const match = ARRAY_SUFFIXES.exec(value);
  if (!match) return false;
  const [, base] = match;
  return base === 'address payable' || isElementary({ base }) || QUALIFIED.test(base);
};

/**
 * The canonical type of one ABI parameter, as abi-diff writes it
 * (`tuple[2][]` becomes `(t1,t2)[2][]`), or a thrown error when the
 * parameter is not a well-formed Solidity type.
 */
export const canonicalType = ({ param, depth = 0 }) => {
  if (param === null || typeof param !== 'object' || Array.isArray(param)) {
    fail('An ABI parameter is not an object');
  }
  const { type } = param;
  const match =
    typeof type === 'string' ? /^([A-Za-z0-9]+)((?:\[[0-9]{0,6}\])*)$/.exec(type) : null;
  if (!match) fail('An ABI parameter has a type outside the Solidity type grammar');
  const [, base, suffix] = match;
  if (base === 'tuple') {
    if (depth >= MAX_DEPTH) fail('An ABI tuple is nested too deeply');
    return `(${typeList({ params: param.components, depth: depth + 1, required: true })})${suffix}`;
  }
  if (!isElementary({ base }))
    fail('An ABI parameter has a type outside the Solidity type grammar');
  return type;
};

export const typeList = ({ params, depth = 0, required = false }) => {
  if (params === undefined && !required) return '';
  if (!Array.isArray(params)) fail('An ABI parameter list is not an array');
  if (params.length > MAX_PARAMS) fail('An ABI parameter list is too long');
  return params.map((param) => canonicalType({ param, depth })).join(',');
};

const mutabilityOf = ({ item }) => {
  if (item.stateMutability) {
    if (!MUTABILITIES.has(item.stateMutability)) fail('An ABI item has an unknown stateMutability');
    return item.stateMutability;
  }
  if (item.constant) return 'view';
  if (item.payable) return 'payable';
  return 'nonpayable';
};

// Parameter and tuple-component names, nested the way the components are.
// They are part of the meaning, not format: viem and ethers key decoded
// events, outputs and tuples by them, so a rename breaks a consumer who reads
// a value by name. Call it only on parameters that `typeList` has validated.
const nameTree = ({ params }) =>
  (params ?? []).map((p) =>
    p.type.startsWith('tuple') ? [p.name ?? '', nameTree({ params: p.components })] : (p.name ?? '')
  );

/**
 * Identity and semantic form of one ABI item, keyed the way abi-diff keys
 * it: the type, name and canonical input types for functions, events and
 * errors, the bare type for constructor, fallback and receive. `semantic`
 * adds what a consumer can observe (outputs, mutability, indexed flags,
 * parameter and component names) and leaves out `internalType`, key order
 * and the legacy `constant`/`payable` keys, so a reformat is not a change.
 */
const describeItem = ({ item }) => {
  const { type } = item;
  if (NAMED_KINDS.has(type)) {
    const { name } = item;
    if (typeof name !== 'string' || name.length > MAX_NAME || !NAME.test(name)) {
      fail('An ABI item has a name outside the identifier grammar');
    }
    const signature = `${name}(${typeList({ params: item.inputs })})`;
    let semantic;
    if (type === 'function') {
      semantic = {
        inputs: typeList({ params: item.inputs }),
        outputs: typeList({ params: item.outputs }),
        stateMutability: mutabilityOf({ item }),
        names: [nameTree({ params: item.inputs }), nameTree({ params: item.outputs })]
      };
    } else if (type === 'event') {
      semantic = {
        inputs: (item.inputs ?? []).map((p) => ({
          type: canonicalType({ param: p }),
          indexed: !!p.indexed
        })),
        anonymous: !!item.anonymous,
        names: nameTree({ params: item.inputs })
      };
    } else {
      semantic = {
        inputs: typeList({ params: item.inputs }),
        names: nameTree({ params: item.inputs })
      };
    }
    return {
      key: `${type} ${signature}`,
      kind: type,
      signature,
      semantic: JSON.stringify(semantic)
    };
  }
  if (!UNNAMED_KINDS.has(type))
    fail(
      'An ABI item has a type outside function, event, error, constructor, fallback and receive'
    );
  const inputs = typeList({ params: item.inputs });
  const semantic = {
    inputs,
    stateMutability: mutabilityOf({ item }),
    names: nameTree({ params: item.inputs })
  };
  return {
    key: type,
    kind: type,
    signature: `${type}(${inputs})`,
    semantic: JSON.stringify(semantic)
  };
};

/**
 * Every item of an ABI under its key. Two items with one key are refused:
 * a map would keep the last and drop the other, so a second `balanceOf(address)`
 * that returns another type could hide behind the first and the comparison
 * would report no change.
 */
export const describeAll = ({ abi }) => {
  const index = new Map();
  for (const item of abi) {
    const described = describeItem({ item });
    if (described.signature.length > MAX_SIGNATURE) fail('An ABI signature is too long to render');
    if (index.has(described.key)) fail(`An ABI holds the item \`${described.key}\` more than once`);
    index.set(described.key, { ...described, json: JSON.stringify(item) });
  }
  return index;
};

const bySignature = (a, b) =>
  a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : a.kind < b.kind ? -1 : 1;

const publicItem = ({ kind, signature }) => ({ kind, signature });

/**
 * What one changed ABI file does to the callable surface: items added,
 * removed or changed (same signature, different outputs, mutability,
 * indexed flags, anonymous flag or a parameter or component name), and a
 * count of items that differ only in format. Both texts must be generated ABI files; the new one has
 * already passed the file checks, and every name and type in both is
 * validated here before any of it can be rendered.
 */
export const summarizeAbiChange = ({ baseText, newText }) => {
  const before = describeAll({ abi: parseAbiFile({ text: baseText }).abi });
  const after = describeAll({ abi: parseAbiFile({ text: newText }).abi });
  const added = [];
  const removed = [];
  const changed = [];
  let formatOnly = 0;
  for (const [key, item] of after) {
    const prior = before.get(key);
    if (!prior) added.push(publicItem(item));
    else if (prior.semantic !== item.semantic) changed.push(publicItem(item));
    else if (prior.json !== item.json) formatOnly += 1;
  }
  for (const [key, item] of before) {
    if (!after.has(key)) removed.push(publicItem(item));
  }
  return {
    added: added.sort(bySignature),
    removed: removed.sort(bySignature),
    changed: changed.sort(bySignature),
    formatOnly
  };
};

/**
 * `empty` when no ABI file changed, `minor` when any item was removed or
 * changed, `patch` otherwise. Never major: the ABIs are the package's
 * public `./abi` export, but the major version is reserved for the SDK's
 * own API.
 */
export const deriveBump = ({ contracts }) => {
  if (contracts.length === 0) return 'empty';
  return contracts.some(({ summary }) => summary.removed.length > 0 || summary.changed.length > 0)
    ? 'minor'
    : 'patch';
};

/**
 * The changeset file, whole. Both the preparing job and the pull-request
 * step render it from the same two values, and the latter compares the
 * artifact's file with it byte for byte. The first body line is prose, not a
 * heading: the changelog prefixes it with a commit hash.
 */
export const renderChangeset = ({ target, bump }) => {
  if (typeof target !== 'string' || !STABLE.test(target))
    fail('The changeset target is not a stable x.y.z version');
  if (!BUMPS.includes(bump)) fail('The changeset bump is not empty, patch or minor');
  if (bump === 'empty') return '---\n---\n';
  const effect =
    bump === 'minor'
      ? 'The published ABI files remove or change at least one item.'
      : 'The published ABI files only gain items or change format.';
  return [
    '---',
    `'@polygonlabs/maticjs': ${bump}`,
    '---',
    '',
    `Update the vendored contract ABIs to \`${META}\` ${target}.`,
    '',
    effect,
    ''
  ].join('\n');
};

const changesetSentence = ({ bump }) => {
  if (bump === 'minor') {
    return '`minor` for `@polygonlabs/maticjs`, because the published ABI files lose or change an item, which breaks anyone using it through the `./abi` export (the major version is reserved for the SDK API). A person may still adjust the level.';
  }
  if (bump === 'patch') {
    return '`patch` for `@polygonlabs/maticjs`, because the published ABI files only gain items or change format. A person may still adjust the level.';
  }
  return 'Empty, because no published file changed. A person may still adjust the level.';
};

const itemText = ({ kind, signature }) =>
  `\`${UNNAMED_KINDS.has(kind) ? signature : `${kind} ${signature}`}\``;

/**
 * The pull request body. `from` is the version the base lockfile resolves,
 * `to` the validated target, and `contracts` the per-file summaries of the
 * changed ABI files, each under the name of its file. Everything else is
 * fixed wording.
 */
export const renderPrBody = ({ from, to, bump, contracts }) => {
  if (typeof from !== 'string' || !VERSION.test(from))
    fail('The base meta version is not a version');
  if (typeof to !== 'string' || !STABLE.test(to)) fail('The target is not a stable x.y.z version');
  if (!BUMPS.includes(bump)) fail('The changeset bump is not empty, patch or minor');
  const sorted = [...contracts].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { name } of sorted) {
    if (!isContractName({ value: name })) {
      fail('A contract name is outside the identifier grammar');
    }
  }
  const lines = [
    `Updates the build-time dependency \`${META}\` from \`${from}\` to \`${to}\` and regenerates the`,
    `vendored contract ABIs in \`packages/maticjs/src/abi\`.`,
    ''
  ];
  if (bump === 'minor') {
    lines.push(
      '> [!NOTE]',
      '> **Removed or changed ABI items.** Check whether the SDK source uses any of them, fix the calling',
      '> code or confirm it is unaffected, and set the changeset level accordingly.',
      ''
    );
  }
  lines.push('## ABI changes', '');
  if (sorted.length === 0) {
    lines.push('No vendored ABI file changed.', '');
  } else {
    lines.push(
      '| Contract | Added | Removed | Changed | Format only |',
      '|---|---|---|---|---|',
      ...sorted.map(
        ({ name, summary: s }) =>
          `| \`${name}\` | ${s.added.length} | ${s.removed.length} | ${s.changed.length} | ${s.formatOnly} |`
      ),
      ''
    );
  }
  let budget = MAX_LISTED;
  for (const { name, summary } of sorted) {
    if (summary.added.length + summary.removed.length + summary.changed.length === 0) continue;
    lines.push(`### \`${name}\``);
    for (const [label, items] of [
      ['Added', summary.added],
      ['Removed', summary.removed],
      ['Changed', summary.changed]
    ]) {
      if (items.length === 0) continue;
      const shown = items.slice(0, budget);
      budget -= shown.length;
      lines.push(label, ...shown.map((item) => `- ${itemText(item)}`));
      if (shown.length < items.length) lines.push(`- and ${items.length - shown.length} more`);
    }
    lines.push('');
  }
  lines.push(
    '## Changeset',
    changesetSentence({ bump }),
    '',
    '## Before merging',
    '- Read the removed and changed items, if any.',
    '- Mark the pull request ready; the automated review then runs.',
    '- This pull request was opened by automation and is never merged by it.',
    ''
  );
  const body = lines.join('\n');
  if (body.length > MAX_BODY) fail('The pull request body is too long');
  return body;
};
