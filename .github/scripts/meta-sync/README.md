# Meta sync

`@polygonlabs/meta` publishes the contract ABIs this SDK vendors into
`packages/maticjs/src/abi`. A new release changes those files, and
Dependabot cannot regenerate them, so its bump could never pass the
codegen drift check. The workflow `.github/workflows/meta-sync.yml` does the
whole bump instead and opens a draft pull request for a person to review.

## What runs where

The work is split in two jobs. `prepare` handles a package that was published
minutes ago, so it holds no secret and no repository write permission, and it
runs none of that package's code (see "Trust boundary"). It still holds a
read-only token and the Actions runtime token (artifact upload, cache writes),
and the package's files are untrusted data, so everything it produces is
treated as untrusted and `open-pr` validates it before its first write. The
pull request body and the changeset text are not taken from it at
all: `open-pr` renders them itself from validated data.

- `prepare` has `contents: read`, no secret, no repository write permission
  and no restored cache. It runs `prepare.mjs`, which
  checks the new meta release's provenance, installs it (the lockfile's integrity
  must be the attested tarball), regenerates the ABIs, diffs them with
  `packages/maticjs/scripts/abi-diff.mjs`, and writes an artifact: a manifest,
  a pull request body (for reading locally; `open-pr` never reads it) and the
  changed files. The artifact is uploaded with
  `include-hidden-files: true`; without it the `.changeset` file is silently
  dropped.
- `open-pr` runs only when `prepare` found a bump (`changed=true`) that is
  also relevant, or when `open_when=any` (see below). It
  installs nothing, mints the App token last, and runs `open-pr.cjs`, which
  makes API calls only (GitHub's, and one lookup of the target's npm
  attestations), from the checkout of the workflow run's own commit. A day with no newer meta release ends green without
  touching the App secrets; a day with one needs `META_SYNC_BOT_APP_ID` and
  `META_SYNC_BOT_APP_PRIVATE_KEY`, and fails with a message naming them when
  either is missing.

The commit is made with the GraphQL `createCommitOnBranch` mutation because
the organisation requires signed commits on every branch: GitHub signs the
commit as the App, so no key lives in the workflow. The App token (unlike
the default one) also lets the pull request start the normal checks.

## Trust boundary

`prepare` handles a package that was published minutes ago, and runs none of
its code:

- The install uses `--ignore-scripts`, so no lifecycle script runs.
- Codegen (`generate-abis.ts`) reads the raw JSON the package ships under
  `network/` and never `import()`s the package's JavaScript. A file without
  an `abi` array fails the run.
- Before installing, `prepare.mjs` asks the npm registry for the target
  version's attestations and refuses the version unless the signed SLSA
  provenance names the expected release workflow
  (`0xPolygon/static`, `.github/workflows/npm-release-trigger.yml`, on
  `refs/heads/master`) and this exact version. npm verified that signature
  when it accepted the publish, so a version published with a stolen token,
  outside that workflow, has no such attestation. It does not help if the
  default branch or the release workflow itself is compromised: that would
  produce a correctly attested release. The check reads JSON from the
  registry and runs nothing, and it applies to dry runs and
  `--allow-downgrade` too. The statement's SLSA subject also carries the
  sha512 of the attested tarball, and it must equal the integrity the
  lockfile pins for that version, so an attested release cannot stand in for
  a different tarball. `prepare` compares them after the install, and
  `open-pr` repeats the whole check (lookup, workflow, version and digest)
  against its own validated target before any write; a lookup that fails or
  finds nothing refuses the run.

What remains: the package's files are untrusted data, and pnpm itself still
parses the downloaded tarball. The job also holds a read-only token and the
Actions runtime token. So everything `prepare` produces is still treated as
untrusted: its job outputs and every byte of the artifact (manifest, pull
request body, files). `open-pr` holds the App token and treats all of that as
hostile:

- It checks out the commit the run started on, never a ref `prepare` named,
  so the scripts that validate the artifact are the ones that were reviewed.
- Before any write, the artifact's base must equal that commit and the live
  head of the default branch. A run that finds the default branch has moved
  stops with a message and writes nothing; start a new run (dispatch from
  `master`, or wait for the next scheduled run), because re-running reuses
  the old commit and fails again.
- It validates contents, not just paths (`checks.mjs`): `package.json` must be
  the base with only the meta version replaced, the lockfile may differ only
  in the three meta entries (integrity-only, empty snapshot), each ABI file
  must be exactly what `generate-abis.ts` writes (both use
  `packages/maticjs/scripts/abi-file-format.mjs`), naming the same meta
  module in its header as the base file, and free of `__proto__` keys, and the title and labels
  must be the fixed shapes `prepare.mjs` emits, with a stable target. Every item
  in an ABI file is checked recursively: item and parameter keys come from a
  fixed set (the keys real ABIs carry), parameter and component names are
  identifiers, `internalType` is a Solidity type or a `contract`, `struct` or
  `enum` name, types use the Solidity type grammar, and an item that appears
  twice is refused. An ABI file that equals its base file is refused. Anything else fails the run before
  the first write.
- It writes only text it rendered itself (`render.mjs`). It never reads the
  artifact's `pr-body.md`, and the changeset must equal, byte for byte, what
  `renderChangeset` produces for the target and for the level `open-pr`
  derived from the ABI files, so no free text can ride in either. The body is
  rendered from fixed wording plus validated values: the target, the version
  the base lockfile resolves, the names of the changed ABI files, and a
  per-contract summary computed by comparing each base ABI (from the checkout)
  with the new one. Every interpolated name and type must match a strict
  Solidity identifier or type grammar and is written inside backticks; a value
  that does not match fails the run rather than being escaped.

Only `open-pr` names the `meta-sync` environment, so the App secrets live
there and are invisible to `prepare` and to any other job. The environment
deploys from `master` only, so a `workflow_dispatch` from any other branch
cannot reach the App at all. `open-pr` runs without a manual approval: the
person in the loop is the reviewer of the draft pull request it opens, which
merges only through the repository's normal review.

To prove it after merge, dispatch the workflow from `master` with `dry_run`
and `open_when=any`: the dry-run branch and draft pull request should appear.
Dispatching the same workflow from another branch should leave `open-pr`
blocked by the branch rule.

## When a bump opens a pull request

Most meta releases change nothing this SDK depends on, and a pull request for
each one is review time spent on noise. `prepare.mjs` therefore computes
`relevant`, true when any of these holds:

- a removed or changed ABI item is referenced in the SDK source (the
  "Items the SDK source refers to" section of `prepare.mjs`'s own report);
- a hand-carried fragment is now published (its "Hand-carried fragments now
  published" section), so it can be folded in;
- one of the nine proxy or token addresses the live address-index test
  compares (`RootChainManagerProxy`, the four predicate proxies,
  `RootChainProxy`, `StakeManagerProxy`, `Tokens.MaticToken`,
  `PolygonEcosystemToken`) differs between the installed and the new meta, on
  mainnet or Amoy. They are read from the package's network index before and
  after the install.

`open_when` chooses what happens next. `relevant` (the default, also for
scheduled runs) opens a pull request only when `relevant` is true; `any`
opens one for every bump. When a real bump is not relevant the run is green,
opens nothing, needs no App secret, and writes the ABI summary and the reason
to the job summary. The reasons are computed by the untrusted job and the
pull request body is rendered by `open-pr`, so they appear in the job log and
not in the pull request.

The consequence: with the default, a non-relevant meta release is not pulled
in. The installed meta stays behind, and the live address-index test reports
the pending bump as a warning until a relevant release lands or someone
dispatches the workflow with `open_when=any`.

## Path allowlist

Only these paths may change; `prepare.mjs --help` prints the same list and
both scripts check it independently, and the content checks above then pin
each file to its legitimate shape:

- `packages/maticjs/package.json`
- `pnpm-lock.yaml`
- `packages/maticjs/src/abi/*.ts`
- `packages/maticjs/src/abi/plasma/*.ts`
- `.changeset/meta-sync-*.md`

Only those two ABI folders, because the generator (`packages/maticjs/scripts/generate-abis.ts`)
writes only there: the PoS and shared ABIs in `src/abi`, and the Plasma bridge's
in `src/abi/plasma` (exported at `./plasma/abi`). The patterns are one folder
level each, so any other folder and anything under `plasma/` is refused. In
`plasma/` the binding of `<File>.ts` is `Plasma<File>ABI`, and `index.ts` in
either folder is a barrel that a bump may not change. The ABI summary and the
pull request body name a Plasma contract `plasma/<File>`, because `ChildERC20`
and `ERC20Predicate` exist in both bridges.

## What `open-pr.cjs` does with an existing branch

"Bot-only" means the branch is at most one commit ahead of `master` and every
commit is authored by the App.

| Branch and pull request                                       | Action                                                                                                                                                                                            |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No branch                                                     | Build the commit, create the branch at it, open a draft pull request, add labels.                                                                                                                 |
| Bot-only, and it already holds exactly this update            | Nothing.                                                                                                                                                                                          |
| Bot-only, anything differs (newer release, or `master` moved) | Build a new commit on the new base, move the branch to it in one step, update the title and body. The move fails, leaving the branch as it was, if the branch was pushed to since it was checked. |
| Not bot-only (a person pushed to it)                          | Nothing, with a warning naming it.                                                                                                                                                                |
| Pull request closed                                           | Nothing, with a warning. Reopening is a human decision.                                                                                                                                           |

The script never merges, approves, marks ready or comments.

The commit is built on a temporary branch named `<branch>-staging-<random>`,
created at the base commit with no pull request, because
`createCommitOnBranch` can only write to a branch. The bot branch is then
moved to the new commit in a single update guarded by the commit that was
checked, so it never points at the base or an ancestor of it: a pull request
whose head is reachable from the default branch is treated by GitHub as merged
and closes. The script deletes the temporary branch when the commit is made or
the attempt fails, and that is the only branch it deletes. If the delete fails it
warns instead of failing the run. A run killed in
between leaves the temporary branch behind; delete it by hand.

## The changeset and the pull request body

`open-pr` derives the changeset level itself from the ABI files. The
changeset is empty when no file under `src/abi` changed, `minor` for
`@polygonlabs/maticjs` if a removed or changed item is found in a vendored ABI,
and `patch` if items were only added or the format changed. Items are matched
by type, name and input types, the way `abi-diff.mjs` matches them. A parameter,
event parameter or tuple component with a new name counts as a changed item:
viem and ethers key decoded values by name. The ABIs
are the package's public `./abi` export, so a removed or changed item breaks a
consumer who used it; the major version is reserved for the SDK's own API, so
the automation never picks `major`. A person may still adjust the level.

The changeset body is one fixed sentence naming the target version plus one
fixed sentence for the level. The pull request body lists the changed ABI
files with counts and, per contract, the added, removed and changed items as
signatures without selectors or topic hashes (computing them needs a keccak
implementation, and this job installs nothing). It lists at most 100 items and
counts the rest. It shows no mentions, links or images, because none of its
text comes from the artifact.

When the level is `minor`, the body carries a note asking a person to check
whether the SDK source uses a removed or changed item. The scan that finds
those items needs keccak hashing for events and runs only in the untrusted job, so it
is no longer part of the pull request; read it in `prepare.mjs`'s report or
run it locally.

## Running it locally

`prepare.mjs` changes the tree it runs in, so use a throwaway worktree:

```sh
git worktree add ../meta-sync-try origin/master --detach
cd ../meta-sync-try
pnpm install --frozen-lockfile --ignore-scripts
node .github/scripts/meta-sync/prepare.mjs --out "$(mktemp -d)"
```

With no target it bumps to the latest stable release, or reports no change.
`--target <version>` pins one. Read the result from `git status` and the
`pr-body.md` in the output directory.

## Dispatching a dry run

Run the workflow from the Actions tab (`workflow_dispatch`) with `dry_run`
enabled. It uses the branch `automation/meta-sync-dryrun` and a `[dry run]`
title, and it allows an older `target_version`, so the whole path can be
rehearsed without touching the real branch. Close the pull request and delete
the branch afterwards; the script never does.
