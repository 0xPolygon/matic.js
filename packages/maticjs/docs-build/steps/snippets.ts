// Build step: writes the code blocks the hand-written pages show, each one a whole example
// file. It scans the pages for snippet imports and writes exactly those snippets.
import { mkdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { listFiles, readText } from '../lib/files.ts';
import { printFailures } from '../lib/report.ts';
import { planSnippets } from '../lib/snippets.ts';
import { SEND_NOTE, sendsAndWaits } from '../maticjs/send-note.ts';
import { EXAMPLE_SNIPPETS_DIR, GENERATED_PAGE, exampleSnippetNotice } from '../maticjs/site.ts';
import { examplesDir, siteDir } from '../paths.ts';

const out = path.join(siteDir, EXAMPLE_SNIPPETS_DIR);
// A snippet no page asks for any more must not stay behind.
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const pages = listFiles({
  dir: siteDir,
  filter: (file) => file.endsWith('.mdx') && !file.startsWith('snippets/')
}).map((file) => ({ file, text: readText(path.join(siteDir, file)) }));

const plan = planSnippets({
  pages,
  examples: (file) => {
    const full = path.join(examplesDir, file);
    return existsSync(full) ? readText(full) : undefined;
  },
  snippetsDir: EXAMPLE_SNIPPETS_DIR,
  isGenerated: (text) => GENERATED_PAGE.test(text),
  exampleNote: (example) => (sendsAndWaits(example) ? SEND_NOTE : undefined),
  notice: exampleSnippetNotice
});

if (plan.failures.length > 0) {
  printFailures({ failures: plan.failures, write: (line) => console.error(line) });
  process.exitCode = 1;
} else {
  for (const [name, text] of plan.files) {
    const target = path.join(out, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  console.log(plan.wanted + ' example snippets for ' + pages.length + ' pages');
}
