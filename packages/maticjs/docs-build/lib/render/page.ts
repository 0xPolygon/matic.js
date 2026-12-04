// One reference page: front matter, the generated-file notice, then the body.
import type { DeclarationJson } from '../typedoc-json.ts';
import type { PageScope } from './slugs.ts';

import { TICK } from '../markdown.ts';
import { KIND } from '../typedoc-json.ts';
import { aliasCode, classLike, signatures, variable } from './members.ts';
import { codeBlock, commentMarkdown, firstSentence } from './prose.ts';
import { problem } from './slugs.ts';

// Text as a reader sees it, for comparing the description with the first paragraph.
const plain = (s: string): string =>
  s
    .replace(/!?\[([^\][\n]*)\]\([^()\n]*\)/g, '$1')
    .replace(new RegExp('[' + TICK + '*_\\\\]', 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();

export const renderPage = ({
  scope,
  node,
  generatedNotice
}: {
  scope: PageScope;
  node: DeclarationJson;
  generatedNotice: string;
}): string => {
  const out: string[] = [];
  let description: string | undefined;
  if (node.kind === KIND.function) {
    description = firstSentence(node.signatures?.[0]?.comment);
    out.push(...signatures({ scope, node, level: 2 }));
  } else {
    description = firstSentence(node.comment);
    const c = commentMarkdown({ scope, comment: node.comment });
    if (!c) problem({ scope, message: 'no description' });
    out.push(c);
    if (node.kind === KIND.class || node.kind === KIND.interface)
      out.push(...classLike({ scope, node }));
    else if (node.kind === KIND.typeAlias)
      out.push('## Shape', codeBlock(aliasCode({ scope, node })));
    else if (node.kind === KIND.variable) out.push(...variable({ scope, node }));
  }
  let content = out.filter(Boolean).join('\n\n');
  // The description is printed under the title; do not repeat it as the first paragraph.
  if (description) {
    const [first = '', ...rest] = content.split('\n\n');
    if (plain(first) !== plain(description))
      problem({
        scope,
        message:
          'the summary must be one sentence in a paragraph of its own (got: ' +
          plain(first).slice(0, 90) +
          ')'
      });
    content = rest.join('\n\n');
  }
  const fm = [
    'title: ' + JSON.stringify(node.name),
    ...(description ? ['description: ' + JSON.stringify(description)] : [])
  ];
  return '---\n' + fm.join('\n') + '\n---\n\n' + generatedNotice + '\n\n' + content + '\n';
};
