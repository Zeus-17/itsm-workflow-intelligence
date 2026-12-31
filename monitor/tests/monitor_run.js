/* Tests for the regulatory content monitor. No network. Titles are real ones from the three sources (2026). */
'use strict';
const assert = require('assert');
const M = require('../regulatory-monitor.js');
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); };
const eq = (a, b, m) => { n++; assert.deepStrictEqual(a, b, m); };
const src = id => M.SOURCES.find(s => s.id === id);
const hits = (id, title) => M.matchTerms(title, src(id).terms).length > 0;
const NOW = new Date('2026-12-31T08:00:00Z');

// 1. Titles the old monitor published as DORA news. None is about DORA.
const EBA_IRRELEVANT = [
  'The EBA proposes targeted simplification of the EU credit risk framework to enhance efficiency and risk sensitivity while preserving prudential soundness',
  'EU/EEA banks maintain strong profitability as lending growth continues at pace and capital ratios show some decline',
  'The EBA completes the initial validation of ISDA SIMM and publishes key regulatory products on initial margin authorisation',
  'The EBA publishes roadmap for the delivery of its mandates under the revised Bank Recovery and Resolution Directive (BRRD3)',
  'EBA supports further progress on the Banking Union, including on deposit insurance',
  'The EBA publishes its 2027 Work Programme',
  'The EBA advises on targeted simplifications to Taxonomy disclosures',
  'EU/EEA banks remain resilient amid rising geopolitical, market and technological risks',
  'The EBA classifies USDC as the first significant e-money token in the European Union',
  'The EBA publishes its final draft technical standards on material acquisitions, material transfers, mergers and divisions'
];
const EBA_RELEVANT = [
  'Joint Board of Appeal dismisses InterXion HeadQuarters B.V.’s appeal against the ESAs on DORA designation',
  'ESAs publish the first report on DORA major ICT-related incidents',
  'The EBA publishes its final Guidelines on the management of third-party risk, delivering a more proportionate and consistent framework'
];
EBA_IRRELEVANT.forEach(t => ok(!hits('eba_dora', t), 'should not match: ' + t));
EBA_RELEVANT.forEach(t => ok(hits('eba_dora', t), 'should match: ' + t));

ok(hits('fca_ops', 'FCA confirms new incident and third party rules to bolster resilience'), 'FCA PS26/2 announcement');
['FCA fines Equifax £781,000 over failures to protect consumer credit data', 'FCA opens investigation into Own Gold Global Limited',
  'Medway Credit Union Limited enters administration', 'FCA makes investment costs clearer and simpler'].forEach(t => ok(!hits('fca_ops', t), t));
ok(hits('uk_dp', 'Data Use and Access Act 2025: plans for commencement'), 'DUAA');
['Life Sciences Healthcare Goals', 'Telecommunications Modernisation', 'Estimate of Data Centre Capacity: Great Britain 2024',
  'Online Safety Act'].forEach(t => ok(!hits('uk_dp', t), t));

// 2. Whole words, plurals, hyphens.
eq(M.matchTerms('Restrictions, supports and its limits', ['ict', 'rts', 'its limit']), ['its limit']);
eq(M.matchTerms('Critical ICT third party providers', ['third-party provider']), ['third-party provider']);

// 3. Dates, including the FCA form that new Date() cannot read.
eq(M.parseDate('Tuesday, December 29, 2026 - 10:00').toISOString(), '2026-12-29T10:00:00.000Z');
eq(M.parseDate('Tue, 22 Dec 2026 14:56:56 +0100').toISOString(), '2026-12-22T13:56:56.000Z');
eq(M.parseDate('2026-12-18T17:15:17Z').toISOString(), '2026-12-18T17:15:17.000Z');
eq(M.parseDate(''), null); eq(M.parseDate('soon'), null);

// 4. Text cleaning.
eq(M.cleanText('<![CDATA[\u200bA &amp;amp; B&nbsp;<b>c</b> &#39;d&#x27;]]>'), "A & B c 'd'");

// 5. Whole runs.
const rss = items => '<rss><channel><title>x</title>' + items.map(([t, l, d]) =>
  `<item><title>${t}</title><link>${l}</link><description>DORA ICT incident</description><pubDate>${d}</pubDate></item>`).join('') + '</channel></rss>';
const eba = rss([
  [EBA_IRRELEVANT[0], 'https://www.eba.europa.eu/a', 'Wed, 23 Dec 2026 10:00:00 +0100'],
  [EBA_RELEVANT[0], 'https://www.eba.europa.eu/b', 'Tue, 22 Dec 2026 14:56:56 +0100']]);
const fcaNone = rss([['FCA opens investigation into Own Gold Global Limited', 'https://www.fca.org.uk/x', 'Wednesday, December 23, 2026 - 10:11']]);
const gov = JSON.stringify({ results: [
  { title: 'Life Sciences Healthcare Goals', link: '/a', public_timestamp: '2026-12-31T07:00:00Z' },
  { title: 'Data Use and Access Act 2025: plans for commencement', link: '/guidance/duaa', public_timestamp: '2026-12-18T17:15:17Z' }] });
const manual = { id: 'fca_ps26_2', title: 'hand-written', text: 't' };
const base = () => ({ meta: { content_version: '2026-12-31', last_check_errors: ['old'] }, other: 1, content_warnings: [
  manual, { id: 'eba_dora_20261228', text: 'credit risk', expires: '2027-03-28' }, { id: 'ico_gdpr_20260601', text: 'old' }] });

let r = M.updateContent(base(), { eba_dora: eba, fca_ops: fcaNone, uk_dp: gov }, NOW);
eq(r.errors, []); eq(r.content.meta.last_check_result, 'notices_found'); eq(r.content.meta.last_checked_at, '2026-12-31');
ok(!('last_check_errors' in r.content.meta), 'old errors cleared');
eq(r.content.meta.content_version, '2026-12-31'); eq(r.content.other, 1);
eq(r.content.content_warnings.map(w => w.id), ['fca_ps26_2', 'eba_dora_20261222', 'uk_dp_20261218'], 'relevant item chosen, manual kept, retired removed');
const e = r.content.content_warnings[1];
ok(e.text.startsWith(EBA_RELEVANT[0] + '. Review for relevance to your EU DORA obligations. Always verify at the authoritative source.'), e.text);
eq(e.authority, 'https://www.eba.europa.eu/b'); eq(e.expires, '2027-03-31');
eq(r.content.content_warnings[2].authority, 'https://www.gov.uk/guidance/duaa');

// Same publication a few days later: no new ID and the first "detected" date stays.
const again = M.updateContent(r.content, { eba_dora: eba, fca_ops: fcaNone, uk_dp: gov }, new Date('2027-01-01T08:00:00Z'));
eq(again.content.content_warnings, r.content.content_warnings);

// Nothing relevant: "clear", earlier notice stays until it expires, then goes.
const quiet = { eba_dora: rss([[EBA_IRRELEVANT[1], 'https://www.eba.europa.eu/a', 'Mon, 29 Mar 2027 10:00:00 +0100']]),
  fca_ops: rss([['Medway', 'https://www.fca.org.uk/x', 'Monday, March 29, 2027 - 10:11']]), uk_dp: JSON.stringify({ results: [{ title: 'x', link: '/x', public_timestamp: '2027-03-29T00:00:00Z' }] }) };
let q = M.updateContent(r.content, quiet, new Date('2027-03-30T08:00:00Z'));
eq(q.content.meta.last_check_result, 'clear'); eq(q.content.content_warnings.length, 3);
q = M.updateContent(r.content, quiet, new Date('2027-04-01T08:00:00Z'));
eq(q.content.content_warnings.map(w => w.id), ['fca_ps26_2']);

// A dead source is an error, never "clear" (the retired ICO search returned zero results for months and read as clear).
r = M.updateContent(base(), { eba_dora: '<rss></rss>', fca_ops: fcaNone, uk_dp: '{"results":[],"total":0}' }, NOW);
eq(r.errors, ['eba_dora: source returned no items', 'uk_dp: source returned no items']); eq(r.content.meta.last_check_result, 'partial_check');
r = M.updateContent(base(), { eba_dora: rss([['DORA', 'https://www.eba.europa.eu/a', 'sometime']]), fca_ops: new Error('HTTP 503'), uk_dp: '<html>' }, NOW);
eq(r.errors.length, 3); eq(r.content.meta.last_check_result, 'all_sources_failed');
ok(r.errors[0].includes('no item had a readable title and date'));

// Links to anywhere else are not used, and markup in a title is removed.
r = M.updateContent(base(), { eba_dora: rss([['DORA <img src=x onerror=alert(1)> update', 'https://evil.example/x', 'Wed, 30 Dec 2026 10:00:00 +0100']]), fca_ops: fcaNone, uk_dp: gov }, NOW);
const w = r.content.content_warnings.find(x => x.id === 'eba_dora_20261230');
eq(w.authority, src('eba_dora').authority); ok(w.text.startsWith('DORA update.'), w.text);

console.log(`MONITOR PASS: ${n} assertions`);
