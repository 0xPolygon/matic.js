#!/bin/sh
# Regenerates the API reference and fails when the result differs from what is committed,
# so a change to the package source, its comments or the examples cannot land without the
# pages it changes. Run by codegen-drift-check, which CI runs on every pull request.
set -e
cd "$(dirname "$0")/.."
sh docs-build/build.sh
GENERATED="docs/reference examples/generated"
changes=$(git status --porcelain -- $GENERATED)
if [ -n "$changes" ]; then
  echo "The committed API reference differs from what the source generates." >&2
  echo "Run 'pnpm --filter @polygonlabs/maticjs run docs:build' and commit the result." >&2
  echo "$changes" >&2
  git --no-pager diff --stat -- $GENERATED >&2
  exit 1
fi
echo "The committed API reference matches the source."
