import type { AddressInfo } from 'node:net';

import { createServer } from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FetchedPage, ServedPagesResult } from '../maticjs/checks/served-pages.ts';

import { makeChecker } from '../maticjs/checks/hash-origin.ts';
import { checkServedPages } from '../maticjs/checks/served-pages.ts';

// A page shaped like the preview's: a header with the title, the content element, a footer.
const page = (body: string): string =>
  '<html><body><header><h1>Page</h1></header><div id="content">' +
  body +
  '</div><footer></footer></body></html>';

// The site the stub server serves, by path.
const site: Readonly<Record<string, string>> = {
  '/one-id-twice': page('<p id="a">first</p><p id="a">second</p>'),
  '/shares-b': page('<p id="b">here</p><p id="c">there</p>'),
  '/also-b': page('<p id="b">again</p>'),
  '/other': page('<h2 id="present">Present</h2>'),
  '/links-missing': page('<a href="/other#missing">to a missing id</a>'),
  '/links-present': page('<a href="/other#present">to an id that is there</a>')
};

let base!: string;
const server = createServer((req, res) => {
  const html = site[req.url ?? ''];
  res.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
  res.end(html ?? '');
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  base = 'http://127.0.0.1:' + (address satisfies AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const check = (slugs: readonly string[]): Promise<ServedPagesResult> =>
  checkServedPages({
    fetchPage: async (slug): Promise<FetchedPage> => {
      const res = await fetch(base + '/' + slug);
      return { status: res.status, html: await res.text() };
    },
    slugs,
    examples: () => undefined,
    inputPages: new Set(),
    acknowledged: [],
    hashOrigin: makeChecker({ methods: new Map() })
  });

const byRule = ({ result, rule }: { result: ServedPagesResult; rule: string }): string[] =>
  result.failures.filter((f) => f.rule === rule).map((f) => f.file);

describe('served pages', () => {
  it('two elements with one id fail the page', async () => {
    // Two other pages share the id "b" once each: ids are counted per page, not per site.
    const result = await check(['one-id-twice', 'shares-b', 'also-b']);
    expect(byRule({ result, rule: 'duplicate-id' })).deep.equal(['one-id-twice']);
  });

  it('a link to an id that is not served fails', async () => {
    const result = await check(['other', 'links-missing', 'links-present']);
    expect(byRule({ result, rule: 'link-target' })).deep.equal(['links-missing']);
    expect(result.failures.find((f) => f.rule === 'link-target'))
      .property('message')
      .include('/other#missing');
  });
});
