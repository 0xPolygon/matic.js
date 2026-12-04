// The "find it in a caught error" snippet of each detail page, and the example file that holds
// every one of them. The file is compiled with the other examples, so a snippet a page shows
// is known to compile against the package.

// The snippet of one class: the try/catch a reader copies.
export const findSnippet = (name: string): string[] => [
  'try {',
  '  // the call that can fail',
  '} catch (err) {',
  '  const found = ' + name + '.find(err);',
  '  if (found !== null) {',
  '    console.error(found.message, found.info);',
  '  } else {',
  '    throw err;',
  '  }',
  '}'
];

export type FindExample = { name: string; importPath: string; snippet: readonly string[] };

// One import per import path, then one region per class, in page order. A page includes its
// snippet from this file by the region name.
export const findExamplesFile = ({
  notice,
  examples
}: {
  notice: string;
  examples: readonly FindExample[];
}): string => {
  const byImport = new Map<string, string[]>();
  for (const e of examples)
    byImport.set(e.importPath, [...(byImport.get(e.importPath) ?? []), e.name]);
  const out = [notice, '// The snippet each error detail page shows, one region per class.'];
  for (const [importPath, names] of byImport)
    out.push(
      'import {',
      // Code-unit order, as the default sort gives, independent of the locale.
      ...names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((n) => '  ' + n + ','),
      "} from '" + importPath + "';"
    );
  for (const e of examples)
    out.push('', '// #region ' + e.name, ...e.snippet, '// #endregion ' + e.name);
  return out.join('\n') + '\n';
};
