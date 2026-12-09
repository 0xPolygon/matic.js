// The sentences the pages say about a whole family of methods (every sender, every prepare
// method, every read), each with the test that holds it against the options table, and the
// sentences the option check reads that are not about which options a method uses.
//
// Its length is the rule table: one entry per family of sentences, each with its test.
import { createSourceFile, isInterfaceDeclaration, ScriptTarget } from 'typescript';

import type { NoOptionsRow, OptionsRow } from './options-by-method.ts';

import { TICK } from '../../lib/markdown.ts';
import { FIELDS, fieldsOf, overwritesValue, sinkKind } from './options-by-method.ts';

// A page of the site as the option check reads it: the snippets it imports expanded, the
// front matter, comments and code blocks removed.
export type OptionPage = {
  // The page path relative to the site, without ".mdx".
  rel: string;
  title: string;
  // The class whose methods the page shows.
  owner: string;
  src: string;
};

// The two Plasma ERC20 pages show the members of one class.
const PAGE_OWNER: Readonly<Record<string, string>> = {
  PlasmaParentERC20: 'PlasmaERC20',
  PlasmaChildERC20: 'PlasmaERC20'
};
export const pageOwner = (title: string): string => PAGE_OWNER[title] ?? title;

// What a family rule tests a sentence against. Only the methods a page shows are in rows and
// noOptions.
export type FamilyTable = {
  rows: readonly OptionsRow[];
  noOptions: readonly NoOptionsRow[];
  rowOf: ReadonlyMap<string, OptionsRow>;
  // Owner.method -> the titles of the pages that show it.
  shown: ReadonlyMap<string, readonly string[]>;
  // The text of a file under src, by its path relative to src.
  readSource: (file: string) => string;
};

export type FamilyRule = {
  pattern: RegExp;
  // The problem, or undefined when the sentence holds.
  test: (input: { sentence: string; page: OptionPage; table: FamilyTable }) => string | undefined;
};

// The TxOptions fields a sentence names in code, as `value` or `options.value`.
export const fieldsNamed = (s: string): Set<string> => {
  const out = new Set<string>();
  for (const m of s.matchAll(
    new RegExp(TICK + '(?:options\\.)?(' + FIELDS.join('|') + ')' + TICK, 'g')
  ))
    if (m[1] !== undefined) out.add(m[1]);
  return out;
};

// Every word a sentence writes in code.
export const listIn = (s: string): string[] =>
  [...s.matchAll(new RegExp(TICK + '(\\w+)' + TICK, 'g'))].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]]
  );

// Every Page.method a sentence writes in code.
const dotted = (s: string): string[] =>
  [...s.matchAll(new RegExp(TICK + '(\\w+\\.\\w+)' + TICK, 'g'))].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]]
  );

// Two lists hold the same items, in any order.
export const same = ([a, b]: readonly [Iterable<string>, Iterable<string>]): boolean =>
  [...a].sort().join(',') === [...b].sort().join(',');

const names = (rs: readonly { name: string }[]): string[] => rs.map((r) => r.name).sort();

const senders = (table: FamilyTable): OptionsRow[] =>
  table.rows.filter((r) => r.sinks.includes('write'));

const preparers = (table: FamilyTable): OptionsRow[] =>
  table.rows.filter((r) => sinkKind(r) === 'prepareWrite');

// "Page.method" as the reader sees it -> the row.
const resolveName = ({
  full,
  table
}: {
  full: string;
  table: FamilyTable;
}): OptionsRow | undefined => {
  const [page, method] = full.split('.');
  if (page === undefined || method === undefined) return undefined;
  const owner = pageOwner(page);
  if (!(table.shown.get(owner + '.' + method) ?? []).includes(page)) return undefined;
  return table.rowOf.get(owner + '.' + method);
};

// The rows of every Page.method a sentence names, or undefined when one is not on that page
// or not in the table.
const namedRows = ({
  sentence,
  table
}: {
  sentence: string;
  table: FamilyTable;
}): OptionsRow[] | undefined => {
  const out: OptionsRow[] = [];
  for (const full of dotted(sentence)) {
    const r = resolveName({ full, table });
    if (!r) return undefined;
    out.push(r);
  }
  return out;
};

// The methods named, and each one's prepare form.
const withPrepareForms = ({
  list,
  table
}: {
  list: readonly string[];
  table: FamilyTable;
}): string[] | undefined => {
  const out: string[] = [];
  for (const full of list) {
    const r = resolveName({ full, table });
    if (!r) return undefined;
    out.push(r.name);
    const p = (r.owner ?? '') + '.prepare' + r.method.charAt(0).toUpperCase() + r.method.slice(1);
    if (!table.rowOf.has(p)) return undefined;
    out.push(p);
  }
  return out;
};

// The member names of an interface in a source file, parsed without type checking.
const interfaceFields = ({
  file,
  name,
  table
}: {
  file: string;
  name: string;
  table: FamilyTable;
}): string[] => {
  const sf = createSourceFile(file, table.readSource(file), ScriptTarget.ES2022, true);
  let out: string[] | undefined;
  sf.forEachChild((n) => {
    if (isInterfaceDeclaration(n) && n.name.text === name)
      out = n.members.map((m) => (m.name === undefined ? '' : m.name.getText(sf)));
  });
  return out ?? [];
};

const NAMED_NOT_FOUND = 'a method named is not on that page or not in the table';

export const FAMILY: readonly FamilyRule[] = [
  {
    pattern:
      /takes one where its signature ends with an .options. parameter|for the methods whose signature ends with .options./,
    test: ({ table }) => {
      const bad = table.rows.filter((r) => !r.last);
      return bad.length
        ? 'options is not the last parameter of ' + names(bad).join(', ')
        : undefined;
    }
  },
  {
    pattern:
      /the methods that send a transaction, the .prepare\.\.\.. methods and most contract reads/,
    test: ({ table }) => {
      const bad = table.noOptions.filter(
        (r) => r.reaches.some((s) => s !== 'read') || /^prepare/.test(r.method)
      );
      return bad.length
        ? 'these methods take no options and send, estimate or prepare: ' + names(bad).join(', ')
        : undefined;
    }
  },
  {
    pattern: /The status methods \(.*\) and .init. take none/,
    test: ({ sentence, table }) => {
      const bad = listIn(sentence).filter(
        (m) =>
          table.rows.some((r) => r.method === m) || !table.noOptions.some((r) => r.method === m)
      );
      return bad.length
        ? 'named as taking no options, and the table shows otherwise or no such method: ' +
            bad.join(', ')
        : undefined;
    }
  },
  // Each method's own options parameter is tested on its own, by the options-parameter rules.
  { pattern: /its own .options. parameter says so/, test: () => undefined },
  {
    pattern:
      /A method that sends a transaction uses every field except .blockTag.|^Writes ignore it\.$/,
    test: ({ table }) => {
      const want = FIELDS.filter((f) => f !== 'blockTag');
      const bad = senders(table).filter(
        (r) => !same([fieldsOf(r), overwritesValue(r) ? want.filter((f) => f !== 'value') : want])
      );
      return bad.length
        ? 'these senders do not use exactly every field except blockTag: ' +
            bad.map((r) => r.name + ' (' + fieldsOf(r).join(',') + ')').join('; ')
        : undefined;
    }
  },
  {
    pattern: /A .prepare\.\.\.. method uses .value. and no other field/,
    test: ({ table }) => {
      const bad = preparers(table).filter((r) =>
        fieldsOf(r).some((f) => f !== 'value' && f !== 'gasLimit')
      );
      return bad.length
        ? 'these prepare methods use more than value: ' +
            bad.map((r) => r.name + ' (' + fieldsOf(r).join(',') + ')').join('; ')
        : undefined;
    }
  },
  {
    pattern:
      /the transaction it returns holds .to., .data. and .value., so .from.,\s+.gasLimit., the fee fields, .nonce. and .chainId. change nothing in it/,
    test: ({ table }) => {
      const f = interfaceFields({ file: 'adapter.ts', name: 'PreparedTx', table });
      if (!same([f, ['to', 'data', 'value']])) return 'PreparedTx has the fields ' + f.join(', ');
      const bad = preparers(table).filter((r) =>
        fieldsOf(r).some((x) =>
          ['from', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId'].includes(x)
        )
      );
      return bad.length
        ? 'these prepare methods use one of those fields: ' + names(bad).join(', ')
        : undefined;
    }
  },
  {
    pattern: /A contract read uses only .blockTag./,
    test: ({ table }) => {
      const bad = table.rows.filter(
        (r) => sinkKind(r) === 'read' && !same([fieldsOf(r), ['blockTag']])
      );
      return bad.length
        ? 'these reads do not use exactly blockTag: ' + names(bad).join(', ')
        : undefined;
    }
  },
  {
    pattern: /builds its message from contract reads, so it uses only .blockTag./,
    test: ({ sentence, table }) => {
      const named = namedRows({ sentence, table });
      if (!named) return NAMED_NOT_FOUND;
      const odd = table.rows.filter(
        (r) => /^prepare/.test(r.method) && sinkKind(r) !== 'prepareWrite'
      );
      if (!same([names(odd), names(named)]))
        return 'the prepare methods that do not prepare a write are ' + names(odd).join(', ');
      const bad = named.filter((r) => !same([fieldsOf(r), ['blockTag']]));
      return bad.length ? 'does not use exactly blockTag: ' + names(bad).join(', ') : undefined;
    }
  },
  {
    pattern: /also check a .gasLimit. you pass/,
    test: ({ sentence, table }) => {
      const named = namedRows({ sentence, table });
      if (!named) return NAMED_NOT_FOUND;
      const all = preparers(table).filter((r) => fieldsOf(r).includes('gasLimit'));
      return same([names(all), names(named)])
        ? undefined
        : 'the prepare methods that read gasLimit are ' + names(all).join(', ');
    }
  },
  {
    pattern: /estimate gas, so they use only .from. and .value./,
    test: ({ sentence, table }) => {
      const named = namedRows({ sentence, table });
      if (!named) return NAMED_NOT_FOUND;
      const all = table.rows.filter((r) => sinkKind(r) === 'estimateGas');
      if (!same([names(all), names(named)]))
        return 'the methods whose options reach only an estimate are ' + names(all).join(', ');
      const bad = named.filter((r) => !same([fieldsOf(r), ['from', 'value']]));
      return bad.length
        ? 'does not use exactly from and value: ' + names(bad).join(', ')
        : undefined;
    }
  },
  {
    pattern:
      /and their .prepare\.\.\.. forms set .value. themselves, so a .value. you pass is dropped/,
    test: ({ sentence, table }) => {
      const named = withPrepareForms({ list: dotted(sentence), table });
      if (!named)
        return 'a method named, or its prepare form, is not on that page or not in the table';
      const all = table.rows.filter(overwritesValue);
      return same([names(all), named])
        ? undefined
        : 'the methods that set value themselves are ' + names(all).join(', ');
    }
  },
  // A call's own chainId takes the place of the client's: every sender must use chainId.
  {
    pattern: /unless the call sets its own .chainId. in its options, which is then checked instead/,
    test: ({ table }) => {
      const bad = senders(table).filter((r) => !fieldsOf(r).includes('chainId'));
      return bad.length ? 'these senders do not use chainId: ' + names(bad).join(', ') : undefined;
    }
  },
  // What the families return.
  {
    pattern:
      /Every .prepare(…|\.\.\.). method returns (a \[.PreparedTx.\]|one)|Every method that sends a transaction returns a \[.TxResult.\]|Every write method returns one/,
    test: ({ sentence, page, table }) => {
      if (/prepare/.test(sentence.split('returns')[0] ?? '')) {
        const other = table.rows.filter(
          (r) => /^prepare/.test(r.method) && !/PreparedTx/.test(r.returns)
        );
        const bad = preparers(table).filter((r) => !/PreparedTx/.test(r.returns));
        if (bad.length)
          return 'these prepare methods do not return a PreparedTx: ' + names(bad).join(', ');
        const text = page.src.replace(/\s+/g, ' ');
        const unnamed = other.filter(
          (r) => !text.includes(TICK + ((r.owner ?? '') + '.' + r.method) + TICK)
        );
        return unnamed.length
          ? 'a prepare method returns something else and the page does not name it as the exception: ' +
              unnamed.map((r) => r.name + ' (' + r.returns + ')').join(', ')
          : undefined;
      }
      const bad = senders(table).filter((r) => !/TxResult/.test(r.returns));
      return bad.length
        ? 'these senders do not return a TxResult: ' + names(bad).join(', ')
        : undefined;
    }
  },
  // Advice to pass a field with a call that sends: every sender must use it.
  {
    pattern:
      /Pass .maxPriorityFeePerGas. in the call's options|or .from. on the call, when the wallet has none|a per-call .from. option\s+takes precedence over it/,
    test: ({ sentence, table }) => {
      const f = [...fieldsNamed(sentence)];
      const bad = senders(table).filter((r) => f.some((x) => !fieldsOf(r).includes(x)));
      return bad.length
        ? 'these senders do not use ' + f.join(',') + ': ' + names(bad).join(', ')
        : undefined;
    }
  }
];

// Sentences the check reads that do not say which options a method uses, each on the page
// whose title matches, with the reason it is not tested.
export type NotAbout = { pattern: RegExp; page: RegExp; reason: string };

export const NOT_ABOUT: readonly NotAbout[] = [
  {
    pattern: /Only these seven keys are read, so an override needs no PoS bridge addresses/,
    page: /^PlasmaAddresses$/,
    reason: 'the addresses override of PlasmaClientConfig, not TxOptions'
  },
  {
    pattern: /Only .owner. and .value. are required/,
    page: /^PreparePermitParams$/,
    reason: 'the value of a permit, a field of PreparePermitParams'
  },
  {
    pattern: /The contract call and any transaction overrides/,
    page: /^Adapter$/,
    reason: 'the WriteRequest an adapter is handed, described on its own page'
  },
  {
    pattern: /You write it yourself as a plain object and leave out what you do not need/,
    page: /^TxOptions$/,
    reason: 'how to write the object'
  },
  {
    pattern:
      /Pass it when the defaults are not what you want|the adapter's account, an estimated gas limit, the fees and the nonce that each field below describes, the latest block/,
    page: /^TxOptions$/,
    reason: 'the defaults; each field below says what its default is'
  },
  {
    pattern: /Which fields a method uses depends on what it does/,
    page: /^TxOptions$/,
    reason: 'introduces the sentences that follow'
  },
  {
    pattern: /^These methods differ:$/,
    page: /^TxOptions$/,
    reason: 'introduces the sentences that follow'
  },
  {
    pattern:
      /^Example, the whole of .examples\/tx-options\.ts.:$|^This example sends its transactions every time it is run|^If a wait ends before the transaction is mined|^do not send it again, and look it up by its hash|^Where a later call takes a transaction hash, pass|shows how to record what was sent/,
    page: /^TxOptions$/,
    reason:
      'the example of the page and the note under it about sending safely, not about which fields a method uses'
  }
];

// The field descriptions of the TxOptions page say what each adapter does when a field is
// omitted. That is adapter behaviour, read by hand against src/adapters; this check does not
// test it. "Writes ignore it" (blockTag) is tested by a family rule.
export const isAdapterBehaviour = ({
  page,
  section
}: {
  page: OptionPage;
  section: string;
}): boolean => page.title === 'TxOptions' && section === 'Fields';
