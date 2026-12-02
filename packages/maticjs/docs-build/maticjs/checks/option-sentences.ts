// Every sentence a reader can see that says which TxOptions fields a method, or a family of
// methods, uses is compared with what the code does with its options.
//
// 1. The table (options-by-method.ts): for every method the pages show, whether it takes
//    options, which ContractCaller entry points its options reach (write, estimateGas,
//    prepareWrite, read), which fields are therefore used, and which it sets itself. A method
//    whose options go somewhere the analysis cannot follow fails the build.
// 2. Every options parameter on every page (the ResponseField named "options" of a method):
//      - "only A and B are used" / "none is used" must equal the fields the table gives;
//      - a method that does not send must carry such a statement;
//      - every field the text names must be one the method uses, unless the sentence says
//        it is ignored, dropped, or set by the method;
//      - a method that sets value itself must say so, and no other may.
// 3. Every other sentence on every page that speaks of options, overrides or a TxOptions
//    field together with a word of use (use, ignore, take, every, all, only, never, always,
//    any, none), and every sentence of the TxOptions introduction:
//      (also every sentence that says what every prepare method or every sender returns)
//      - a family rule (option-families.ts) reads it and tests it against the whole table; or
//      - inside a method's section, the fields it names must be fields that method uses
//        (or the method the sentence links to); or
//      - it is on the list of sentences that are not about which options a method uses,
//        each with its reason.
//    A sentence none of these covers fails the build.
//
// Its length is the rules of parts 2 and 3: the phrasings the pages use, each with its test.
import type { Failure } from '../../lib/report.ts';
import type { FamilyTable, OptionPage } from './option-families.ts';
import type { NoOptionsRow, OptionsRow } from './options-by-method.ts';

import {
  expandSnippetImports,
  optionCheckSentences,
  TICK,
  withoutFencedBlocks,
  withoutFrontMatterAndComments
} from '../../lib/markdown.ts';
import {
  FAMILY,
  fieldsNamed,
  isAdapterBehaviour,
  listIn,
  NOT_ABOUT,
  pageOwner,
  same
} from './option-families.ts';
import { FIELDS, fieldsOf, overwritesValue } from './options-by-method.ts';

// A page as the check reads it. rel is the page path relative to the site's tools directory,
// with ".mdx"; a page with no title is known by it.
// readSnippet gives the text of a snippet by its site path ("/snippets/…").
export const readOptionPage = ({
  rel,
  text,
  readSnippet
}: {
  rel: string;
  text: string;
  readSnippet: (sitePath: string) => string;
}): OptionPage => {
  const title = /^title: "(.*)"$/m.exec(text)?.[1] ?? rel;
  const src = withoutFencedBlocks(
    withoutFrontMatterAndComments(expandSnippetImports({ text, readSnippet }))
  );
  return { rel: 'tools/' + rel.replace(/\.mdx$/, ''), title, owner: pageOwner(title), src };
};

export type OptionSentenceCounts = {
  optionsParams: number;
  family: number;
  inSection: number;
  notAbout: number;
  adapter: number;
};

export type OptionSentencesResult = {
  failures: Failure[];
  // The rows of the methods the pages show: the table a person reads.
  rows: OptionsRow[];
  noOptions: NoOptionsRow[];
  counts: OptionSentenceCounts;
  // Each sentence passed as not about option use, with its page and reason.
  notAboutSeen: string[];
};

// The words that stand for a field in prose.
const WORDS: readonly (readonly [RegExp, string])[] = [
  [/\bsender\b/, 'from'],
  [/\bgas limit\b/, 'gasLimit'],
  [/\bfees?\b(?! fields)/, 'maxFeePerGas'],
  [/\bfee fields\b/, 'maxFeePerGas'],
  [/\bnonce\b/, 'nonce']
];

// A sentence that names a field to say it is not used.
const NEGATIVE =
  /ignored|\bdropped\b|change nothing|has no |is always set to|is not part of|no effect|\bunset\b|is refused|you pass no|\bwithout\b/i;

const TOPIC = new RegExp(
  'TxOptions|\\boptions\\b|\\boverrides?\\b|method returns|transaction returns|' +
    TICK +
    '(?:options\\.)?(?:' +
    FIELDS.join('|') +
    ')' +
    TICK
);
const USEWORD =
  /\b(uses?|used|using|ignores?|ignored|takes?|every|all|only|never|always|any|none|no effect|applies|apply)\b/i;

// rows and noOptions: the whole table of the source. pages: every page under the site's
// tools directory. readSource: the text of a file under src, by its path relative to src.
export const checkOptionSentences = ({
  rows: allRows,
  noOptions: allNoOptions,
  pages,
  readSource
}: {
  rows: readonly OptionsRow[];
  noOptions: readonly NoOptionsRow[];
  pages: readonly OptionPage[];
  readSource: (file: string) => string;
}): OptionSentencesResult => {
  const failures: Failure[] = [];
  // place: where on the page, such as "deposit() › options".
  const fail = ({
    file,
    place,
    rule,
    message,
    sentence
  }: {
    file: string;
    place: string;
    rule: string;
    message: string;
    sentence?: string;
  }): void => {
    failures.push({
      file,
      rule,
      message:
        (place ? place + ': ' : '') +
        message +
        (sentence ? ' :: "' + sentence.trim().slice(0, 220) + '"' : '')
    });
  };

  // Owner.method -> the titles of the pages that show it, and the first such page.
  const shown = new Map<string, string[]>();
  const shownOn = new Map<string, string>();
  for (const p of pages)
    for (const m of p.src.matchAll(/^### (\w+)\(\)\s*$/gm)) {
      const key = p.owner + '.' + (m[1] ?? '');
      shown.set(key, [...(shown.get(key) ?? []), p.title]);
      if (!shownOn.has(key)) shownOn.set(key, p.rel);
    }
  const rows = allRows.filter((r) => shown.has(r.name));
  const noOptions = allNoOptions.filter((r) => shown.has(r.name));
  const rowOf = new Map(rows.map((r) => [r.name, r]));
  const known = new Set([...rows, ...noOptions].map((r) => r.name));
  for (const name of shown.keys())
    if (
      !known.has(name) &&
      [...allRows, ...allNoOptions].some((r) => r.owner === name.split('.')[0])
    )
      fail({
        file: shownOn.get(name) ?? '',
        place: '',
        rule: 'options-method-missing',
        message: 'the page shows ' + name + '(), which the table does not hold'
      });
  for (const r of rows)
    if (r.unknown.length > 0)
      fail({
        file: 'src/' + r.file,
        place: r.name,
        rule: 'options-unfollowed',
        message:
          'its options are handed to a call the analysis cannot follow: ' + r.unknown.join(', ')
      });

  const table: FamilyTable = { rows, noOptions, rowOf, shown, readSource };

  // The fields a sentence names must be fields the method uses. withWords: also the words
  // that stand for a field in prose.
  const checkNamedFields = ({
    file,
    place,
    sentence,
    row,
    withWords
  }: {
    file: string;
    place: string;
    sentence: string;
    row: OptionsRow;
    withWords: boolean;
  }): void => {
    const used = new Set(fieldsOf(row));
    const named = fieldsNamed(sentence);
    if (withWords)
      for (const [re, f] of WORDS)
        if (re.test(sentence.replace(new RegExp(TICK + '[^' + TICK + ']*' + TICK, 'g'), '')))
          named.add(f);
    for (const f of named)
      if (!used.has(f) && !NEGATIVE.test(sentence))
        fail({
          file,
          place,
          rule: 'options-field-unused',
          message:
            'names ' +
            f +
            ', which ' +
            row.name +
            ' does not use (it uses ' +
            ([...used].join(', ') || 'none') +
            ')',
          sentence
        });
  };

  // The text of one method's options parameter.
  const checkOptionsText = ({
    file,
    place,
    text,
    row
  }: {
    file: string;
    place: string;
    text: string;
    row: OptionsRow;
  }): void => {
    const used = fieldsOf(row);
    let claimed = false;
    for (const m of text.matchAll(
      new RegExp('only ((?:' + TICK + '\\w+' + TICK + '(?:, | and )?)+) (?:is|are) used', 'g')
    )) {
      claimed = true;
      const said = listIn(m[1] ?? '')
        .sort()
        .join(',');
      if (said !== [...used].sort().join(','))
        fail({
          file,
          place,
          rule: 'options-only-used',
          message:
            'says only ' + said + ' is used; ' + row.name + ' uses ' + (used.join(',') || 'none'),
          sentence: m[0]
        });
    }
    if (/\bnone is used\b/.test(text)) {
      claimed = true;
      if (used.length > 0)
        fail({
          file,
          place,
          rule: 'options-none-used',
          message: 'says none is used; ' + row.name + ' uses ' + used.join(','),
          sentence: text
        });
    }
    if (!row.sinks.includes('write') && !claimed)
      fail({
        file,
        place,
        rule: 'options-unstated',
        message:
          row.name +
          ' does not send, and its options text does not say which fields are used (' +
          (used.join(', ') || 'none') +
          ')',
        sentence: text
      });
    const saysSet = new RegExp(TICK + 'value' + TICK + ' is always set to').test(text);
    if (overwritesValue(row) && !saysSet)
      fail({
        file,
        place,
        rule: 'options-value-set',
        message: row.name + ' sets value itself, and its options text does not say so',
        sentence: text
      });
    if (!overwritesValue(row) && saysSet)
      fail({
        file,
        place,
        rule: 'options-value-set',
        message: 'says value is always set; ' + row.name + ' does not set it',
        sentence: text
      });
    for (const s of optionCheckSentences(text))
      checkNamedFields({ file, place, sentence: s, row, withWords: true });
  };

  const counts: OptionSentenceCounts = {
    optionsParams: 0,
    family: 0,
    inSection: 0,
    notAbout: 0,
    adapter: 0
  };
  const notAboutSeen: string[] = [];
  for (const p of pages) {
    let section = '';
    // Before the first heading.
    let intro = true;
    for (const block of p.src.split(/\n(?=#{2,4} )/)) {
      const h = /^#{2,4} (.*)/.exec(block);
      if (h) {
        section = (h[1] ?? '').trim();
        intro = false;
      }
      const method = /^(\w+)\(\)$/.exec(section)?.[1];
      const row = method !== undefined ? rowOf.get(p.owner + '.' + method) : undefined;
      let body = block.replace(/^#{2,4} .*$/m, '');
      for (const m of body.matchAll(
        /<ResponseField name=\{"options"\} id=\{"([^"]+)-options"\}[^>]*>([\s\S]*?)<\/ResponseField>/g
      )) {
        const place = section + ' › options';
        const text = (m[2] ?? '')
          .replace(/\*\*Type:\*\*.*$/m, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\]\([^)]*\)/g, ']')
          .replace(/\s+/g, ' ')
          .trim();
        if (!row) {
          fail({
            file: p.rel,
            place,
            rule: 'options-method-missing',
            message: 'an options parameter of a method the table does not hold'
          });
          continue;
        }
        counts.optionsParams += 1;
        checkOptionsText({ file: p.rel, place, text, row });
      }
      body = body.replace(/<ResponseField name=\{"options"\}[\s\S]*?<\/ResponseField>/g, '');
      const text = body.replace(/<[^>]+>/g, ' ').replace(/\]\([^)]*\)/g, ']');
      // Every sentence of the TxOptions introduction is read.
      const every = p.title === 'TxOptions' && intro;
      for (const sentence of text
        .replace(/\s+/g, ' ')
        .split(/(?<=[.;:])\s+/)
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (!every && !(TOPIC.test(sentence) && USEWORD.test(sentence))) continue;
        const rule = FAMILY.find(({ pattern }) => pattern.test(sentence));
        if (rule) {
          counts.family += 1;
          const problem = rule.test({ sentence, page: p, table });
          if (problem)
            fail({
              file: p.rel,
              place: section,
              rule: 'options-family',
              message: problem,
              sentence
            });
          continue;
        }
        const na = NOT_ABOUT.find(
          ({ pattern, page }) => pattern.test(sentence) && page.test(p.title)
        );
        if (na) {
          counts.notAbout += 1;
          notAboutSeen.push(p.title + ': "' + sentence.slice(0, 80) + '" (' + na.reason + ')');
          continue;
        }
        if (isAdapterBehaviour({ page: p, section })) {
          counts.adapter += 1;
          continue;
        }
        if (row) {
          // The method the sentence links to, when it names one of this class; else this method.
          const linked = [...sentence.matchAll(/\[(?:\w+\.)?(\w+)\]/g)]
            .map((m) => rowOf.get(p.owner + '.' + (m[1] ?? '')))
            .find((r) => r !== undefined);
          const sameOptions = /takes the same options as/.test(sentence);
          if (sameOptions && linked && !same([fieldsOf(linked), fieldsOf(row)]))
            fail({
              file: p.rel,
              place: section,
              rule: 'options-same-as',
              message:
                'says ' +
                row.name +
                ' takes the same options as ' +
                linked.name +
                '; they use different fields',
              sentence
            });
          counts.inSection += 1;
          checkNamedFields({
            file: p.rel,
            place: section,
            sentence,
            row: linked ?? row,
            withWords: false
          });
          continue;
        }
        fail({
          file: p.rel,
          place: section,
          rule: 'options-uncovered',
          message: 'a sentence about options that no rule of this check covers',
          sentence
        });
      }
    }
  }
  // The family rules are written for sentences of the TxOptions page; it must be there.
  if (!pages.some((p) => p.title === 'TxOptions'))
    fail({
      file: 'tools',
      place: '',
      rule: 'options-no-txoptions-page',
      message: 'no TxOptions page'
    });
  return { failures, rows, noOptions, counts, notAboutSeen };
};
