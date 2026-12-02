// The check of a running preview of the site: node docs-build/steps/served-pages.ts <url>
// It fetches every page docs.json names and every error detail page, saves what it got
// under out/served/ for a person to read, compiles every program exactly as served, and
// fails on any rule of maticjs/checks/served-pages.ts. It is not part of a build: it needs a
// server.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { compileBlocks } from '../lib/compile-blocks.ts';
import { listFiles, readJson, readText } from '../lib/files.ts';
import { distinctFailures, printFailures } from '../lib/report.ts';
import { readTypedocProject } from '../lib/typedoc-json.ts';
import { BLOCK_PROJECTS } from '../maticjs/checks/built-pages.ts';
import { hashMethods, makeChecker } from '../maticjs/checks/hash-origin.ts';
import { checkServedPages, navigationSlugs } from '../maticjs/checks/served-pages.ts';
import { acknowledgedTypesSchema } from '../maticjs/schemas.ts';
import { ERROR_PAGES_DIR } from '../maticjs/site.ts';
import {
  asServedDir,
  configFiles,
  docsJson,
  examplesDir,
  nodeEntry,
  outFiles,
  packageRoot,
  siteDir
} from '../paths.ts';

// Only the navigation is read from docs.json, the docs platform's own file.
const docsNavigationSchema = z.object({
  navigation: z.object({ tabs: z.array(z.object({ groups: z.array(z.unknown()) })) })
});

const main = async (): Promise<number> => {
  const base = process.argv[2];
  if (base === undefined || base === '') {
    console.error('Usage: node docs-build/steps/served-pages.ts <baseUrl>');
    return 2;
  }

  const docs = readJson({ file: docsJson, schema: docsNavigationSchema });
  const sidebar = navigationSlugs(docs.navigation.tabs.flatMap((t) => t.groups));
  const errorPages = listFiles({ dir: path.join(siteDir, ERROR_PAGES_DIR) }).map(
    (f) => ERROR_PAGES_DIR + '/' + f.replace(/\.mdx$/, '')
  );
  const slugs = [...sidebar, ...errorPages];

  const result = await checkServedPages({
    fetchPage: async (slug) => {
      const res = await fetch(base + '/' + slug);
      return { status: res.status, html: res.status === 200 ? await res.text() : '' };
    },
    slugs,
    examples: (file) => {
      const absolute = path.join(examplesDir, file);
      return existsSync(absolute) ? readText(absolute) : undefined;
    },
    inputPages: new Set(readJson({ file: outFiles.inputTypePages, schema: z.array(z.string()) })),
    acknowledged: readJson({
      file: configFiles.acknowledgedTypes,
      schema: acknowledgedTypesSchema
    }),
    hashOrigin: makeChecker({
      methods: hashMethods({ project: readTypedocProject(outFiles.typedocFull) })
    })
  });

  // What was served and the programs as compiled, for a person to read after a failure.
  const out = outFiles.served;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(path.join(out, '_programs'), { recursive: true });
  for (const [slug, text] of result.texts) {
    const name = slug.replace(/^tools\/matic-js\//, '').replaceAll('/', '__');
    writeFileSync(path.join(out, name + '.txt'), base + '/' + slug + '\n\n' + text);
  }
  const index = result.programs.map((p, i) => {
    const dir = BLOCK_PROJECTS.find((project) => project.takes(p.code))?.dir ?? '';
    const file = (dir === '' ? '' : dir + '/') + 'block-' + String(i + 1).padStart(3, '0') + '.ts';
    mkdirSync(path.dirname(path.join(out, '_programs', file)), { recursive: true });
    writeFileSync(path.join(out, '_programs', file), p.code + '\n');
    return { file, title: p.title ?? null, pages: p.pages };
  });
  writeFileSync(path.join(out, '_programs.json'), JSON.stringify(index, null, 1));

  const failures = [
    ...result.failures,
    ...(await compileBlocks({
      programs: result.programs,
      projects: BLOCK_PROJECTS,
      workDir: asServedDir,
      packageRoot,
      tsc: nodeEntry.tsc
    }))
  ];

  const { counts } = result;
  console.log(
    'pages served: ' +
      counts.pages +
      ' of ' +
      slugs.length +
      ' (' +
      sidebar.length +
      ' in the sidebar, ' +
      errorPages.length +
      ' error detail pages)'
  );
  console.log(
    'code blocks: ' +
      counts.blocks +
      ' (' +
      counts.exampleBlocks +
      ' show an example file, ' +
      counts.otherPrograms +
      ' other programs, ' +
      counts.signatures +
      ' signatures or types, ' +
      counts.json +
      ' JSON samples)'
  );
  console.log('programs compiled as served: ' + result.programs.length + ' distinct');
  console.log(
    'ids checked for duplicates: ' + counts.ids + '; internal links checked: ' + counts.links
  );
  console.log(
    'transaction-hash arguments followed to their origin in the programs as served: ' +
      counts.hashArguments
  );
  console.log(
    'examples that send and keep no record, each with the note on its page: ' + counts.notes
  );
  console.log(
    '"required" pills: ' + counts.requiredPills + '; collapsed Advanced groups: ' + counts.collapsed
  );
  console.log('\nsentences to read (' + result.notes.length + '), not failures:');
  for (const note of result.notes) console.log('  ' + note);
  if (failures.length > 0) {
    console.log('\nFAILURES (' + distinctFailures(failures).length + '):');
    printFailures({ failures, write: (line) => console.log('  ' + line) });
    return 1;
  }
  console.log('\nno failure found by these checks');
  return 0;
};

process.exitCode = await main();
