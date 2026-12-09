/**
 * Commits the docs `prepare.mjs` collected to a bot branch of the docs
 * repository through the GraphQL API and keeps one draft pull request in
 * sync with them.
 *
 * Why the API and not `git push`: the organisation requires signed commits
 * on every branch, and `createCommitOnBranch` makes GitHub sign the commit as
 * the App that owns the token, with no key material in the workflow. Why this
 * script makes API calls only: it runs while the App token is held, so it
 * executes nothing the artifact chose and re-validates the artifact itself
 * (see checks.mjs).
 *
 * This repository is public and so are its Actions logs; the docs repository
 * is not. The script therefore prints counts and paths of this repository
 * only, never a path, a file, a diff or the `docs.json` of the docs
 * repository.
 *
 * It never merges, approves, marks ready or comments, and the only branch it
 * deletes is the temporary one it made to build a commit (see buildCommit). A
 * branch a person has touched, or one whose pull request was closed, is left
 * alone, and the run FAILS saying what a person must do: those are human
 * decisions, and a run that ended green would hide that the docs are no
 * longer syncing.
 *
 * Environment: DOCS_SYNC_OUT (directory from prepare.mjs) and
 * DOCS_SYNC_APP_SLUG (the App's slug, to recognise its own commits).
 */
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const { readArtifact } = require('./artifact.cjs');

const DOCS_REPO = { owner: '0xPolygon', repo: 'new-polygon-docs' };
const DEFAULT_BRANCH = 'main';

module.exports = async ({ github, context, core }) => {
  const out = process.env.DOCS_SYNC_OUT;
  const slug = process.env.DOCS_SYNC_APP_SLUG;
  if (!out) throw new Error('DOCS_SYNC_OUT is not set');
  if (!slug) throw new Error('DOCS_SYNC_APP_SLUG is not set');

  const { owner, repo } = DOCS_REPO;
  const botLogin = `${slug}[bot]`;
  const {
    BRANCH,
    DOCS_JSON,
    DRY_RUN_BRANCH,
    FOLDERS,
    REVIEW_TEAM,
    diffFileSets,
    listFolder,
    replaceGroupPages
  } = await import(pathToFileURL(join(__dirname, 'checks.mjs')).href);
  const { renderBody, renderTitle } = await import(
    pathToFileURL(join(__dirname, 'render.mjs')).href
  );

  // Nothing below may write until the artifact is proven: validation runs
  // before the first createRef or commit.
  let artifact;
  try {
    artifact = await readArtifact({ out, ref: context.ref });
  } catch (err) {
    core.setFailed(`Docs sync wrote nothing: ${err.message}`);
    return;
  }
  const { source, version, commitSha, dryRun, nav, files } = artifact;
  const branch = dryRun ? DRY_RUN_BRANCH : BRANCH;
  const title = renderTitle({ source, version, commitSha, dryRun });
  core.info(
    `Syncing ${files.size} files from ${
      source === 'master'
        ? `matic.js master ${commitSha.slice(0, 12)} (unreleased)`
        : `@polygonlabs/maticjs@${version}`
    }.`
  );

  const { data: repository } = await github.rest.repos.get({ owner, repo });
  if (repository.default_branch !== DEFAULT_BRANCH) {
    core.setFailed(
      `Docs sync wrote nothing: the docs repository default branch is not ${DEFAULT_BRANCH}.`
    );
    return;
  }
  const { data: main } = await github.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${DEFAULT_BRANCH}`
  });
  const baseSha = main.object.sha;

  const getTree = async ({ treeSha, recursive }) => {
    const { data } = await github.rest.git.getTree({
      owner,
      repo,
      tree_sha: treeSha,
      ...(recursive ? { recursive: 'true' } : {})
    });
    return data;
  };
  const treeOf = async (commitSha) =>
    (await github.rest.git.getCommit({ owner, repo, commit_sha: commitSha })).data.tree.sha;
  // The two folders and docs.json of one commit of the docs repository.
  const readState = async ({ commit }) => {
    const treeSha = await treeOf(commit);
    const existing = new Map();
    for (const folder of FOLDERS) {
      for (const [path, sha] of await listFolder({ getTree, treeSha, folder })) {
        existing.set(path, sha);
      }
    }
    const { tree } = await getTree({ treeSha, recursive: false });
    const entry = tree.find((item) => item.path === DOCS_JSON && item.type === 'blob');
    if (entry === undefined) throw new Error(`The docs repository has no ${DOCS_JSON}`);
    const { data: blob } = await github.rest.git.getBlob({ owner, repo, file_sha: entry.sha });
    return { existing, docsText: Buffer.from(blob.content, 'base64').toString('utf8') };
  };

  let plan;
  try {
    const { existing, docsText } = await readState({ commit: baseSha });
    const nextDocsText = replaceGroupPages({ docsText, nav });
    plan = {
      diff: diffFileSets({ existing, next: files }),
      docsText: nextDocsText,
      docsJsonChanged: nextDocsText !== docsText
    };
  } catch (err) {
    core.setFailed(`Docs sync wrote nothing: ${err.message}`);
    return;
  }
  const { diff, docsJsonChanged } = plan;
  core.info(
    `${diff.additions.length} added, ${diff.changes.length} changed, ${diff.deletions.length} deleted, ${diff.unchanged} unchanged; docs.json ${docsJsonChanged ? 'changes' : 'does not change'}.`
  );
  if (
    diff.additions.length + diff.changes.length + diff.deletions.length === 0 &&
    !docsJsonChanged
  ) {
    core.info('The docs repository already holds this version; nothing to do.');
    return;
  }

  const body = renderBody({
    source,
    version,
    commitSha,
    runId: context.runId,
    counts: {
      additions: diff.additions.length,
      changes: diff.changes.length,
      deletions: diff.deletions.length
    },
    docsJsonChanged,
    dryRun
  });
  const writes = [...diff.additions, ...diff.changes].map((path) => ({
    path,
    contents: files.get(path).toString('base64')
  }));
  if (docsJsonChanged) {
    writes.push({
      path: DOCS_JSON,
      contents: Buffer.from(plan.docsText, 'utf8').toString('base64')
    });
  }

  // Returns a signed commit with the current main as its parent that no bot
  // branch points at yet. createCommitOnBranch can only write to a branch, so
  // the commit is built on a temporary one that has no pull request, and the
  // bot branch is moved to it afterwards in a single step. Moving the bot
  // branch to main first and committing second would leave the pull request's
  // head, for a moment, reachable from main, which GitHub treats as merged:
  // the pull request closes and later runs leave it alone.
  const buildCommit = async () => {
    const staging = `${branch}-staging-${randomBytes(4).toString('hex')}`;
    await github.rest.git.createRef({ owner, repo, ref: `refs/heads/${staging}`, sha: baseSha });
    try {
      const result = await github.graphql(
        `mutation ($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) { commit { oid } }
        }`,
        {
          input: {
            branch: { repositoryNameWithOwner: `${owner}/${repo}`, branchName: staging },
            // Fails the commit if the staging branch is anywhere but main's
            // head, so a race with another run cannot interleave history.
            expectedHeadOid: baseSha,
            message: { headline: title },
            fileChanges: {
              additions: writes,
              deletions: diff.deletions.map((path) => ({ path }))
            }
          }
        }
      );
      const oid = result?.createCommitOnBranch?.commit?.oid;
      if (!/^[0-9a-f]{40}$/.test(oid ?? '')) throw new Error('GitHub returned no commit id');
      return oid;
    } finally {
      try {
        await github.rest.git.deleteRef({ owner, repo, ref: `heads/${staging}` });
      } catch (err) {
        core.warning(`Could not delete the temporary branch ${staging}: ${err.status ?? 'error'}`);
      }
    }
  };

  const openPullRequest = async () => {
    const { data } = await github.rest.pulls.create({
      owner,
      repo,
      title,
      body,
      head: branch,
      base: DEFAULT_BRANCH,
      draft: true
    });
    core.info(`Opened draft pull request #${data.number}`);
    // A dry run is a rehearsal on a scratch branch: it must not page the team.
    if (dryRun) return;
    try {
      await github.rest.pulls.requestReviewers({
        owner,
        repo,
        pull_number: data.number,
        team_reviewers: [REVIEW_TEAM]
      });
    } catch (err) {
      // A missing team or a missing Members permission must not undo a pull
      // request that is already open.
      core.warning(`Could not request a review from ${REVIEW_TEAM} (status ${err.status ?? '?'}).`);
    }
  };

  let head;
  try {
    ({ data: head } = await github.rest.git.getRef({ owner, repo, ref: `heads/${branch}` }));
  } catch (err) {
    if (err.status !== 404) throw err;
  }

  if (!head) {
    const oid = await buildCommit();
    await github.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: oid });
    await openPullRequest();
    return;
  }

  const prs = await github.paginate(github.rest.pulls.list, {
    owner,
    repo,
    head: `${owner}:${branch}`,
    state: 'all'
  });
  // `state: all` also returns the closed and merged pull requests of every
  // earlier use of this branch name. Only a pull request whose head is the
  // branch's current head is this branch's pull request; an older one belongs
  // to a commit that no longer exists on the branch.
  const mine = prs.filter((pr) => pr.head.sha === head.object.sha);
  const open = mine.find((pr) => pr.state === 'open');

  const { data: compare } = await github.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${DEFAULT_BRANCH}...${head.object.sha}`
  });
  // The author is a name anyone can put on a commit; a commit GitHub signed
  // for the App (createCommitOnBranch) is verified, one pushed with the name
  // is not.
  const botOnly =
    compare.ahead_by <= 1 &&
    compare.commits.every(
      (c) => c.author?.login === botLogin && c.commit?.verification?.verified === true
    );
  if (!botOnly) {
    const where = open ? `pull request #${open.number}` : `branch ${branch}`;
    core.setFailed(
      `Docs sync left ${where} untouched: ${branch} has commits that are not the bot's, or are not signed by GitHub. A person must merge or discard them, or delete the branch ${branch}, then start a new run.`
    );
    return;
  }
  // A branch that was pushed and never got a pull request (the run died
  // between the two calls) is ours to finish; one whose pull request was
  // closed is not.
  const closed = mine.find((pr) => pr.state !== 'open');
  if (!open && closed) {
    core.setFailed(
      `Docs sync left branch ${branch} untouched: its pull request #${closed.number} is closed. A person must delete the branch ${branch}, then start a new run.`
    );
    return;
  }

  // The branch already holds this update when it is exactly one commit on
  // top of main's current head and, read the way main was, differs from the
  // new files in nothing.
  let upToDate = false;
  if (compare.ahead_by === 1 && compare.behind_by === 0) {
    const tip = await readState({ commit: head.object.sha });
    const gap = diffFileSets({ existing: tip.existing, next: files });
    upToDate =
      gap.additions.length + gap.changes.length + gap.deletions.length === 0 &&
      tip.docsText === plan.docsText;
  }

  if (upToDate && open) {
    core.info(`Branch ${branch} already holds this update; nothing to do.`);
    return;
  }
  if (!upToDate) {
    // The bot-only comparison above was made against `head`. A force update
    // that ignored where the branch is now would discard a commit a person
    // pushed after it, so the move is refused unless the branch still points
    // at the commit that was read and checked. The branch is written once,
    // straight to the new commit: it never points at main or an ancestor of
    // it.
    const oid = await buildCommit();
    try {
      await github.graphql(
        `mutation ($input: UpdateRefsInput!) {
          updateRefs(input: $input) { clientMutationId }
        }`,
        {
          input: {
            repositoryId: repository.node_id,
            refUpdates: [
              {
                name: `refs/heads/${branch}`,
                beforeOid: head.object.sha,
                afterOid: oid,
                force: true
              }
            ]
          }
        }
      );
    } catch (err) {
      core.setFailed(
        `Docs sync left branch ${branch} as it was: it no longer points at the commit that was checked (${err.message}). Start a new run.`
      );
      return;
    }
  }
  if (!open) {
    await openPullRequest();
    return;
  }
  await github.rest.pulls.update({ owner, repo, pull_number: open.number, title, body });
  core.info(`Updated pull request #${open.number}`);
};
