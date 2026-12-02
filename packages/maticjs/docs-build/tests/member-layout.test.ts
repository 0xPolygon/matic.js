import { describe, expect, it } from 'vitest';

import { planSections } from '../lib/plugin/member-layout.ts';

const members = ['deposit', 'withdraw', 'getBalance', 'getAllowance'].map((name) => ({ name }));

describe('planSections', () => {
  it('throws for a listed member that does not exist', () => {
    expect(() =>
      planSections({
        className: 'Token',
        members,
        sections: { Write: ['deposit', 'withdraw', 'burn'], Read: ['get*'] }
      })
    ).throw('memberLayout: Token has no member burn');
  });

  it('throws for a member in two sections', () => {
    expect(() =>
      planSections({
        className: 'Token',
        members,
        sections: { Write: ['deposit', 'withdraw'], Read: ['get*', 'deposit'] }
      })
    ).throw('memberLayout: Token.deposit is in two sections');
  });

  it('throws for a member in no section', () => {
    expect(() =>
      planSections({
        className: 'Token',
        members,
        sections: { Write: ['deposit'], Read: ['get*'] }
      })
    ).throw('memberLayout: Token members in no section: withdraw');
  });

  it('gives prefix* the members with that prefix that no section names, in source order', () => {
    const planned = planSections({
      className: 'Token',
      members,
      sections: { Write: ['deposit', 'withdraw'], Read: ['get*'], Balance: ['getBalance'] }
    });
    expect(planned.map((s) => [s.title, s.members.map((m) => m.name)])).deep.equal([
      ['Write', ['deposit', 'withdraw']],
      ['Read', ['getAllowance']],
      ['Balance', ['getBalance']]
    ]);
  });
});
