import { describe, expect, it } from 'vitest';

import { classDecl, group, method, moduleDecl, page, project, render } from './typedoc-fixtures.ts';

describe('the Advanced section', () => {
  it('is one accordion after the sentence that names its members; no other group is', () => {
    const send = method({ name: 'send' });
    const encode = method({ name: 'encodeCall' });
    const cls = classDecl({
      name: 'Bridge',
      children: [send, encode],
      groups: [
        group({ title: 'Send', members: [send] }),
        group({ title: 'Advanced', members: [encode] })
      ]
    });
    const text = page({
      rendered: render(project([moduleDecl({ name: 'pos', children: [cls] })])),
      slug: 'pos/classes/Bridge'
    });
    expect(text.match(/<Accordion /g) ?? []).length(1);
    const sentence = 'Open the group to read them: `encodeCall()`.';
    const open = text.indexOf('<Accordion title="Advanced members">');
    const close = text.indexOf('</Accordion>');
    expect(text.indexOf(sentence)).within(0, open);
    expect(text.indexOf('### encodeCall()')).within(open, close);
    expect(text.indexOf('### send()')).within(0, open);
  });
});
