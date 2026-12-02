// The error catalog tables and one detail page per error class that has typed info fields or
// more to say than its catalog row, from the TypeDoc JSON of every export.
//
// Which classes get a page: a condition error when its info type has fields or its comment has
// an "It is raised" paragraph or any other paragraph beyond the labelled ones; an operation
// error only when it has a paragraph beyond the labelled ones. Every other class links to its
// row of the catalog.
//
// Besides the pages, the result holds the URL of every error class (the reference build links
// mentions of an error class through it) and the example file of the "find it in a caught
// error" snippets.
import type { Failure } from '../report.ts';
import type { DeclarationJson, ProjectJson } from '../typedoc-json.ts';
import type { ErrorClass, ErrorPagesSite } from './catalog.ts';
import type { Links } from './comment-paragraphs.ts';
import type { FindExample } from './find-examples.ts';

import { KIND, reflectionsById } from '../typedoc-json.ts';
import { catalogFiles, functionsFile } from './catalog.ts';
import { partsText, proseWith, readClassComment } from './comment-paragraphs.ts';
import { detailPage } from './detail-page.ts';
import { findExamplesFile, findSnippet } from './find-examples.ts';

export type ErrorPages = {
  // Page text by path relative to the site root.
  files: Map<string, string>;
  // The URL of every error class, by class name, in name order.
  links: Record<string, string>;
  // The text of the example file of the snippets.
  examples: string;
  counts: { operation: number; condition: number; detailPages: number; withoutPage: number };
};

export type ErrorPagesResult = ({ ok: true } & ErrorPages) | { ok: false; failures: Failure[] };

// The directory of a reference page by the kind of its symbol.
const PAGE_DIRS: ReadonlyMap<number, string> = new Map([
  [KIND.class, 'classes'],
  [KIND.interface, 'interfaces'],
  [KIND.function, 'functions'],
  [KIND.typeAlias, 'types'],
  [KIND.variable, 'variables']
]);

// The slug of a module or symbol in a reference URL; the reference renderer names its pages
// the same way.
const slugify = (s: string): string =>
  s.replace(/[^a-zA-Z0-9-_.]+/g, '-').replace(/^-+|-+$/g, '') || 'item';

// The URL of the reference page of every symbol that has one, by name. A symbol exported from
// several modules has its page under the first, the module that declares it.
const referencePages = ({
  project,
  site
}: {
  project: ProjectJson;
  site: ErrorPagesSite;
}): Map<string, string> => {
  const pageOf = new Map<string, string>();
  for (const module of project.children ?? []) {
    const excluded = new Set(
      (module.groups ?? []).flatMap((group) =>
        (group.categories ?? [])
          .filter((category) => site.EXCLUDED_CATEGORIES.has(category.title))
          .flatMap((category) => category.children ?? [])
      )
    );
    for (const child of module.children ?? []) {
      const dir = PAGE_DIRS.get(child.kind);
      if (dir !== undefined && !excluded.has(child.id) && !pageOf.has(child.name))
        pageOf.set(
          child.name,
          site.REFERENCE_URL + '/' + slugify(module.name) + '/' + dir + '/' + slugify(child.name)
        );
    }
  }
  return pageOf;
};

// Every error class of the project, read from its comment and its info type.
const readErrorClasses = ({
  project,
  site,
  links,
  sourceOf
}: {
  project: ProjectJson;
  site: ErrorPagesSite;
  links: Links;
  sourceOf: (reflection: DeclarationJson) => string;
}): { errors: ErrorClass[]; failures: Failure[] } => {
  const errors: ErrorClass[] = [];
  const failures: Failure[] = [];
  for (const module of project.children ?? []) {
    const children = new Map((module.children ?? []).map((c) => [c.id, c]));
    for (const group of module.groups ?? [])
      for (const category of group.categories ?? []) {
        const family = site.ERROR_FAMILIES[category.title];
        if (family === undefined) continue;
        for (const id of category.children ?? []) {
          const c = children.get(id);
          // A class exported from a second module is a reference there, not a class.
          if (c === undefined || c.kind !== KIND.class) continue;
          const comment = readClassComment(partsText({ parts: c.comment?.summary, links }));
          const { meaning, whatToDo } = comment;
          if (!meaning || !whatToDo) {
            failures.push({
              file: sourceOf(c),
              rule: 'class-comment',
              message:
                c.name + ': the class comment needs a first sentence and a "What to do:" paragraph'
            });
            continue;
          }
          const property = (name: string): DeclarationJson | undefined =>
            (c.children ?? []).find((x) => x.name === name && x.kind === KIND.property);
          const infoRef = property('info')?.type;
          const infoDecl =
            infoRef?.type === 'reference' && typeof infoRef.target === 'number'
              ? links.byId.get(infoRef.target)
              : undefined;
          const infoFields =
            infoDecl?.variant === 'declaration'
              ? ((infoDecl.type?.type === 'reflection'
                  ? infoDecl.type.declaration.children
                  : undefined) ??
                infoDecl.children ??
                [])
              : [];
          const fields = family === 'condition' ? infoFields : [];
          const typeProperty = property('type')?.type;
          errors.push({
            name: c.name,
            module: module.name,
            source: sourceOf(c),
            family,
            meaning,
            whatToDo,
            cause: comment.cause,
            raisedBy: comment.raisedBy,
            more: comment.more,
            fields,
            typeField: typeProperty?.type === 'literal' ? typeProperty.value : undefined,
            hasPage:
              comment.more.length > 0 ||
              (family === 'condition' && (fields.length > 0 || comment.raisedBy !== undefined))
          });
        }
      }
  }
  return { errors, failures };
};

export const generateErrorPages = ({
  project,
  site,
  sourceDir
}: {
  project: ProjectJson;
  site: ErrorPagesSite;
  // The directory TypeDoc's source file names are relative to, as a failure names it.
  sourceDir: string;
}): ErrorPagesResult => {
  const links: Links = {
    byId: reflectionsById(project),
    pageOf: referencePages({ project, site })
  };
  const sourceOf = (reflection: DeclarationJson): string => {
    const fileName = reflection.sources?.[0]?.fileName;
    return fileName === undefined ? sourceDir : sourceDir + '/' + fileName;
  };

  const read = readErrorClasses({ project, site, links, sourceOf });
  if (read.failures.length > 0) return { ok: false, failures: read.failures };
  const { errors } = read;
  if (errors.length === 0)
    return {
      ok: false,
      failures: [
        {
          file: sourceDir,
          rule: 'error-classes',
          message:
            'no error classes found: are the @category tags still ' +
            Object.keys(site.ERROR_FAMILIES)
              .map((title) => '"' + title + '"')
              .join(' / ') +
            '?'
        }
      ]
    };

  const urlOf = new Map(
    errors.map((e) => [
      e.name,
      e.hasPage
        ? '/' + site.ERROR_PAGES_DIR + '/' + e.name
        : site.ERROR_CATALOG_URL + '#' + e.family + '-errors'
    ])
  );
  const prose = proseWith(urlOf);

  const catalog = catalogFiles({ errors, site, prose });
  const functions = functionsFile({ site, links, sourceOf });
  const failures = [...catalog.failures, ...functions.failures];
  const files = new Map([...catalog.files, ...functions.files]);

  const examples: FindExample[] = [];
  for (const error of errors.filter((e) => e.hasPage)) {
    const importPath =
      site.IMPORT_PATH[error.module] ?? site.IMPORT_PATH[site.MAIN_MODULE] ?? error.module;
    const snippet = findSnippet(error.name);
    examples.push({ name: error.name, importPath, snippet });
    const page = detailPage({ error, importPath, snippet, site, links, prose });
    failures.push(...page.failures);
    files.set(site.ERROR_PAGES_DIR + '/' + error.name + '.mdx', page.text);
  }
  if (failures.length > 0) return { ok: false, failures };

  // Class names are words, so code-unit order is the order of the names themselves.
  const sortedLinks = [...urlOf].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    ok: true,
    files,
    links: Object.fromEntries(sortedLinks),
    examples: findExamplesFile({ notice: site.ERROR_EXAMPLES_NOTICE, examples }),
    counts: {
      operation: errors.filter((e) => e.family === 'operation').length,
      condition: errors.filter((e) => e.family === 'condition').length,
      detailPages: errors.filter((e) => e.hasPage).length,
      withoutPage: errors.filter((e) => !e.hasPage).length
    }
  };
};
