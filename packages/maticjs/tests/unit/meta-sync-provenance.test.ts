/**
 * The meta sync refuses a package version that npm did not record as built by
 * the expected release workflow. The fixture is the registry's real response
 * for a published version, with only the signature material trimmed; each
 * mutation changes one field of the signed statement it carries.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

interface Statement {
  predicateType: string;
  subject: { name: string }[];
  predicate: {
    buildDefinition: { externalParameters: { workflow?: Record<string, string> } };
  };
}
interface Attestation {
  predicateType: string;
  bundle: { dsseEnvelope: { payload: string; payloadType: string } };
}
type FetchImpl = (url: string) => Promise<Response>;
interface Decision {
  action: string;
  target?: string;
}
interface PrepareModule {
  checkProvenance: (params: { attestations: unknown; target: string }) => void;
  fetchAttestations: (params: { target: string; fetchImpl: FetchImpl }) => Promise<unknown>;
  resolveTarget: (params: {
    installed: string;
    requested: string;
    dryRun: boolean;
    allowDowngrade: boolean;
    fetchImpl: FetchImpl;
  }) => Promise<Decision>;
}
const prepareUrl = new URL('../../../../.github/scripts/meta-sync/prepare.mjs', import.meta.url)
  .href;
const { checkProvenance, fetchAttestations, resolveTarget }: PrepareModule = await import(
  prepareUrl
);

const SLSA = 'https://slsa.dev/provenance/v1';
const TARGET = '1.2.1';
const fixture: { attestations: Attestation[] } = JSON.parse(
  readFileSync(
    new URL('../fixtures/attestations/polygonlabs-meta-1.2.1.json', import.meta.url),
    'utf8'
  )
);

const decode = (a: Attestation): Statement =>
  JSON.parse(Buffer.from(a.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));

/** The fixture with its SLSA statement changed by `mutate`. */
const mutated = (mutate: (statement: Statement) => void): Attestation[] =>
  fixture.attestations.map((a) => {
    if (a.predicateType !== SLSA) return a;
    const statement = decode(a);
    mutate(statement);
    const payload = Buffer.from(JSON.stringify(statement)).toString('base64');
    return { ...a, bundle: { dsseEnvelope: { ...a.bundle.dsseEnvelope, payload } } };
  });

const workflowOf = (s: Statement) => s.predicate.buildDefinition.externalParameters.workflow ?? {};

describe('checkProvenance', () => {
  it('accepts the real attestations of a release built by the expected workflow', () => {
    expect(
      workflowOf(
        decode(
          fixture.attestations.find((a) => a.predicateType === SLSA) ?? fixture.attestations[0]
        )
      )
    ).to.deep.equal({
      repository: 'https://github.com/0xPolygon/static',
      path: '.github/workflows/npm-release-trigger.yml',
      ref: 'refs/heads/master'
    });
    expect(() =>
      checkProvenance({ attestations: fixture.attestations, target: TARGET })
    ).not.to.throw();
  });

  const refusals: [string, unknown, RegExp][] = [
    [
      'another repository',
      mutated((s) => {
        workflowOf(s).repository = 'https://github.com/someone/static';
      }),
      /workflow\.repository/
    ],
    [
      'another workflow path',
      mutated((s) => {
        workflowOf(s).path = '.github/workflows/other.yml';
      }),
      /workflow\.path/
    ],
    [
      'another branch',
      mutated((s) => {
        workflowOf(s).ref = 'refs/heads/other';
      }),
      /workflow\.ref/
    ],
    [
      'a tag',
      mutated((s) => {
        workflowOf(s).ref = 'refs/tags/v1.2.1';
      }),
      /workflow\.ref/
    ],
    [
      'an extra workflow field',
      mutated((s) => {
        workflowOf(s).inputs = 'x';
      }),
      /unexpected field "inputs"/
    ],
    [
      'a subject for another version',
      mutated((s) => {
        s.subject = [{ name: 'pkg:npm/%40polygonlabs/meta@1.2.0' }];
      }),
      /subject/
    ],
    [
      'a second subject',
      mutated((s) => {
        s.subject.push({ name: 'pkg:npm/other@1.0.0' });
      }),
      /subject/
    ],
    [
      'a statement that names no workflow',
      mutated((s) => {
        s.predicate.buildDefinition.externalParameters = {};
      }),
      /names no build workflow/
    ],
    [
      'a statement that is not SLSA provenance',
      mutated((s) => {
        s.predicateType = 'https://example.com/other';
      }),
      /not SLSA provenance/
    ],
    [
      'no SLSA entry',
      fixture.attestations.filter((a) => a.predicateType !== SLSA),
      /no SLSA provenance/
    ],
    ['no attestations', [], /no npm attestations/],
    ['a response without an attestations array', undefined, /no npm attestations/],
    [
      'a payload that is not JSON',
      fixture.attestations.map((a) =>
        a.predicateType === SLSA
          ? {
              ...a,
              bundle: { dsseEnvelope: { ...a.bundle.dsseEnvelope, payload: 'bm90IGpzb24=' } }
            }
          : a
      ),
      /malformed/
    ],
    ['an entry with no bundle', [{ predicateType: SLSA }], /malformed/]
  ];

  for (const [name, attestations, message] of refusals) {
    it(`refuses ${name}`, () => {
      expect(() => checkProvenance({ attestations, target: TARGET })).to.throw(message);
    });
  }
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

/** A registry that knows every version and serves `attestations` for the lookup. */
const registry = ({ attestations }: { attestations: Response | undefined }) => {
  const lookups: string[] = [];
  const fetchImpl: FetchImpl = async (url) => {
    if (url.includes('/-/npm/v1/attestations/')) {
      lookups.push(url);
      return attestations?.clone() ?? json(404, {});
    }
    if (url.endsWith('/latest')) return json(200, { version: TARGET });
    return json(200, {});
  };
  return { fetchImpl, lookups };
};

describe('fetchAttestations', () => {
  it('asks npm for the version and returns the attestations array', async () => {
    const { fetchImpl, lookups } = registry({ attestations: json(200, fixture) });
    const attestations = await fetchAttestations({ target: TARGET, fetchImpl });
    expect(lookups).to.deep.equal([
      'https://registry.npmjs.org/-/npm/v1/attestations/@polygonlabs%2fmeta@1.2.1'
    ]);
    expect(attestations).to.have.length(2);
  });

  it('refuses a version npm has no attestations for', async () => {
    const { fetchImpl } = registry({ attestations: json(404, {}) });
    let failure: unknown;
    await fetchAttestations({ target: TARGET, fetchImpl }).catch((err: unknown) => {
      failure = err;
    });
    expect(failure).instanceOf(Error);
    expect(String(failure)).to.match(/no npm attestations/);
  });

  it('fails on any other registry error', async () => {
    const { fetchImpl } = registry({ attestations: json(503, {}) });
    let failure: unknown;
    await fetchAttestations({ target: TARGET, fetchImpl }).catch((err: unknown) => {
      failure = err;
    });
    expect(String(failure)).to.match(/HTTP 503/);
  });
});

describe('resolveTarget', () => {
  const unattested = registry({ attestations: json(404, {}) });

  it('refuses an unattested latest release on a scheduled run', async () => {
    let failure: unknown;
    await resolveTarget({
      installed: '1.1.1',
      requested: '',
      dryRun: false,
      allowDowngrade: false,
      fetchImpl: unattested.fetchImpl
    }).catch((err: unknown) => {
      failure = err;
    });
    expect(String(failure)).to.match(/no npm attestations/);
  });

  it('does not let a dry run skip the check', async () => {
    let failure: unknown;
    await resolveTarget({
      installed: '1.3.0',
      requested: '1.2.0',
      dryRun: true,
      allowDowngrade: false,
      fetchImpl: unattested.fetchImpl
    }).catch((err: unknown) => {
      failure = err;
    });
    expect(String(failure)).to.match(/no npm attestations/);
  });

  it('does not let --allow-downgrade skip the check', async () => {
    let failure: unknown;
    await resolveTarget({
      installed: '1.3.0',
      requested: '1.2.0',
      dryRun: false,
      allowDowngrade: true,
      fetchImpl: unattested.fetchImpl
    }).catch((err: unknown) => {
      failure = err;
    });
    expect(String(failure)).to.match(/no npm attestations/);
  });

  it('bumps to an attested version, fetching its attestations', async () => {
    const { fetchImpl, lookups } = registry({ attestations: json(200, fixture) });
    const decision = await resolveTarget({
      installed: '1.3.0',
      requested: TARGET,
      dryRun: true,
      allowDowngrade: false,
      fetchImpl
    });
    expect(decision).to.deep.equal({ action: 'bump', target: TARGET });
    expect(lookups).to.have.length(1);
  });

  it('needs no attestations when nothing is installed', async () => {
    const { fetchImpl, lookups } = registry({ attestations: json(404, {}) });
    const decision = await resolveTarget({
      installed: TARGET,
      requested: '',
      dryRun: false,
      allowDowngrade: false,
      fetchImpl
    });
    expect(decision.action).equal('noop');
    expect(lookups).to.have.length(0);
  });
});
