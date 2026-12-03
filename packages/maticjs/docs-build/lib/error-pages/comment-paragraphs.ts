// How the JSDoc of an error class becomes the text of its catalog row and its page. Every
// sentence comes from the class comment, read as:
//   paragraph 1                  -> "What it means" (catalog row and page description)
//   paragraph "What to do: ..."  -> "What to do" (catalog row and page)
//   paragraph "Cause: ..."       -> the 'cause' row on the page
//   paragraph "It is raised ..." -> "Raised by" (the catalog row of an operation error; the
//                                   page of a condition error)
//   any other paragraph          -> shown on the page
// A class with no paragraph 1 or no "What to do:" paragraph fails the build: its catalog row
// would have an empty cell.
import type { CommentPartJson, ReflectionJson } from '../typedoc-json.ts';

// What a comment's links resolve against.
export type Links = {
  // Every reflection of the project by id: the targets of {@link} tags and type references.
  byId: ReadonlyMap<number, ReflectionJson>;
  // The URL of the reference page of each symbol that has one, by name.
  pageOf: ReadonlyMap<string, string>;
};

// The text of comment parts as Markdown. A {@link} to a symbol with a reference page links to
// that page; a link to a URL stays a link; any other link is shown as code, so a reader never
// follows a link to a page the reference does not have.
export const partsText = ({
  parts,
  links
}: {
  parts: readonly CommentPartJson[] | undefined;
  links: Links;
}): string =>
  (parts ?? [])
    .map((part) => {
      if (part.kind !== 'inline-tag') return part.text;
      const target = typeof part.target === 'number' ? links.byId.get(part.target) : undefined;
      const url = target === undefined ? undefined : links.pageOf.get(target.name);
      if (url !== undefined) return '[`' + part.text + '`](' + url + ')';
      return typeof part.target === 'string'
        ? '[' + part.text + '](' + part.target + ')'
        : '`' + part.text + '`';
    })
    .join('');

// The paragraphs of a comment, each on one line, empty ones dropped.
export const paragraphsOf = (text: string): string[] =>
  text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/g, ' ').trim())
    .filter((paragraph) => paragraph !== '');

export type ClassComment = {
  meaning: string | undefined;
  whatToDo: string | undefined;
  cause: string | undefined;
  // "Raised by ...", the sentence as the page prints it.
  raisedBy: string | undefined;
  // The paragraphs after the first that none of the labels above took.
  more: string[];
};

// Sorts the paragraphs of a class comment by the rules at the head of this file.
export const readClassComment = (text: string): ClassComment => {
  const paragraphs = paragraphsOf(text);
  const meaning = paragraphs[0];
  // A labelled paragraph is never the first: the first is always the meaning.
  const take = (label: string): string | undefined => {
    const index = paragraphs.findIndex((p, k) => k > 0 && p.startsWith(label));
    if (index < 0) return undefined;
    const [found] = paragraphs.splice(index, 1);
    return found?.slice(label.length).trim();
  };
  const whatToDo = take('What to do:');
  const cause = take('Cause:');
  const raised = take('It is raised');
  return {
    meaning,
    whatToDo,
    cause,
    raisedBy: raised === undefined ? undefined : 'Raised' + raised.replace(/^\s*/, ' '),
    more: paragraphs.slice(1)
  };
};

// A table cell: a pipe would end the cell and a line break would end the row.
export const cell = (text: string): string =>
  text.replace(/[\\|]/g, '\\$&').replace(/\n+/g, ' ').trim();

// Escapes the characters MDX would read as JSX or an expression, outside inline code.
export const mdx = (text: string): string =>
  text
    .split(/(`[^`]*`)/)
    .map((segment, i) => (i % 2 ? segment : segment.replace(/[\\{}<]/g, (m) => '\\' + m)))
    .join('');

// Comment text as page prose: escaped for MDX, with every mention of another error class in
// inline code linked to that class's page or catalog row.
export type Prose = (at: { text: string; self: string }) => string;

export const proseWith =
  (urlOf: ReadonlyMap<string, string>): Prose =>
  ({ text, self }) =>
    mdx(text).replace(/`(\w+Error)`/g, (mention: string, name: string) => {
      const url = urlOf.get(name);
      return name !== self && url !== undefined ? '[' + mention + '](' + url + ')' : mention;
    });
