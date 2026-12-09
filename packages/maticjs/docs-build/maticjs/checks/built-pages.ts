// Every code block of every built page, read as the page holds it:
//  - a block titled examples/<file> is that file of the package, word for word;
//  - a block that is a program (it has a file title or an import) is handed on to be
//    compiled on its own against the package source;
//  - a block of TypeScript with no file title and no import is a signature;
//  - a JSON sample parses;
// and every rule of built-page-rules.ts holds on the page.
import type { BlockProgram, BlockProject } from '../../lib/compile-blocks.ts';
import type { Failure } from '../../lib/report.ts';
import type { BuiltPageFacts, BuiltPageRule, ExampleBlock } from './built-page-rules.ts';

import { fencedBlocks } from '../../lib/markdown.ts';
import { builtPageRules, QUOTED_MESSAGE } from './built-page-rules.ts';

// The package's entries, relative to the package root, as a program on a page imports them.
const ENTRY_PATHS: Readonly<Record<string, readonly string[]>> = {
  '@polygonlabs/maticjs': ['src/index.ts'],
  '@polygonlabs/maticjs/viem': ['src/adapters/viem.ts'],
  '@polygonlabs/maticjs/ethers-v6': ['src/adapters/ethers-v6.ts'],
  '@polygonlabs/maticjs/ethers-v5': ['src/adapters/ethers-v5.ts'],
  '@polygonlabs/maticjs/plasma': ['src/plasma/index.ts'],
  '@polygonlabs/maticjs/staking': ['src/staking/index.ts'],
  '@polygonlabs/maticjs/abi': ['src/abi/index.ts']
};

const usesEthersV5 = (code: string): boolean => code.includes("'@polygonlabs/maticjs/ethers-v5'");

// A program that imports the ethers v5 adapter compiles against ethers 5, which the package
// installs under another name; every other program compiles against the package's ethers.
export const BLOCK_PROJECTS: readonly BlockProject[] = [
  { dir: '', paths: ENTRY_PATHS, takes: (code) => !usesEthersV5(code) },
  {
    dir: 'v5',
    paths: { ...ENTRY_PATHS, ethers: ['node_modules/ethers-v5/lib/index.d.ts'] },
    takes: usesEthersV5
  }
];

// The file the quoted Plasma status sentence comes from, relative to the package.
export const QUOTED_MESSAGE_SOURCE = 'src/plasma/withdraw-status.ts';

// A name shorter than this is a common word and is not checked.
const MIN_HIDDEN_NAME = 6;

// Names the reference hides: declarations and members whose comment carries @hidden in the
// package source. A page must not name one in inline code or as link text, because a reader
// who looks for it finds no page. allowed lists the names a page may still print.
export const hiddenNamesIn = ({
  sources,
  allowed
}: {
  sources: readonly string[];
  allowed: ReadonlySet<string>;
}): Set<string> => {
  const names = new Set<string>();
  for (const text of sources)
    for (const m of text.matchAll(
      /\/\*\*(?:(?!\*\/)[\s\S])*?@hidden(?:(?!\*\/)[\s\S])*?\*\/\s*\n\s*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:readonly\s+)?(?:static\s+)?(?:async\s+)?(?:(?:class|interface|type|const|function|enum)\s+)?([A-Za-z_$][\w$]*)/g
    )) {
      const name = m[1] ?? '';
      if (name.length >= MIN_HIDDEN_NAME && !allowed.has(name)) names.add(name);
    }
  return names;
};

// Every name a TypeDoc JSON file gives a reflection. A hidden member can share its name with
// a visible one (another class's member, or a field of an error's info), so a name is
// checked on a page only when nothing visible on that kind of page has it.
export const reflectionNames = (json: unknown): Set<string> => {
  const out = new Set<string>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const name = 'name' in node ? node.name : undefined;
    const variant = 'variant' in node ? node.variant : undefined;
    if (typeof name === 'string' && Boolean(variant)) out.add(name);
    for (const value of Object.values(node)) walk(value);
  };
  walk(json);
  return out;
};

export type BuiltPagesResult = {
  failures: Failure[];
  // The distinct programs, in the order first shown; each named by the last page that shows it.
  programs: BlockProgram[];
  pages: number;
  blocks: number;
  // Example file -> its length in lines, for every example file a page shows.
  exampleLines: Map<string, number>;
};

// pages: every built page, by its path below the site ("tools/..."), with its snippet
// imports expanded. examples reads a file below examples/ and gives undefined when there is
// none. quotedSource is the text of QUOTED_MESSAGE_SOURCE. rules defaults to every rule.
export const checkBuiltPages = ({
  pages,
  examples,
  facts,
  quotedSource,
  rules = builtPageRules
}: {
  pages: readonly { file: string; text: string }[];
  examples: (file: string) => string | undefined;
  facts: BuiltPageFacts;
  quotedSource: string;
  rules?: readonly BuiltPageRule[];
}): BuiltPagesResult => {
  const failures: Failure[] = [];
  const programs = new Map<string, BlockProgram>();
  const exampleLines = new Map<string, number>();
  let blocks = 0;
  if (!quotedSource.includes(QUOTED_MESSAGE))
    failures.push({
      file: QUOTED_MESSAGE_SOURCE,
      rule: 'hash-phrase',
      message:
        'does not hold the sentence the pages may quote (QUOTED_MESSAGE of maticjs/checks/built-page-rules.ts): "' +
        QUOTED_MESSAGE +
        '"'
    });
  for (const { file: page, text } of pages) {
    let prose = text;
    const exampleBlocks: ExampleBlock[] = [];
    for (const block of fencedBlocks(text)) {
      prose = prose.replace(block.all, '');
      blocks += 1;
      const { code, language, title } = block;
      if (title !== undefined) {
        const file = /^examples\/(.+\.ts)$/.exec(title)?.[1];
        const example = file === undefined ? undefined : examples(file);
        if (file === undefined || example === undefined) {
          failures.push({
            file: page,
            rule: 'block-title',
            message: 'a block is titled "' + title + '", which is not a file of examples/'
          });
          continue;
        }
        if (example.trim() !== code)
          failures.push({
            file: page,
            rule: 'block-differs',
            message: 'the block titled ' + title + ' differs from the file'
          });
        programs.set(code, { code, page, title });
        exampleLines.set(file, code.split('\n').length);
        exampleBlocks.push({ block, file });
      } else if (language === 'json') {
        try {
          JSON.parse(code);
        } catch (err) {
          failures.push({
            file: page,
            rule: 'json-sample',
            message:
              'a JSON sample does not parse: ' + (err instanceof Error ? err.message : String(err))
          });
        }
      } else if (/^import\s/m.test(code)) {
        programs.set(code, { code, page, title: undefined });
      } else if (['ts', 'typescript', 'js', 'javascript'].includes(language)) {
        if (/\b(await|const|let|import)\b/.test(code))
          failures.push({
            file: page,
            rule: 'not-a-signature',
            message: 'a code block with no file title is not a signature: ' + code.slice(0, 70)
          });
      } else if (language !== 'diff' && language !== '')
        failures.push({
          file: page,
          rule: 'unchecked-language',
          message: 'a code block in the language "' + language + '" is not checked'
        });
    }
    const comments = [...text.matchAll(/^\s*\/\/.*$/gm)].map((m) => m[0]).join('\n');
    const view = {
      file: page,
      text,
      prose,
      scanText: (prose + '\n' + comments).replace(/\s*\n\s*(\/\/|\*)?\s*/g, ' '),
      examples: exampleBlocks
    };
    for (const rule of rules) failures.push(...rule.check({ page: view, facts }));
  }
  return { failures, programs: [...programs.values()], pages: pages.length, blocks, exampleLines };
};
