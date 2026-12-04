import { describe, expect, it } from 'vitest';

import {
  classDecl,
  comment,
  fn,
  link,
  method,
  moduleDecl,
  page,
  parameter,
  project,
  reference,
  render
} from './typedoc-fixtures.ts';

const MDN = 'https://developer.mozilla.org/docs/Web/API/URL';

const build = (): ReturnType<typeof render> => {
  const approve = method({ name: 'approve' });
  const token = classDecl({ name: 'Token', children: [approve] });
  const user = fn({
    name: 'useToken',
    parameters: [
      parameter({ name: 'token', type: reference({ name: 'Token', target: token.id }) }),
      parameter({ name: 'endpoint', type: reference({ name: 'URL', externalUrl: MDN }) }),
      parameter({ name: 'raw', type: reference({ name: 'Mystery' }) })
    ]
  });
  const sig = user.signatures?.[0];
  if (sig === undefined) throw new Error('fixture has no signature');
  sig.comment = comment(
    'Uses a token.\n\nCall ',
    link({ text: 'approve', target: approve.id }),
    ' first.'
  );
  return render(project([moduleDecl({ name: 'pos', children: [token, user] })]));
};

describe('links', () => {
  it('links a type with a page to /<prefix>/<module>/<kind>/<name>', () => {
    const text = page({ rendered: build(), slug: 'pos/functions/useToken' });
    expect(text).include('typeHref={"/ref/pos/classes/Token"}');
  });

  it('links an inline @link to a member to its page and anchor', () => {
    const text = page({ rendered: build(), slug: 'pos/functions/useToken' });
    expect(text).include('[approve](/ref/pos/classes/Token#approve)');
  });

  it('keeps an external URL', () => {
    const text = page({ rendered: build(), slug: 'pos/functions/useToken' });
    expect(text).include('typeHref={"' + MDN + '"}');
  });

  it('reports a name with no link that is not a standard type', () => {
    // The same problem is found once per place the type is printed.
    expect([...new Set(build().problems)]).deep.equal([
      'pos/functions/useToken: the type name "Mystery" is printed with no link and is not a standard type'
    ]);
  });
});
