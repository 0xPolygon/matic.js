// Reading MDX pages as text: fenced code blocks, snippet imports, the prose around the code,
// and sentences. Patterns are built from TICK rather than written with backticks so that
// the source stays readable inside template-free string concatenation.

export const TICK = String.fromCharCode(96);
export const FENCE = TICK.repeat(3);

// A fenced block whose info string is a language word and an optional title, such as
// "ts examples/client-viem.ts". The closing fence must have the indent of the opening one.
// Groups: 1 indent, 2 language, 3 title, 4 body.
export const titledFencePattern = (): RegExp =>
  new RegExp('^( *)' + FENCE + '(\\w*)(?: +(\\S+))?\\n([\\s\\S]*?)\\n\\1' + FENCE + ' *$', 'gm');

// Any fenced block, whatever its info string. Groups: 1 indent, 2 body.
export const anyFencePattern = (): RegExp =>
  new RegExp('^( *)' + FENCE + '[^\\n]*\\n([\\s\\S]*?)\\n\\1' + FENCE + ' *$', 'gm');

export type FencedBlock = {
  // The whole block as it stands in the text, fences included.
  all: string;
  index: number;
  indent: string;
  language: string;
  title: string | undefined;
  // The body as written, with the block's indent still on each line.
  raw: string;
  // The body with the block's indent removed from each line, trimmed.
  code: string;
};

// The blocks that titledFencePattern finds, in order.
export const fencedBlocks = (text: string): FencedBlock[] =>
  [...text.matchAll(titledFencePattern())].map((m) => {
    const indent = m[1] ?? '';
    const raw = m[4] ?? '';
    return {
      all: m[0],
      index: m.index,
      indent,
      language: m[2] ?? '',
      title: m[3],
      raw,
      code: raw
        .split('\n')
        .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
        .join('\n')
        .trim()
    };
  });

// The text with every fenced block (anyFencePattern) removed.
export const withoutFencedBlocks = (text: string): string => text.replace(anyFencePattern(), '');

// The text with inline code spans removed, for word rules that must not match code.
export const withoutInlineCode = (text: string): string =>
  text.replace(new RegExp(TICK + '[^' + TICK + ']*' + TICK, 'g'), '');

// The text with the front matter and every MDX comment removed.
export const withoutFrontMatterAndComments = (text: string): string =>
  text.replace(/^---[\s\S]*?\n---\n/, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

const SNIPPET_IMPORT = /^import (\w+) from '(\/snippets\/[^']+\.mdx)';?$/gm;

// A page shows a snippet by importing it and writing its tag:
//   import ClientViem from '/snippets/matic-js/examples/client-viem.mdx';  ...  <ClientViem />
// Returns the page as a reader sees it: the import lines removed and each tag replaced by
// what readSnippet gives for the snippet's site path (for example
// "/snippets/matic-js/examples/client-viem.mdx").
export const expandSnippetImports = ({
  text,
  readSnippet
}: {
  text: string;
  readSnippet: (sitePath: string) => string;
}): string => {
  const imports = new Map<string, string>();
  for (const m of text.matchAll(SNIPPET_IMPORT))
    if (m[1] !== undefined && m[2] !== undefined) imports.set(m[1], m[2]);
  let out = text.replace(SNIPPET_IMPORT, '');
  for (const [name, sitePath] of imports)
    out = out.replace(new RegExp('<' + name + ' */>', 'g'), () => readSnippet(sitePath));
  return out;
};

// Sentence splitting. The checks split differently on purpose, and each keeps its own way:
// a rule written for one split can match a different stretch of text under another.
//
// The error-sentence check: a sentence also ends at a colon and at a table cell border, so
// "Rejects with: X | Y" is read as separate claims. Empty pieces are kept.
export const errorCheckSentences = (text: string): string[] =>
  text.replace(/\s+/g, ' ').split(/(?<=[.;:|])\s+/);

// The option-sentence check: a sentence ends at a full stop or a semicolon only, so a list
// after a colon stays with the clause that introduces it. Empty pieces are dropped.
export const optionCheckSentences = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.;])\s+/)
    .filter((s) => s.trim() !== '');

// The chain-id check: a sentence ends at a full stop or a semicolon, and each table cell is
// read on its own. Pieces are trimmed and empty ones dropped.
export const chainIdCheckSentences = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.;])\s+|\s\|\s/)
    .map((s) => s.trim())
    .filter(Boolean);
