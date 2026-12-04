// Link names written as inline code. The option linkCodeNames names a JSON file that maps a
// symbol name to a URL (the error classes, whose pages the error-page step writes and which
// are not part of this build). Wherever a comment has that name in backticks, the code span
// becomes a link to the URL. The first sentence of a summary is left alone, because
// renderers use it as plain-text page description.
import type { Application, CommentDisplayPart } from 'typedoc';

import { Converter, DeclarationReflection } from 'typedoc';
import { z } from 'zod';

import { readJson } from '../files.ts';

const linkMapSchema = z.record(z.string(), z.string());

const linkParts = ({
  parts,
  skipFirstSentence,
  urls
}: {
  parts: CommentDisplayPart[];
  skipFirstSentence: boolean;
  urls: ReadonlyMap<string, string>;
}): CommentDisplayPart[] => {
  let inFirstSentence = skipFirstSentence;
  return parts.map((part): CommentDisplayPart => {
    if (inFirstSentence) {
      if (part.kind === 'text' && /\.(\s|$)/.test(part.text)) inFirstSentence = false;
      return part;
    }
    const name = part.kind === 'code' ? /^`(\w+)`$/.exec(part.text)?.[1] : undefined;
    const url = name === undefined ? undefined : urls.get(name);
    return name !== undefined && url
      ? { kind: 'inline-tag', tag: '@link', text: name, target: url }
      : part;
  });
};

export const registerCodeNameLinks = (app: Application): void => {
  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const file = app.options.getValue('linkCodeNames');
    if (!file) return;
    const urls = new Map(Object.entries(readJson({ file, schema: linkMapSchema })));
    for (const reflection of Object.values(context.project.reflections)) {
      const signatures =
        reflection instanceof DeclarationReflection ? (reflection.signatures ?? []) : [];
      for (const comment of [reflection.comment, ...signatures.map((sig) => sig.comment)]) {
        if (!comment) continue;
        comment.summary = linkParts({ parts: comment.summary, skipFirstSentence: true, urls });
        for (const tag of comment.blockTags)
          tag.content = linkParts({ parts: tag.content, skipFirstSentence: false, urls });
      }
    }
  });
};
