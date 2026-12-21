import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceHostname, sourceIsPrimary, validate } from '../src/rules.js';

const trustedDomains = [
  'sothebys.com', 'christies.com', 'bonhams.com', 'phillips.com', 'ha.com', 'drouot.com',
  'joopiter.com', 'kollerauktionen.ch', 'courtlistener.com', 'uscourts.gov', 'doi.org',
];

for (const domain of trustedDomains) {
  test(`trusts exact domain ${domain}`, () => {
    assert.equal(sourceIsPrimary(`https://${domain}/catalogue`, []), true);
  });
  test(`trusts real subdomains of ${domain}`, () => {
    assert.equal(sourceIsPrimary(`https://www.archive.${domain}/catalogue`, []), true);
  });
  test(`checks domain boundaries and trusted suffixes around ${domain}`, () => {
    assert.equal(sourceIsPrimary(`https://${domain}.evil.example/`, []), false);
    // A different valid .gov hostname is still trusted by the government suffix rule.
    const suffixIsTrusted = domain.endsWith('.gov');
    assert.equal(sourceIsPrimary(`https://not${domain}/`, []), suffixIsTrusted);
    assert.equal(sourceIsPrimary(`https://not-${domain}/`, []), suffixIsTrusted);
  });
}

for (const url of [
  'http://www.sothebys.com/catalogue',
  'HTTPS://WWW.CHRISTIES.COM:443/auction',
  'https://sothebys.com./catalogue',
  'https://www.sothebys.com:8443/catalogue',
  'https://www.nasa.gov/',
  'https://archives.si.edu/',
  'https://www.ox.ac.edu/',
  'https://library.harvard.edu/',
]) {
  test(`trusts canonical HTTP(S) or government/education hostname: ${url}`, () => {
    assert.equal(sourceIsPrimary(url, []), true);
  });
}

for (const url of [
  'https://evil.example/sothebys.com/catalogue',
  'https://evil.example/christies/bonhams/phillips/drouot/joopiter/koller',
  'https://evil.example/?source=https://ha.com/',
  'https://evil.example/?redirect=https://courtlistener.com/',
  'https://evil.example/#https://doi.org/10.1234/example',
  'https://evil.example/uscourts.gov/nasa.gov/harvard.edu',
  'https://nasa.gov.evil.example/',
  'https://harvard.edu.evil.example/',
  'https://example.gov.uk/',
  'https://example.edu.cn/',
  'https://examplegov/',
  'https://exampleedu/',
  'https://gov/',
  'https://edu/',
  'https://sothebys.example/',
  'https://koller.example/',
  'https://koller.ch/',
  'https://courtlistener.org/',
  'https://doi.org.example/',
  'https://museum.example/',
  'https://www.naturalhistorymuseum.example/',
  'https://evil.example/museum',
  'https://evil.example/?type=museum',
]) {
  test(`does not infer trust from unrelated URL text: ${url}`, () => {
    assert.equal(sourceIsPrimary(url, []), false);
  });
}

for (const url of [
  'https://sothebys.com@evil.example/',
  'https://evil.example@sothebys.com/',
  'https://user:password@sothebys.com/',
  'https://user@sothebys.com/',
  'https://:password@sothebys.com/',
  'https://@sothebys.com/',
  'https://user%40example.com@sothebys.com/',
  'https://sothebys.com\\@evil.example/',
  'https://sothebys.com\\catalogue',
  'https:///sothebys.com/',
  'https:////sothebys.com/',
  'https:sothebys.com',
  'https://',
  'https://sothebys.com:invalid/',
  'https://sothebys.com:99999/',
  'https://sothebys.com /',
  ' https://sothebys.com/',
  'https://sothebys.com/\n',
  'https://sothe\tbys.com/',
  'https://sothebys.com/\u0000',
  'https://foo..gov/',
  'https://.gov/',
  'https://-foo.gov/',
  'https://foo-.edu/',
  'https://sothebys.com../',
  'https://[broken]/',
  'not a URL',
  '',
  null,
  undefined,
  42,
]) {
  test(`rejects malformed or credential-bearing URL: ${JSON.stringify(url)}`, () => {
    assert.equal(sourceHostname(url), null);
    assert.equal(sourceIsPrimary(url, []), false);
  });
}

for (const url of [
  'ftp://sothebys.com/catalogue',
  'file://sothebys.com/catalogue',
  'javascript:https://sothebys.com',
  'data:text/plain,https://sothebys.com',
  'mailto:editor@sothebys.com',
  '//sothebys.com/catalogue',
]) {
  test(`rejects non-HTTP(S) URL: ${url}`, () => {
    assert.equal(sourceHostname(url), null);
    assert.equal(sourceIsPrimary(url, []), false);
  });
}

test('exports a canonical hostname independent of path, query, fragment and port', () => {
  assert.equal(sourceHostname('HTTPS://WWW.SOTHEBYS.COM.:8443/a?next=https://evil.example/#fragment'), 'www.sothebys.com');
  assert.equal(sourceHostname('https://evil.example/sothebys.com?host=ha.com'), 'evil.example');
  assert.equal(sourceIsPrimary('https://sothebys.com/catalogue?email=editor@example.com', []), true);
});

test('curated TRUE overrides automatic secondary classification at the exact URL', () => {
  const url = 'https://museum.example/catalogue';
  assert.equal(sourceIsPrimary(url, [{ url, primary: 'TRUE' }]), true);
  assert.equal(sourceIsPrimary(`${url}?view=all`, [{ url, primary: 'TRUE' }]), false);
});

test('curated FALSE overrides an automatically trusted domain at the exact URL', () => {
  const url = 'https://sothebys.com/catalogue';
  assert.equal(sourceIsPrimary(url, [{ url, primary: 'FALSE' }]), false);
  assert.equal(sourceIsPrimary(`${url}?view=all`, [{ url, primary: 'FALSE' }]), true);
});

test('curated boolean true and false retain the existing isTrue semantics', () => {
  const url = 'https://christies.com/auction';
  assert.equal(sourceIsPrimary(url, [{ url, primary: true }]), true);
  assert.equal(sourceIsPrimary(url, [{ url, primary: false }]), false);
  assert.equal(sourceIsPrimary(url, [{ url, primary: 'true' }]), true);
  assert.equal(sourceIsPrimary(url, [{ url, primary: '' }]), false);
});

test('curated exact URL remains authoritative even when automatic parsing would reject it', () => {
  for (const url of ['https://user@sothebys.com/', 'ftp://sothebys.com/catalogue', 'not a URL']) {
    assert.equal(sourceIsPrimary(url, [{ url, primary: 'TRUE' }]), true);
    assert.equal(sourceIsPrimary(url, [{ url, primary: 'FALSE' }]), false);
  }
});

test('curated rows do not override a different URL or its hostname', () => {
  assert.equal(sourceIsPrimary('https://museum.example/other', [
    { url: 'https://museum.example/catalogue', primary: 'TRUE' },
  ]), false);
  assert.equal(sourceIsPrimary('https://sothebys.com/other', [
    { url: 'https://sothebys.com/catalogue', primary: 'FALSE' },
  ]), true);
});

test('claim validation keeps existing behavior apart from source classification', () => {
  const target = { specimen_id: 'SP-1', publish: 'TRUE', description: 'Old description' };
  const ctx = {
    fields: [{ tab: 'Specimens', column: 'description', claimable: 'TRUE', public: 'TRUE', risk: 'low', link_required: 'TRUE' }],
    table: [target], claims: [], sources: [], sales: [], calendar: [], cfg: {}, now: 0,
  };
  const body = {
    tab: 'Specimens', record_id: 'SP-1', field: 'description', kind: 'sourced',
    new_value: 'Corrected description', note: '', email: '', display: '',
    interest_type: 'none', interest_detail: '',
  };
  for (const [source_url, check] of [
    ['https://www.sothebys.com/catalogue', 'primary_source'],
    ['https://evil.example/sothebys.com/catalogue', 'secondary_source'],
    ['https://user@sothebys.com/catalogue', 'secondary_source'],
    ['https://museum.example/catalogue', 'secondary_source'],
  ]) {
    assert.deepEqual(validate({ ...body, source_url }, ctx), {
      ok: true, old: 'Old description', risk: 'low', held: false, checks: [check], target,
    });
  }
  const source_url = 'https://www.sothebys.com/catalogue';
  assert.deepEqual(validate({ ...body, source_url }, {
    ...ctx, sources: [{ url: source_url, primary: 'FALSE' }],
  }).checks, ['secondary_source']);
});
