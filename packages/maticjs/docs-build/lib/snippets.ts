import type { Failure } from './report.ts';

// Plans the code-block snippets that hand-written pages include. A page asks for a block by
// importing a snippet whose name is an example file without ".ts", with "/" written "__";
// each snippet is that whole file, so a page never holds a copy that can drift from the
// compiled example.
import { FENCE } from './markdown.ts';

export type Page = { file: string; text: string };

export type SnippetPlan = {
  // Snippet path relative to the snippets directory -> the snippet's text.
  files: Map<string, string>;
  // How many distinct snippets the pages ask for, including any that failed.
  wanted: number;
  failures: Failure[];
};

const importPattern = (snippetsDir: string): RegExp =>
  new RegExp("from '/" + snippetsDir + "/([^']+)\\.mdx'", 'g');

const handTypedBlock = new RegExp('^' + FENCE + '(ts|typescript|js|javascript)\\b', 'm');

// pages: every hand-written and generated page of the site except the snippets themselves.
// examples reads an example file by its path relative to the examples directory and gives
// undefined when there is none. isGenerated says whether a page is written by this tool and
// may therefore hold code blocks of its own. exampleNote is the text that follows an example
// that needs one, or undefined. notice is the first line of every snippet.
export const planSnippets = ({
  pages,
  examples,
  snippetsDir,
  isGenerated,
  exampleNote,
  notice
}: {
  pages: readonly Page[];
  examples: (file: string) => string | undefined;
  snippetsDir: string;
  isGenerated: (text: string) => boolean;
  exampleNote: (example: { file: string; text: string }) => string | undefined;
  notice: (file: string) => string;
}): SnippetPlan => {
  const failures: Failure[] = [];
  // Snippet name -> the first page that asks for it, so a failure names a page to open.
  const wanted = new Map<string, string>();
  for (const page of pages) {
    for (const match of page.text.matchAll(importPattern(snippetsDir))) {
      const name = match[1];
      if (name !== undefined && !wanted.has(name)) wanted.set(name, page.file);
    }
    if (!isGenerated(page.text) && handTypedBlock.test(page.text)) {
      failures.push({
        file: page.file,
        rule: 'hand-typed-code',
        message: 'has a code block typed by hand; include an example file instead'
      });
    }
  }
  const files = new Map<string, string>();
  for (const name of [...wanted.keys()].sort()) {
    const page = wanted.get(name) ?? '';
    if (name.includes('.')) {
      failures.push({
        file: page,
        rule: 'snippet-name',
        message: name + ': a snippet is a whole example file; name the file only'
      });
      continue;
    }
    const file = name.replaceAll('__', '/') + '.ts';
    const raw = examples(file);
    if (raw === undefined) {
      failures.push({
        file: page,
        rule: 'snippet-example-missing',
        message:
          'imports the snippet ' +
          name +
          ', but the example file examples/' +
          file +
          ' does not exist'
      });
      continue;
    }
    const text = raw.trim();
    if (/#(end)?region\b/.test(text)) {
      failures.push({
        file: 'examples/' + file,
        rule: 'snippet-region',
        message: 'example files have no region markers'
      });
      continue;
    }
    const note = exampleNote({ file, text });
    files.set(
      name + '.mdx',
      notice(file) +
        '\n\n' +
        FENCE +
        'ts examples/' +
        file +
        '\n' +
        text +
        '\n' +
        FENCE +
        '\n' +
        (note === undefined ? '' : '\n' + note + '\n')
    );
  }
  return { files, wanted: wanted.size, failures };
};
