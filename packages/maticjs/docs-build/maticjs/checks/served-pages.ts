// The site as it is served, page by page. The built-page check reads the MDX the build
// writes; this one reads the HTML a running preview of the site sends, so it also sees what
// the docs platform does with the MDX: ids it adds, links it resolves, escapes it prints.
//
// Every page named in docs.json and every error detail page is fetched, and a page fails
// when one of these rules breaks (the rule id is in brackets):
//  1. a code block that shows a file of examples/ differs from that file
//     [block-title, block-differs];
//  2. a code block that is a program (it has a file title or an import) does not compile on
//     its own, exactly as served, against the package source [compile];
//  3. a code block with no file title and no import is not a signature or a JSON sample
//     [not-a-signature, json-sample];
//  4. a page shows a raw documentation tag ("{@" or "@includeCode") [raw-tag];
//  5. a "required" pill is on a property of a type the reader does not build [required-pill];
//  6. the name Hex appears on a page [hex-name];
//  7. a heading or the title names a TypeScript kind (Classes, Interfaces, ...) [kind-heading];
//  8. an "Advanced" section is not inside a collapsed group [advanced-collapsed];
//  9. a type shown in a pill or a signature is a bare object, any, unknown or {} that is not
//     listed, with its reason, in maticjs/checks/acknowledged-types.json, or is cut short
//     [bare-type, type-cut];
// 10. two elements of a page have the same id, so a link to one lands on the other
//     [duplicate-id];
// 11. a backslash stands before { } < or > in the text outside code blocks: an escape that
//     leaked into the rendered text [escape-shown];
// 12. an internal link leads to a page that is not served or to an id that is not on it
//     [link-target];
// 13. a program passes the SDK a transaction hash that the block does not show coming from a
//     receipt, or the text writes such a call with the hash a write returned (the rules of
//     hash-origin.ts) [hash-origin, hash-object-argument, hash-fields-unfollowed,
//     hash-in-prose];
// 14. a page shows an example that sends, waits and keeps no record, without the note of
//     maticjs/send-note.ts and its link [send-note-missing]; or a sentence the built pages
//     may not hold either [stale-sentence, author-note of built-page-rules.ts].
// A page that is not served at all fails with [not-served].
//
// It also lists, without failing, every sentence with a word that often marks history or
// a maintainer's note, for a person to read.
//
// Its length is the rules above: they read the HTML a server sends, which the built-page
// rules do not see, so they cannot share those rules' code.
import type { BlockProgram } from '../../lib/compile-blocks.ts';
import type { Failure } from '../../lib/report.ts';
import type { BuiltPageFacts, BuiltPageRule, BuiltPageView } from './built-page-rules.ts';
import type { HashChecker } from './hash-origin.ts';

import { SEND_NOTE, sendsAndWaits } from '../send-note.ts';
import { builtPageRules } from './built-page-rules.ts';

// HTML entities as the preview writes them. No HTML parser: the pages are the preview's own
// output, and these few patterns are all it uses.
export const decodeEntities = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

// The text of a piece of HTML: tags removed, entities decoded.
export const htmlText = (html: string): string => {
  let text = html;
  for (let previous = ''; previous !== text; ) {
    previous = text;
    text = text.replace(/<[^>]+>/g, '');
  }
  return decodeEntities(text);
};

// What a fetch of one page gave.
export type FetchedPage = { status: number; html: string };

export type AcknowledgedType = { page: string; contains: string };

export type ServedFacts = {
  // Slugs of the pages of the types a reader builds; only their properties may be required.
  inputPages: ReadonlySet<string>;
  acknowledged: readonly AcknowledgedType[];
  hashOrigin: HashChecker;
};

// One served page as the rules read it.
export type ServedPageView = {
  slug: string;
  // The whole HTML document.
  html: string;
  // The HTML of the page's content, from the content element to the pagination or footer.
  content: string;
  // The text of the page header and the content, a line break after each block element.
  pageText: string;
  // The text of the content without its <pre> blocks.
  outsideBlocks: string;
};

export type ServedPageRule = {
  id: string;
  check: (input: { page: ServedPageView; facts: ServedFacts }) => Failure[];
};

// A program shown on the served pages, with every page that shows it.
export type ServedProgram = BlockProgram & { pages: string[] };

export type ServedCounts = {
  pages: number;
  blocks: number;
  exampleBlocks: number;
  otherPrograms: number;
  signatures: number;
  json: number;
  requiredPills: number;
  collapsed: number;
  ids: number;
  links: number;
  notes: number;
  hashArguments: number;
};

export type ServedPagesResult = {
  failures: Failure[];
  // The distinct programs, in the order first shown, each named by the first page that
  // shows it. They are compiled by the caller.
  programs: ServedProgram[];
  // The text of every served page, by slug, for a person to read what was checked.
  texts: Map<string, string>;
  // Sentences for a person to read; not failures.
  notes: string[];
  counts: ServedCounts;
};

const fail = ({
  page,
  rule,
  message
}: {
  page: ServedPageView;
  rule: string;
  message: string;
}): Failure => ({ file: page.slug, rule, message });

const BARE_TYPE = /\b(object|any|unknown)\b|\{\}/g;

// A bare type word in a pill or a signature passes only when acknowledged-types.json lists
// the page and a text that where holds. where is the signature, or the field's name and type.
const bareTypeFailures = ({
  slug,
  type,
  where,
  acknowledged
}: {
  slug: string;
  type: string;
  where: string;
  acknowledged: readonly AcknowledgedType[];
}): Failure[] =>
  (type.match(BARE_TYPE) ?? []).flatMap((word) =>
    acknowledged.some((a) => slug.endsWith(a.page) && where.includes(a.contains))
      ? []
      : [
          {
            file: slug,
            rule: 'bare-type',
            message:
              'bare "' +
              word +
              '" in a type with no acknowledged description: ' +
              where.replace(/\s+/g, ' ').slice(0, 120)
          }
        ]
  );

type Field = { id: string; name: string; type: string; required: boolean };

// The fields the docs platform renders for parameters and properties: name, type pill and
// whether it carries the "required" pill.
const fieldsOf = (content: string): Field[] =>
  [
    ...content.matchAll(
      /<div[^>]*id="([^"]*)"[^>]*>(?:(?!data-component-part="field-content")[\s\S])*?data-component-part="field-name">([^<]*)<([\s\S]*?)data-component-part="field-content"/g
    )
  ].map((m) => {
    const meta = m[3] ?? '';
    const pill = /data-component-part="field-info-pill">([\s\S]*?)<\/div>/.exec(meta);
    return {
      id: m[1] ?? '',
      name: m[2] ?? '',
      type: pill ? htmlText(pill[1] ?? '') : '',
      required: meta.includes('field-required-pill')
    };
  });

// Whether the Advanced section of a page is a collapsed group: undefined when the page has
// none.
const advancedCollapsed = (content: string): boolean | undefined => {
  const adv = /<h2[^>]*id="advanced"/.exec(content);
  if (!adv) return undefined;
  const after = content.slice(adv.index);
  const details = /<details([^>]*)>/.exec(after);
  const nextH3 = after.search(/<h3[\s>]/);
  return !(
    !details ||
    /\sopen(=|\s|$)/.test(details[1] ?? '') ||
    (nextH3 >= 0 && nextH3 < details.index)
  );
};

// Ids the docs platform's components generate for themselves; they repeat by design and no
// link of the pages targets them.
const GENERATED_ID = /^(base-ui-|_R_|radix-)/;

const idCounts = (content: string): Map<string, number> => {
  const ids = new Map<string, number>();
  for (const m of content.matchAll(/\sid="([^"]+)"/g)) {
    const id = m[1] ?? '';
    ids.set(id, (ids.get(id) ?? 0) + 1);
  }
  return ids;
};

// The rules of built-page-rules.ts that read only the text of a page, run on the served text.
const BUILT_RULES_ON_SERVED_TEXT = new Set(['stale-sentence', 'author-note', 'raw-tag']);
const NO_BUILT_FACTS: BuiltPageFacts = {
  hiddenNames: new Set(),
  visibleNames: { reference: new Set(), errors: new Set() },
  longExamplesAllowed: new Set()
};

const builtRuleOnServedText = (rule: BuiltPageRule): ServedPageRule => ({
  id: rule.id,
  check: ({ page }) => {
    const view: BuiltPageView = {
      file: page.slug,
      text: page.pageText,
      prose: page.pageText,
      scanText: page.pageText.replace(/\s+/g, ' '),
      examples: []
    };
    return rule.check({ page: view, facts: NO_BUILT_FACTS });
  }
});

export const servedPageRules: readonly ServedPageRule[] = [
  ...builtPageRules
    .filter((rule) => BUILT_RULES_ON_SERVED_TEXT.has(rule.id))
    .map(builtRuleOnServedText),
  {
    id: 'hex-name',
    check: ({ page }) => {
      const m = /.{0,50}\bHex\b.{0,50}/.exec(page.pageText);
      return m ? [fail({ page, rule: 'hex-name', message: 'the name Hex is shown: ' + m[0] })] : [];
    }
  },
  {
    id: 'kind-heading',
    check: ({ page }) => {
      const failures: Failure[] = [];
      for (const h of page.content.matchAll(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/g)) {
        const heading = htmlText(h[2] ?? '').trim();
        if (
          /\b(Class(es)?|Interfaces?|Type Alias(es)?|Variables?|Enumerations?|Enums?|Namespaces?|Functions?|Constructors?)\b/.test(
            heading
          )
        )
          failures.push(
            fail({
              page,
              rule: 'kind-heading',
              message: 'a heading names a TypeScript kind: ' + heading
            })
          );
      }
      const title = htmlText(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(page.html)?.[1] ?? '');
      if (/\b(Class|Interface|Type alias|Variable|Function)\b/.test(title))
        failures.push(
          fail({
            page,
            rule: 'kind-heading',
            message: 'the title names a TypeScript kind: ' + title
          })
        );
      return failures;
    }
  },
  {
    id: 'duplicate-id',
    check: ({ page }) => {
      const repeated = [...idCounts(page.content)].filter(
        ([id, n]) => n > 1 && !GENERATED_ID.test(id)
      );
      return repeated.length > 0
        ? [
            fail({
              page,
              rule: 'duplicate-id',
              message:
                repeated.length +
                ' ids are used more than once: ' +
                repeated
                  .slice(0, 6)
                  .map(([id, n]) => id + ' x' + n)
                  .join(', ')
            })
          ]
        : [];
    }
  },
  {
    id: 'hash-in-prose',
    check: ({ page, facts }) =>
      facts.hashOrigin.checkProse({
        text: page.outsideBlocks.replace(/\s+/g, ' '),
        file: page.slug
      }).failures
  },
  {
    id: 'escape-shown',
    check: ({ page }) => {
      const leaked = /.{0,40}\\[{}<>].{0,40}/.exec(page.outsideBlocks);
      return leaked
        ? [
            fail({
              page,
              rule: 'escape-shown',
              message: 'a backslash escape is shown in the text: ' + leaked[0].replace(/\s+/g, ' ')
            })
          ]
        : [];
    }
  },
  {
    id: 'bare-type',
    check: ({ page, facts }) =>
      fieldsOf(page.content).flatMap((f) =>
        bareTypeFailures({
          slug: page.slug,
          type: f.type,
          where: f.name + ': ' + f.type,
          acknowledged: facts.acknowledged
        })
      )
  },
  {
    id: 'type-cut',
    check: ({ page }) =>
      fieldsOf(page.content)
        .filter((f) => /…|\.\.\.$/.test(f.type))
        .map((f) =>
          fail({ page, rule: 'type-cut', message: 'the type of ' + f.name + ' is cut: ' + f.type })
        )
  },
  {
    id: 'required-pill',
    check: ({ page, facts }) =>
      fieldsOf(page.content)
        .filter(
          (f) => f.required && f.id.startsWith('property-') && !facts.inputPages.has(page.slug)
        )
        .map((f) =>
          fail({
            page,
            rule: 'required-pill',
            message:
              'property ' + f.name + ' is marked required on a type the reader does not build'
          })
        )
  },
  {
    id: 'advanced-collapsed',
    check: ({ page }) =>
      advancedCollapsed(page.content) === false
        ? [
            fail({
              page,
              rule: 'advanced-collapsed',
              message: 'the Advanced section is not a collapsed group'
            })
          ]
        : []
  }
];

// The first sentence of the send note, which every page shows under such an example.
const SEND_NOTE_FIRST = SEND_NOTE.slice(0, SEND_NOTE.indexOf('. ') + 1);
const SEND_SAFELY_LINK = /href="\/tools\/matic-js\/start\/send-safely"/;

const HISTORY_WORDS =
  /\b(no longer|used to|previously|formerly|legacy|deprecated|as of|new in|was renamed|fixer|reviewer|maintainer|internal(ly)?|TODO|known gap)\b/i;

type Link = { from: string; page: string; anchor: string | undefined };

// The page view of one fetched document, or the reason it holds no page.
const viewOf = ({
  slug,
  html
}: {
  slug: string;
  html: string;
}): { view: ServedPageView } | { problem: string } => {
  const start = html.indexOf('id="content"');
  const end =
    html.indexOf('id="pagination"', start) > 0
      ? html.indexOf('id="pagination"', start)
      : html.indexOf('<footer', start);
  if (start < 0 || end < 0 || !/<h1[\s>]/.test(html))
    return { problem: 'no page content was served' };
  const open = html.lastIndexOf('<div', start);
  const header = html.slice(html.lastIndexOf('<header', start), open);
  const content = html.slice(open, html.lastIndexOf('<', end));
  const pageText =
    htmlText(header) +
    '\n' +
    htmlText(content.replace(/<\/(p|div|h\d|li|tr|pre|span data-as="p")>/g, '$&\n'));
  const outsideBlocks = htmlText(content.replace(/<pre[\s\S]*?<\/pre>/g, ''));
  return { view: { slug, html, content, pageText, outsideBlocks } };
};

// Fetches every page through fetchPage and checks it. examples reads a file below examples/
// and gives undefined when there is none. rules defaults to every page rule; the code-block,
// link and program rules always run.
export const checkServedPages = async ({
  fetchPage,
  slugs,
  examples,
  inputPages,
  acknowledged,
  hashOrigin,
  rules = servedPageRules
}: {
  fetchPage: (slug: string) => Promise<FetchedPage>;
  slugs: readonly string[];
  examples: (file: string) => string | undefined;
  inputPages: ReadonlySet<string>;
  acknowledged: readonly AcknowledgedType[];
  hashOrigin: HashChecker;
  rules?: readonly ServedPageRule[];
}): Promise<ServedPagesResult> => {
  const facts: ServedFacts = { inputPages, acknowledged, hashOrigin };
  const failures: Failure[] = [];
  const programs = new Map<string, ServedProgram>();
  const texts = new Map<string, string>();
  const notes: string[] = [];
  const idsByPage = new Map<string, Set<string>>();
  const links: Link[] = [];
  const counts: ServedCounts = {
    pages: 0,
    blocks: 0,
    exampleBlocks: 0,
    otherPrograms: 0,
    signatures: 0,
    json: 0,
    requiredPills: 0,
    collapsed: 0,
    ids: 0,
    links: 0,
    notes: 0,
    hashArguments: 0
  };
  const addProgram = ({ code, slug, title }: { code: string; slug: string; title?: string }) => {
    const p = programs.get(code) ?? { code, page: slug, title, pages: [] };
    p.pages.push(slug);
    programs.set(code, p);
  };

  for (const slug of slugs) {
    const fetched = await fetchPage(slug);
    if (fetched.status !== 200) {
      failures.push({ file: slug, rule: 'not-served', message: 'HTTP ' + fetched.status });
      continue;
    }
    const parsed = viewOf({ slug, html: fetched.html });
    if ('problem' in parsed) {
      failures.push({ file: slug, rule: 'not-served', message: parsed.problem });
      continue;
    }
    const page = parsed.view;
    const { content, pageText } = page;
    counts.pages += 1;
    texts.set(slug, pageText);

    // Code blocks. A block shown twice on one page (a tab group, say) is read once.
    const seen = new Set<string>();
    for (const m of content.matchAll(
      /<div class="code-block[^>]*?language="([^"]*)"[^>]*>([\s\S]*?)<\/pre>/g
    )) {
      const language = m[1] ?? '';
      const body = m[2] ?? '';
      const title = /code-block-header-filename"[^>]*><span[^>]*title="([^"]*)"/.exec(body)?.[1];
      const pre = body.slice(body.indexOf('<pre'));
      const code = htmlText(pre.slice(pre.indexOf('>') + 1)).replace(/\s+$/, '');
      const key = (title ?? '') + '\n' + code;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.blocks += 1;
      if (title !== undefined) {
        const file = /^examples\/(.+\.ts)$/.exec(title)?.[1];
        if (file === undefined) {
          failures.push({
            file: slug,
            rule: 'block-title',
            message: 'a code block has the title "' + title + '", which is not a file of examples/'
          });
          continue;
        }
        const example = examples(file);
        if (example === undefined) {
          failures.push({
            file: slug,
            rule: 'block-title',
            message: 'the block titled ' + title + ' names a file that does not exist'
          });
          continue;
        }
        if (example.trim() !== code.trim())
          failures.push({
            file: slug,
            rule: 'block-differs',
            message: 'the block titled ' + title + ' differs from the file'
          });
        counts.exampleBlocks += 1;
        if (sendsAndWaits({ file, text: code })) {
          counts.notes += 1;
          if (
            !pageText.replace(/\s+/g, ' ').includes(SEND_NOTE_FIRST) ||
            !SEND_SAFELY_LINK.test(content)
          )
            failures.push({
              file: slug,
              rule: 'send-note-missing',
              message:
                'the block titled ' +
                title +
                ' sends and keeps no record, and the page does not show the note with its link to Send safely'
            });
        }
        addProgram({ code, slug, title });
      } else if (language === 'json') {
        counts.json += 1;
        try {
          JSON.parse(code);
        } catch (err) {
          failures.push({
            file: slug,
            rule: 'json-sample',
            message:
              'a JSON sample does not parse: ' + (err instanceof Error ? err.message : String(err))
          });
        }
      } else if (/^import\s/m.test(code)) {
        counts.otherPrograms += 1;
        addProgram({ code, slug });
      } else {
        counts.signatures += 1;
        if (/\b(await|const|let|import)\b/.test(code))
          failures.push({
            file: slug,
            rule: 'not-a-signature',
            message: 'a code block with no file title is not a signature: ' + code.slice(0, 70)
          });
        failures.push(...bareTypeFailures({ slug, type: code, where: code, acknowledged }));
      }
    }

    for (const rule of rules) failures.push(...rule.check({ page, facts }));

    // Ids and internal links; the links are checked once every page is loaded.
    const ids = idCounts(content);
    idsByPage.set('/' + slug, new Set(ids.keys()));
    counts.ids += ids.size;
    for (const m of content.matchAll(/<a[^>]*\shref="([^"]+)"/g)) {
      const href = decodeEntities(m[1] ?? '');
      if (href.startsWith('#')) links.push({ from: slug, page: '/' + slug, anchor: href.slice(1) });
      else if (href.startsWith('/')) {
        const [target = '', anchor] = href.split('#');
        links.push({ from: slug, page: target.replace(/\/$/, ''), anchor });
      }
    }

    counts.requiredPills += fieldsOf(content).filter((f) => f.required).length;
    if (advancedCollapsed(content) === true) counts.collapsed += 1;

    if (
      /…/.test(
        htmlText(content.replace(/<pre[\s\S]*?<\/pre>/g, ''))
          .replace(/prepare…/g, '')
          .replace(/0x[0-9a-f]+…/g, '')
      )
    )
      notes.push(slug + ': an ellipsis character is shown outside code');
    for (const s of pageText.split(/(?<=[.:])\s+/))
      if (HISTORY_WORDS.test(s)) notes.push(slug + ': ' + s.replace(/\s+/g, ' ').slice(0, 200));
  }

  counts.links = links.length;
  for (const link of links) {
    const ids = idsByPage.get(link.page);
    if (!ids)
      failures.push({
        file: link.from,
        rule: 'link-target',
        message: 'a link leads to a page that is not served: ' + link.page
      });
    else if (link.anchor && !ids.has(decodeURIComponent(link.anchor)))
      failures.push({
        file: link.from,
        rule: 'link-target',
        message: 'a link leads to an id that is not on its page: ' + link.page + '#' + link.anchor
      });
  }

  for (const p of programs.values()) {
    const followed = hashOrigin.checkProgram({
      code: p.code,
      file: p.page,
      block: p.title ?? 'untitled block'
    });
    counts.hashArguments += followed.calls;
    failures.push(...followed.failures);
  }

  return { failures, programs: [...programs.values()], texts, notes, counts };
};

// The slugs of the pages docs.json lists, in the order of its navigation: every string
// under the groups of every tab, at any depth of "pages".
export const navigationSlugs = (groups: readonly unknown[]): string[] => {
  const slugs: string[] = [];
  const collect = (n: unknown): void => {
    if (typeof n === 'string') slugs.push(n);
    else if (Array.isArray(n)) for (const item of n) collect(item);
    else if (n !== null && typeof n === 'object' && 'pages' in n && Array.isArray(n.pages))
      collect(n.pages);
  };
  collect(groups);
  return slugs;
};
