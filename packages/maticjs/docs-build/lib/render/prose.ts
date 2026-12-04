// Comment text as MDX: prose made safe for MDX, code blocks tied to the example files, links
// to other pages of the reference, and the small pieces of markup the pages are made of.
import type { CommentJson, CommentPartJson } from '../typedoc-json.ts';
import type { PageScope } from './slugs.ts';

import { FENCE, TICK } from '../markdown.ts';
import { href, problem } from './slugs.ts';

// A JSX attribute value: the string as a JavaScript literal inside braces, so no character
// of it needs escaping.
export const attr = (v: string): string => '{' + JSON.stringify(v) + '}';
export const oneLine = (s: string): string => s.replace(/[\r\n]+[ \t]*/g, ' ');
export const escapeLinkText = (s: string): string =>
  oneLine(s).replace(new RegExp('[\\\\' + TICK + '*_{}\\[\\]<>]', 'g'), '\\$&');
export const indent = (s: string): string =>
  s
    .split('\n')
    .map((l) => l && '  ' + l)
    .join('\n');

// Inline code that holds any text: the fence is one backtick longer than the longest run
// inside it, and a space pads text that starts or ends with a backtick.
export const codeSpan = (s: string): string => {
  const t = oneLine(s).trim();
  const longest = Math.max(0, ...(t.match(new RegExp(TICK + '+', 'g')) ?? []).map((x) => x.length));
  const ticks = TICK.repeat(longest + 1);
  const pad = t.startsWith(TICK) || t.endsWith(TICK) ? ' ' : '';
  return ticks + pad + t + pad + ticks;
};
export const codeBlock = (code: string): string => FENCE + 'typescript\n' + code + '\n' + FENCE;

// Comment text is Markdown. Outside code, "<" and "{" would start JSX in MDX.
export const mdxSafe = (md: string): string => {
  // Fenced blocks are kept as they are. Between them, the text is split on inline code
  // spans, which may run over a line break inside a paragraph, and only the text outside
  // the spans is escaped. (Splitting line by line would treat the two halves of a span
  // that wraps as prose, and print a backslash inside the code.)
  const fenceRe = new RegExp(
    '^[ \\t]*(' + TICK + '{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?\\n[ \\t]*\\1[ \\t]*$',
    'gm'
  );
  const spanRe = new RegExp(
    '(' + TICK + '+)(?:(?!\\n[ \\t]*\\n)[\\s\\S])+?\\1(?!' + TICK + ')',
    'g'
  );
  const esc = (s: string): string =>
    s
      .replace(/([\\<{}])/g, '\\$1')
      .replace(/^(import|export)(?=\s|$)/gm, (w) => '&#' + w.charCodeAt(0) + ';' + w.slice(1));
  const prose = (text: string): string => {
    let out = '';
    let last = 0;
    for (const m of text.matchAll(spanRe)) {
      out += esc(text.slice(last, m.index)) + m[0];
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  };
  const src = md.replace(/\r\n/g, '\n');
  if ((src.match(new RegExp('^[ \\t]*' + TICK + '{3,}', 'gm')) ?? []).length % 2 !== 0)
    throw new Error('unclosed code fence in a comment: ' + md.slice(0, 80));
  let out = '';
  let last = 0;
  for (const m of src.matchAll(fenceRe)) {
    out += prose(src.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  out += prose(src.slice(last));
  return out.replace(/\n{3,}/g, '\n\n').trim();
};

// Every fenced block in a comment must be one whole example file (the comment includes it
// with {@includeCode}); it gets the file's path as its title, so a reader can find the file
// and the build can compile it. An example that sends and keeps no record is followed by
// the note the context gives for it.
export const titleExamples = ({ scope, md }: { scope: PageScope; md: string }): string => {
  const { exampleByText, exampleNote } = scope.context;
  const re = new RegExp('^' + FENCE + '(\\w*)\\n([\\s\\S]*?)\\n' + FENCE + '[ \\t]*$', 'gm');
  return md.replace(re, (all: string, _lang: string, code: string) => {
    const file = exampleByText.get(code.trim());
    if (!file) {
      problem({
        scope,
        message:
          'a code block in a comment is not a whole file of the examples directory (starts: ' +
          code.trim().slice(0, 60) +
          ')'
      });
      return all;
    }
    const note = exampleNote({ file, code });
    return (
      FENCE +
      'ts examples/' +
      file +
      '\n' +
      code.trim() +
      '\n' +
      FENCE +
      (note === undefined ? '' : '\n\n' + note)
    );
  });
};

const partMarkdown = ({ scope, part }: { scope: PageScope; part: CommentPartJson }): string => {
  if (part.kind !== 'inline-tag') return part.text;
  const { slugById, anchorById } = scope.context;
  const slug =
    typeof part.target === 'number'
      ? (slugById.get(part.target) ?? anchorById.get(part.target))
      : undefined;
  if (slug) return '[' + part.text + '](' + href({ context: scope.context, slug }) + ')';
  if (typeof part.target === 'string') return '[' + part.text + '](' + part.target + ')';
  if (part.tag === '@link' || part.tag === '@linkcode' || part.tag === '@linkplain')
    return TICK + part.text + TICK;
  problem({ scope, message: 'inline tag ' + part.tag + ' was left unresolved: ' + part.text });
  return '';
};

export const parts = ({
  scope,
  content
}: {
  scope: PageScope;
  content: readonly CommentPartJson[];
}): string =>
  titleExamples({
    scope,
    md: mdxSafe(content.map((part) => partMarkdown({ scope, part })).join(''))
  });

// The summary, a deprecation warning, then the examples. Empty when there is no summary.
export const commentMarkdown = ({
  scope,
  comment
}: {
  scope: PageScope;
  comment: CommentJson | undefined;
}): string => {
  if (!comment?.summary.length) return '';
  const out = [parts({ scope, content: comment.summary })];
  const dep = comment.blockTags?.find((t) => t.tag === '@deprecated');
  if (dep)
    out.push(
      '<Warning>Deprecated' +
        (dep.content.length ? ': ' + parts({ scope, content: dep.content }) : '') +
        '</Warning>'
    );
  for (const ex of (comment.blockTags ?? []).filter((t) => t.tag === '@example'))
    out.push(parts({ scope, content: ex.content }));
  return out.filter(Boolean).join('\n\n');
};

// The first sentence of the summary as plain text: the page's description.
export const firstSentence = (comment: CommentJson | undefined): string | undefined => {
  if (!comment?.summary.length) return undefined;
  const t = comment.summary
    .map((p) => p.text)
    .join('')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(new RegExp('[' + TICK + '*_]', 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return undefined;
  return t.split(/(?<=\.)\s/)[0] ?? t;
};
