// Build step: the error catalog tables, the error detail pages, the URL of every error class
// (the reference build links mentions of an error through it) and the example file of the
// snippets the pages show, from the TypeDoc JSON of every export.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { ErrorPagesSite } from '../lib/error-pages/catalog.ts';

import { generateErrorPages } from '../lib/error-pages/generate.ts';
import { printFailures } from '../lib/report.ts';
import { readTypedocProject } from '../lib/typedoc-json.ts';
import * as maticjsSite from '../maticjs/site.ts';
import { findErrorsExample, outFiles, packageRoot, siteDir, srcDir } from '../paths.ts';

const site: ErrorPagesSite = {
  ...maticjsSite,
  MAIN_MODULE: 'PoS bridge',
  moduleShortName: (module) => module.replace(' bridge', '')
};

const write = async ({ file, text }: { file: string; text: string }): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
};

const main = async (): Promise<number> => {
  const result = generateErrorPages({
    project: readTypedocProject(outFiles.typedocFull),
    site,
    sourceDir: path.relative(packageRoot, srcDir)
  });
  if (!result.ok) {
    printFailures({ failures: result.failures, write: (line) => console.error(line) });
    return 1;
  }
  // The detail pages directory is cleared first, so a page of a class that lost its page does
  // not stay behind.
  const pagesDir = path.join(siteDir, site.ERROR_PAGES_DIR);
  await rm(pagesDir, { recursive: true, force: true });
  await mkdir(pagesDir, { recursive: true });
  await mkdir(path.join(siteDir, site.SNIPPETS_DIR), { recursive: true });
  for (const [file, text] of result.files) await write({ file: path.join(siteDir, file), text });
  await write({ file: outFiles.errorLinks, text: JSON.stringify(result.links, null, 1) + '\n' });
  await write({ file: findErrorsExample, text: result.examples });
  const { operation, condition, detailPages, withoutPage } = result.counts;
  console.log(
    String(operation + condition) +
      ' error classes (' +
      String(operation) +
      ' operation, ' +
      String(condition) +
      ' condition); ' +
      String(detailPages) +
      ' detail pages; ' +
      String(withoutPage) +
      ' without a page'
  );
  return 0;
};

process.exitCode = await main();
