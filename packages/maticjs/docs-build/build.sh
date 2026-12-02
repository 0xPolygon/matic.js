#!/bin/sh
# Regenerates the API reference in docs/reference from the package source, then runs the
# documentation checks. Every step that fails stops the build.
#
# Run it from anywhere: pnpm --filter @polygonlabs/maticjs run docs:build
# TypeDoc's JSON and the tables the checks write go to docs-build/out (not committed).
set -e
cd "$(dirname "$0")/.."
SITE=docs/reference
OUT=docs-build/out
TS="$PWD/node_modules/typescript"
TSC="$PWD/node_modules/.bin/tsc"
TYPEDOC="$PWD/node_modules/.bin/typedoc"
PKG=.
mkdir -p "$OUT"
# 1. Every export, error classes included: input of the error pages.
"$TYPEDOC" --options docs-build/typedoc.json --json $OUT/typedoc.full.json
# 2. The error catalog tables, the per-error detail pages, the name -> URL map of the
#    errors, and the snippets those pages show as a compilable example file.
node docs-build/generate-error-pages.mjs $OUT/typedoc.full.json "$SITE" $OUT/error-links.json examples/generated/find-errors.ts
# 3. Every example file compiles against the package source with the package's own
#    compiler settings. The ethers v5 examples compile with 'ethers' meaning v5.
"$TSC" -p examples/tsconfig.json
"$TSC" -p examples/ethers-v5/tsconfig.json
# 4. The reference build: the same without the error area and without the small aliases
#    that are expanded where they are used, with mentions of an error class linked to its
#    page.
"$TYPEDOC" --options docs-build/typedoc.json --json $OUT/typedoc.reference.json \
  --excludeCategories "Checking errors" --excludeCategories "Operation errors" \
  --excludeCategories "Condition errors" --excludeCategories "Error details" \
  --excludeCategories "Expanded in place" \
  --linkCodeNames $OUT/error-links.json
# 4a. No everyday example may call a member the reference files under an Advanced group.
node docs-build/checks/check-advanced-use.mjs $PKG docs-build/reference-layout.json "$TS"
# 4b. The reference pages and their sidebar groups, as MDX.
rm -rf "$SITE/sdk-artifacts"
node docs-build/render-reference.mjs $OUT/typedoc.reference.json "$SITE" tools/matic-js/reference examples
# 5. The code blocks of the hand-written pages, from the example files.
node docs-build/generate-example-snippets.mjs examples "$SITE"
# 6. Every code block of every built page, compiled exactly as the page holds it. A block
#    that does not compile on its own fails the build.
node docs-build/checks/check-built.mjs "$SITE" $PKG "$TSC" $OUT/typedoc.reference.json $OUT/typedoc.full.json
# 7. Every transaction hash an example or a page passes to the SDK is shown to come from
#    a receipt.
node docs-build/checks/check-hash-origin.mjs "$SITE" $PKG $OUT/typedoc.full.json "$TS"
# 8. The "nothing was sent" test of examples/send-safely.ts, given the errors the
#    installed viem throws against a fake node.
node docs-build/checks/test-nothing-was-sent.mjs examples/send-safely.ts $PKG "$TS" examples/catch-error.ts
# 9. Every parameter and field of the reference whose name holds "hash" says which
#    receipt the hash comes from.
node docs-build/checks/check-hash-params.mjs $OUT/typedoc.reference.json $OUT/hash-parameters.txt
# 10. Every sentence that says which error a call gives, compared with the code.
node docs-build/checks/check-error-sentences.mjs $PKG "$TS" "$SITE" $OUT/error-table.txt $OUT/options-table.txt
# 11. Every sentence that says which TxOptions fields a method uses, compared with what
#     the code does with its options.
node docs-build/checks/check-option-sentences.mjs $PKG "$TS" "$SITE" $OUT/options-by-method.txt
# 12. Every sentence about which chain id a write uses or is checked against, tied to
#     facts tested on the source.
node docs-build/checks/check-chain-id-sentences.mjs $PKG "$TS" "$SITE" $OUT/chain-id-table.txt
