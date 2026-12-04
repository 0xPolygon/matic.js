// Every sentence a reader can see about which chain id a write uses or is checked against is
// tied to a fact read from the source (chain-id-facts.ts).
//
// Every sentence of every built page (prose, snippets expanded, code left out) that holds
// "chain id", chainId, chainIds, "network's own", "another / other / wrong / different chain"
// or "IDs" must match one of the sentence rules below. Each rule names the facts the sentence
// rests on, or says why the sentence is not about which chain id a write uses. A sentence no
// rule matches fails the build, and so does a sentence that rests on a fact that does not
// hold.
import type { Failure } from '../../lib/report.ts';
import type { Fact, FactName } from './chain-id-facts.ts';

import {
  chainIdCheckSentences,
  withoutFencedBlocks,
  withoutFrontMatterAndComments
} from '../../lib/markdown.ts';

// A rule either names the facts its sentences rest on, or says why its sentences are not
// about the chain id a write uses.
type SentenceRule =
  | { pattern: RegExp; basis: readonly FactName[] }
  | { pattern: RegExp; notAbout: string };

const RULES: readonly SentenceRule[] = [
  {
    pattern:
      /When omitted, the client's chain id for that chain is used: the one in .chainIds. of the client config when you set it there, otherwise the one of the client's .network./,
    basis: ['precedence', 'pinned', 'posIds', 'plasmaIds', 'stakingIds']
  },
  {
    pattern:
      /^Chain id the write must go to;$|^signing is refused when the wallet is on another chain\.$/,
    basis: ['precedence', 'adapterCheck']
  },
  {
    pattern:
      /is checked against these IDs, unless the call sets its own .chainId. in its options, which is then checked instead:/,
    basis: ['precedence', 'pinned', 'posIds', 'adapterCheck']
  },
  {
    pattern:
      /must be on .chainIds\.parent. and every write through .child. on .chainIds\.child., unless the call sets its own .chainId. in its options, which is then checked instead:/,
    basis: ['precedence', 'pinned', 'plasmaIds', 'adapterCheck']
  },
  {
    pattern: /^Chain IDs to use instead of the ones for .network., for forks and devnets\.$/,
    basis: ['posIds']
  },
  {
    pattern:
      /^Chain ids to use instead of the .network. defaults, for a fork or devnet\.$|and .chainIds. \(.\{ parent, child \}. for a fork or devnet\)\.$/,
    basis: ['plasmaIds']
  },
  {
    pattern: /^The IDs that writes are checked against are never read from the RPC;$/,
    basis: ['precedence', 'pinned', 'posIds']
  },
  {
    pattern:
      /^only the .depositWithGas. and .depositEtherWithGas. methods and their .prepare\.\.\.. forms ask the Ethereum RPC for its chain id, to refuse any chain but 1\.$/,
    basis: ['rpcOnlyForMainnet']
  },
  {
    pattern:
      /^.chainId. defaults to Ethereum's \(Sepolia's on amoy\), so the send is refused if the wallet is on another chain\.$/,
    basis: ['stakingIds', 'adapterCheck']
  },
  {
    pattern: /so .from.,\s*.gasLimit., the fee fields, .nonce. and .chainId. change nothing in it/,
    basis: ['prepareNoCheck']
  },
  { pattern: /but estimates no gas and checks no chain ID\.$/, basis: ['prepareNoCheck'] },
  {
    pattern:
      /^Chain ID the transaction must be signed for\.$|^The write is refused before anything is sent if the signing wallet is on a different chain;$/,
    basis: ['adapterCheck']
  },
  {
    pattern:
      /The wallet is connected to a different chain than the call needs|The signing wallet is connected to a different chain than the one the write targets|the wallet is on the wrong chain/,
    basis: ['adapterCheck']
  },
  {
    pattern: /^Chain id the signing wallet reported\.$|^Chain id the write targets\.$/,
    basis: ['adapterCheck']
  },
  {
    pattern:
      /^Chain id the Ethereum-side adapter reported;$|^On any other chain it rejects with a \[DepositError\] whose cause is \[OnlyAllowedOnMainnetError\]/,
    basis: ['rpcOnlyForMainnet']
  },
  {
    pattern:
      /^Chain id of the chain the write (targeted|targets)\.$|.info\.chainId. is the chain that refused them/,
    basis: ['precedence']
  },
  { pattern: /for a write, .chainId.;$/, basis: ['precedence'] },
  {
    pattern: /whatever the call knew, such as .tokenAddress., .chainId./,
    notAbout: 'a list of info fields of operation errors'
  },
  {
    pattern:
      /.proofConcurrency. and .chainIds. must be positive integers|such as a .chainIds. entry/,
    notAbout: 'the validation of the config values'
  },
  {
    pattern:
      /eip712Domain\.chainId|EIP-712 domain: its name, version, chain id|^\*\*Type:\*\* .\{ chainId: number;$/,
    notAbout: "the chain id of the token's EIP-712 domain, read from the token"
  },
  { pattern: /^\| .chainId.$/, notAbout: 'the name of an info field in a table' },
  {
    pattern:
      /The chain ID, for example 1 for Ethereum mainnet or 137 for Polygon|request \('eth_chainId', \[\]\)/,
    notAbout: "the Adapter interface's own getChainId and request"
  },
  { pattern: /validator IDs/, notAbout: 'validator ids' }
];

// The detector: a sentence that holds one of these is about a chain id and must match a rule.
const WORD =
  /[Cc]hain (id|ID)s?\b|chainIds?\b|network.s own|(another|other|wrong|different) chain|\bIDs\b|refuse any chain/;

// The page as a reader sees its prose: front matter, comments, code blocks, tags, link
// targets and headings left out.
const proseOf = (text: string): string =>
  withoutFencedBlocks(withoutFrontMatterAndComments(text))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/^#{1,4} .*$/gm, '')
    .replace(/\s+/g, ' ');

export type ChainIdPage = {
  // Relative to the site, such as "tools/matic-js/reference/pos/classes/POSClient.mdx".
  file: string;
  // The page with its snippet imports expanded.
  text: string;
};

export type ChainIdSentencesResult = {
  failures: Failure[];
  // The last part of the table a person reads: every distinct sentence, the pages that hold
  // it, and what it rests on.
  table: string;
  // How many sentences about a chain id were read, and how many of them differ.
  sentences: number;
  distinct: number;
};

export const checkChainIdSentences = ({
  facts,
  pages
}: {
  facts: readonly Fact[];
  pages: readonly ChainIdPage[];
}): ChainIdSentencesResult => {
  const failures: Failure[] = facts
    .filter((f) => !f.holds)
    .map((f) => ({
      file: 'src',
      rule: 'chain-id-fact',
      message: 'the source does not show: ' + f.name + ' (' + f.detail + ')'
    }));
  const factHolds = (name: FactName): boolean => facts.find((f) => f.name === name)?.holds ?? false;
  let sentences = 0;
  const seen = new Map<string, { pages: string[]; verdict: string }>();
  for (const page of pages) {
    const where = page.file.replace(/\.mdx$/, '');
    const pageName = (page.file.split('/').pop() ?? '').replace('.mdx', '');
    for (const s of chainIdCheckSentences(proseOf(page.text))) {
      if (!WORD.test(s)) continue;
      sentences += 1;
      if (/network.s own chain id/.test(s))
        failures.push({
          file: where,
          rule: 'network-own-chain-id',
          message:
            'says the network\'s own chain id is used; chainIds of the client config comes first :: "' +
            s.slice(0, 160) +
            '"'
        });
      const rule = RULES.find((r) => r.pattern.test(s));
      if (rule === undefined) {
        failures.push({
          file: where,
          rule: 'chain-id-sentence-uncovered',
          message:
            'a sentence about a chain id that no rule of this check covers :: "' +
            s.slice(0, 200) +
            '"'
        });
        continue;
      }
      if ('basis' in rule)
        for (const k of rule.basis)
          if (!factHolds(k))
            failures.push({
              file: where,
              rule: 'chain-id-fact',
              message:
                'rests on a fact the source does not show (' + k + ') :: "' + s.slice(0, 160) + '"'
            });
      const verdict =
        'basis' in rule
          ? 'rests on: ' + rule.basis.join(', ')
          : 'not about the chain id a write uses: ' + rule.notAbout;
      seen.set(s, { pages: [...(seen.get(s)?.pages ?? []), pageName], verdict });
    }
  }
  const table =
    'sentence | pages | what it rests on\n' +
    [...seen]
      .map(([s, v]) => s + ' | ' + [...new Set(v.pages)].join(', ') + ' | ' + v.verdict)
      .join('\n') +
    '\n';
  return { failures, table, sentences, distinct: seen.size };
};
