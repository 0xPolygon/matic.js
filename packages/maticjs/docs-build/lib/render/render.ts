// Renders the API reference pages as MDX from the TypeDoc JSON, and the sidebar groups of
// those pages.
//
// Why the pages are rendered here and not by the docs platform's own TypeDoc import: that
// import cannot collapse a section, cuts a type at 80 characters, prints "required" beside
// every property (including ones a reader only reads), and drops type parameters from
// signature lines. A page rendered here is plain MDX, so it renders the same way in a local
// preview and in a hosted build.
//
// What it decides:
// - A section titled "Advanced" is one collapsed <Accordion>.
// - "required" is printed only on a property of a type the reader builds: a type that is
//   the type of a parameter somewhere, or of a property of such a type.
// - A type is never cut. A long type moves from the pill to a "Type:" line.
// - A type it cannot print is a problem, so nothing is printed "unknown".
// - A code block in a comment must be one whole example file (the comment includes it with
//   {@includeCode}). The block is titled with the file's path. A block that is not a whole
//   example file is a problem.
//
// It reads and writes no file: the caller passes the project and the example files in, and
// writes the pages it gets back. Any problem must fail the build.
import path from 'node:path';

import type { ProjectJson } from '../typedoc-json.ts';
import type { ModuleGroup } from './sidebar.ts';
import type { RenderContext } from './slugs.ts';

import { inputTypesOf } from './input-types.ts';
import { renderPage } from './page.ts';
import { sidebarNavigation } from './sidebar.ts';
import { indexPages, memberAnchors } from './slugs.ts';

export type RenderedReference = {
  // Path relative to the site root, such as "<slugPrefix>/pos/classes/ERC20.mdx" -> page text.
  pages: Map<string, string>;
  navigation: ModuleGroup[];
  // The site paths of the pages of the types a reader builds, sorted.
  inputTypePages: string[];
  // In the order found; the same problem can be found more than once.
  problems: string[];
};

export const renderReference = ({
  project,
  examples,
  slugPrefix,
  exampleNote,
  generatedNotice
}: {
  project: ProjectJson;
  // Example file, relative to the examples directory with "/" separators -> its text.
  examples: ReadonlyMap<string, string>;
  // Where the pages go in the site, such as "tools/matic-js/reference".
  slugPrefix: string;
  // The text printed after an example block, or undefined for none.
  exampleNote: (example: { file: string; code: string }) => string | undefined;
  // The line under the front matter of every page.
  generatedNotice: string;
}): RenderedReference => {
  const { modules, slugById, nodeById } = indexPages(project);
  const exampleByText = new Map<string, string>();
  for (const [file, text] of examples) exampleByText.set(text.trim(), file);
  const context: RenderContext = {
    slugPrefix,
    modules,
    slugById,
    anchorById: memberAnchors({ slugById, nodeById }),
    nodeById,
    inputTypes: inputTypesOf({ modules, nodeById }),
    exampleByText,
    exampleNote,
    usedIds: new Set(),
    problems: []
  };
  const pages = new Map<string, string>();
  for (const [id, node] of nodeById) {
    const slug = String(slugById.get(id));
    pages.set(
      path.posix.join(slugPrefix, slug) + '.mdx',
      renderPage({
        scope: { context, pageSlug: slug, typeParameters: undefined },
        node,
        generatedNotice
      })
    );
  }
  const navigation = sidebarNavigation({ modules, slugById, slugPrefix });
  const inputTypePages = [...context.inputTypes]
    .map((id) => path.posix.join(slugPrefix, String(slugById.get(id))))
    .sort();
  return { pages, navigation, inputTypePages, problems: context.problems };
};
