// Build step: the reference pages as MDX from the reference build's TypeDoc JSON, their
// sidebar groups in docs.json, and the list of the pages of the types a reader builds, which
// the served-pages check reads.
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { listFiles, readJson, readText } from '../lib/files.ts';
import { renderReference } from '../lib/render/render.ts';
import { placeNavigation } from '../lib/render/sidebar.ts';
import { readTypedocProject } from '../lib/typedoc-json.ts';
import { SEND_NOTE, sendsAndWaits } from '../maticjs/send-note.ts';
import { REFERENCE_NOTICE, REFERENCE_SLUG_PREFIX } from '../maticjs/site.ts';
import { docsJson, examplesDir, outFiles, siteDir } from '../paths.ts';

// docs.json is the docs platform's file; only the group this step fills is read, so the
// rest is kept as it is, key order included.
const docsSchema = z.custom<Record<string, unknown>>(
  (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
  { message: 'not a JSON object' }
);

const main = (): number => {
  const examples = new Map<string, string>();
  for (const file of listFiles({
    dir: examplesDir,
    filter: (f) => f.endsWith('.ts') && !f.includes('node_modules')
  }))
    examples.set(file, readText(path.join(examplesDir, file)));

  const { pages, navigation, inputTypePages, problems } = renderReference({
    project: readTypedocProject(outFiles.typedocReference),
    examples,
    slugPrefix: REFERENCE_SLUG_PREFIX,
    exampleNote: ({ file, code }) => (sendsAndWaits({ file, text: code }) ? SEND_NOTE : undefined),
    generatedNotice: REFERENCE_NOTICE
  });

  // The old pages go first, so that a page the source stopped producing does not stay.
  fs.rmSync(path.join(siteDir, REFERENCE_SLUG_PREFIX), { recursive: true, force: true });
  for (const [page, text] of pages) {
    const file = path.join(siteDir, page);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  const docs = placeNavigation({
    docs: readJson({ file: docsJson, schema: docsSchema }),
    navigation
  });
  fs.writeFileSync(docsJson, JSON.stringify(docs, null, 1) + '\n');

  if (problems.length > 0) {
    console.error(problems.length + ' problems:\n' + [...new Set(problems)].join('\n'));
    return 1;
  }
  fs.writeFileSync(outFiles.inputTypePages, JSON.stringify(inputTypePages, null, 1) + '\n');
  console.log(
    pages.size + ' reference pages, ' + inputTypePages.length + ' types the reader builds'
  );
  return 0;
};

process.exitCode = main();
