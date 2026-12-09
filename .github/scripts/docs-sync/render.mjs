/**
 * The title, commit message and body of the docs pull request, rendered from
 * validated values only.
 *
 * Why the body is not taken from the artifact: the artifact comes from a job
 * that holds no secret but is still only as trustworthy as its actions, so
 * free text in it could carry mentions, links or images into the docs
 * repository. Every value interpolated here is a version, a commit id, a
 * number or a run id that matched a strict pattern; one that does not throws.
 */
import { isCommitId, isStableVersion, tagFor } from './checks.mjs';

const MATIC_JS = 'https://github.com/0xPolygon/matic.js';

export const renderTitle = ({ source, version, commitSha, dryRun }) => {
  let title;
  if (source === 'master') {
    if (!isCommitId(commitSha)) throw new Error('Cannot render a title for that commit');
    title = `docs(matic-js): sync the reference from matic.js master ${commitSha.slice(0, 7)} (unreleased)`;
  } else if (source === 'release' && isStableVersion(version)) {
    title = `docs(matic-js): sync the reference from @polygonlabs/maticjs ${version}`;
  } else {
    throw new Error('Cannot render a title for that source and version');
  }
  return dryRun ? `[dry run] ${title}` : title;
};

const count = ({ value, name }) => {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} is not a count`);
  return String(value);
};

export const renderBody = ({
  source,
  version,
  commitSha,
  runId,
  counts,
  docsJsonChanged,
  dryRun
}) => {
  if (source !== 'release' && source !== 'master')
    throw new Error('Cannot render a body for that source');
  if (source === 'release' && !isStableVersion(version)) {
    throw new Error('Cannot render a body for that version');
  }
  if (!isCommitId(commitSha)) throw new Error('Cannot render a body for that commit');
  const run = count({ value: runId, name: 'runId' });
  const commit = `[\`${commitSha.slice(0, 12)}\`](${MATIC_JS}/commit/${commitSha})`;
  const origin =
    source === 'master'
      ? [
          `Syncs the generated Matic.js reference from the \`master\` branch of [0xPolygon/matic.js](${MATIC_JS}) at commit ${commit}.`,
          '',
          '**This is not a release.** The docs may describe API that is not published to npm yet.',
          '',
          '- Version: unreleased',
          `- matic.js source: \`master\` at commit ${commit}`
        ]
      : [
          `Syncs the generated Matic.js reference from \`${tagFor(version)}\` in [0xPolygon/matic.js](${MATIC_JS}).`,
          '',
          `- Version: \`${version}\``,
          `- matic.js tag: \`${tagFor(version)}\`, commit ${commit}`
        ];
  const lines = [
    ...origin,
    `- Pages and snippets added: ${count({ value: counts.additions, name: 'additions' })}`,
    `- Changed: ${count({ value: counts.changes, name: 'changes' })}`,
    `- Deleted: ${count({ value: counts.deletions, name: 'deletions' })}`,
    `- \`docs.json\`: ${docsJsonChanged ? 'the pages of the "Matic.js" group are replaced' : 'unchanged'}`,
    '',
    'Only `tools/matic-js/` and `snippets/matic-js/` and the `pages` list of the "Matic.js" group in `docs.json` are touched. Redirects and every other `docs.json` entry are untouched.',
    '',
    `Opened by the [docs sync workflow run](${MATIC_JS}/actions/runs/${run}). The files are copied unchanged from ${source === 'master' ? 'master' : 'the tag'}; edit them in matic.js, not here, or the next sync overwrites the edit.`
  ];
  if (dryRun) {
    lines.push('', 'This is a dry run on a scratch branch. Close it and delete the branch.');
  }
  return `${lines.join('\n')}\n`;
};
