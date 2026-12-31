#!/usr/bin/env node
/* Regulatory content monitor. Identical file in both tool repositories.
 *
 * Run weekly by the workflow in .github/workflows/. Reads three official sources, looks for recent publications whose TITLE
 * mentions a relevant term, and writes at most one notice per source into the tool's content JSON.
 *
 *   CONTENT_FILE=itsm-content-v25.json node monitor/regulatory-monitor.js
 *
 * Design rules (each has a test in monitor/tests/monitor_run.js):
 *  - Terms match whole words in the title only. Matching inside words or descriptions produced false alerts
 *    ("its", "supports", "restrict").
 *  - The newest RELEVANT item is reported, never simply the first item in the feed.
 *  - A source that returns nothing, or whose dates cannot be read, is an ERROR. It is never reported as "clear".
 *  - A notice ID uses the publication date, so the same publication is not announced as new every week.
 *
 * ico.org.uk is not monitored: it has no feed that can be read automatically (the site is behind a bot check).
 * UK data protection law changes are picked up from GOV.UK instead. Check ico.org.uk by hand at each content review.
 */
'use strict';
const fs = require('fs');
const https = require('https');

const WINDOW_DAYS = 14;   // look back two weeks, so one missed weekly run loses nothing
const EXPIRY_DAYS = 90;
const DAY_MS = 86400000;

const SOURCES = [
  {
    id: 'eba_dora',
    name: 'EBA — EU DORA and operational resilience',
    type: 'rss',
    url: 'https://www.eba.europa.eu/news-press/news/rss.xml',
    terms: ['dora', 'digital operational resilience', 'operational resilience', 'ict', 'third-party risk',
      'third-party provider', 'cyber', 'major incident', 'incident reporting'],
    obligations: 'EU DORA',
    authority: 'https://eur-lex.europa.eu/eli/reg/2022/2554/oj',
    authorityName: 'EU DORA — Digital Operational Resilience Act (EUR-Lex Official Journal)',
    appliesTo: 'eu_dora'
  },
  {
    id: 'fca_ops',
    name: 'FCA — operational resilience and incident reporting',
    type: 'rss',
    url: 'https://www.fca.org.uk/news/rss.xml',
    terms: ['operational resilience', 'operational incident', 'incident reporting', 'incident', 'third party', 'outsourcing',
      'important business service', 'cyber', 'outage'],
    obligations: 'FCA operational resilience and incident reporting',
    authority: 'https://www.fca.org.uk/firms/operational-resilience',
    authorityName: 'FCA — Operational resilience',
    appliesTo: 'fca'
  },
  {
    id: 'uk_dp',
    name: 'GOV.UK — UK data protection law',
    type: 'govuk',
    url: 'https://www.gov.uk/api/search.json' +
      '?filter_organisations[]=department-for-science-innovation-and-technology' +
      '&q=data+protection+personal+data+UK+GDPR' +
      '&order=-public_timestamp&count=50&fields=title,link,public_timestamp',
    terms: ['data protection', 'personal data', 'data breach', 'gdpr', 'data use and access', 'data (use and access)',
      'information commission', 'information commissioner'],
    obligations: 'UK data protection',
    authority: 'https://ico.org.uk/for-organisations/report-a-breach/',
    authorityName: 'ICO — Report a personal data breach',
    appliesTo: 'uk_gdpr'
  }
];
const LINK_HOSTS = ['www.eba.europa.eu', 'www.fca.org.uk', 'www.gov.uk'];
// Prefixes this script owns. ico_gdpr is the retired source; its notices are cleared if any are left.
const RETIRED_PREFIXES = ['ico_gdpr'];

// ── Text helpers ────────────────────────────────────────────
function cleanText(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const decode = t => t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return named[e.toLowerCase()] !== undefined ? named[e.toLowerCase()] : m;
  });
  return decode(decode(String(s || '').replace(/<!\[CDATA\[|\]\]>/g, '')))
    .replace(/<[^>]*>/g, '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

/** Whole-word match. Hyphens and spaces are interchangeable and a plural "s" is allowed. */
function matchTerms(title, terms) {
  const norm = s => ' ' + s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const t = norm(title);
  return terms.filter(term => { const n = norm(term).trimEnd(); return t.includes(n + ' ') || t.includes(n + 's '); });
}

/** Reads RFC 822 and ISO dates, and the FCA's own form: "Tuesday, December 29, 2026 - 10:00". Returns a Date or null. */
function parseDate(s) {
  const text = cleanText(s);
  const fca = text.match(/^(?:[A-Za-z]+,\s*)?([A-Za-z]+) (\d{1,2}), (\d{4}) - (\d{1,2}):(\d{2})$/);
  const d = new Date(fca ? `${fca[1]} ${fca[2]}, ${fca[3]} ${fca[4].padStart(2, '0')}:${fca[5]}:00 UTC` : text);
  return !text || isNaN(d) ? null : d;
}

// ── Parsers: raw items as {title, link, date} ───────────────
function parseRSS(body) {
  const tag = (item, name) => { const m = item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i')); return m ? m[1] : ''; };
  return (String(body).match(/<item[\s>][\s\S]*?<\/item>/gi) || [])
    .map(i => ({ title: cleanText(tag(i, 'title')), link: cleanText(tag(i, 'link')), date: parseDate(tag(i, 'pubDate')) }));
}
function parseGovUK(body) {
  const data = JSON.parse(body);
  return (data.results || []).map(r => ({
    title: cleanText(r.title), link: r.link ? new URL(r.link, 'https://www.gov.uk').href : '', date: parseDate(r.public_timestamp)
  }));
}

/** Recent relevant items, newest first. Throws if the source looks broken. */
function findRelevant(src, body, now) {
  const items = src.type === 'rss' ? parseRSS(body) : parseGovUK(body);
  if (!items.length) throw new Error('source returned no items');
  const dated = items.filter(i => i.date && i.title);
  if (!dated.length) throw new Error('no item had a readable title and date');
  const cutoff = now.getTime() - WINDOW_DAYS * DAY_MS;
  return dated.filter(i => i.date.getTime() >= cutoff && matchTerms(i.title, src.terms).length)
    .sort((a, b) => b.date - a.date);
}

function safeLink(link) {
  try { const u = new URL(link); return u.protocol === 'https:' && LINK_HOSTS.includes(u.hostname) ? u.href : ''; } catch (e) { return ''; }
}
const isoDay = d => d.toISOString().slice(0, 10);

function buildNotice(src, item, now) {
  const link = safeLink(item.link);
  return {
    id: `${src.id}_${isoDay(item.date).replace(/-/g, '')}`,
    type: 'info',
    title: `${src.name} — new publication detected`,
    text: `${item.title.replace(/[.\s]+$/, '')}. Review for relevance to your ${src.obligations} obligations. Always verify at the authoritative source.`,
    authority: link || src.authority,
    authorityName: link ? `${src.name.split(' — ')[0]} — original publication` : src.authorityName,
    published: isoDay(item.date),
    detected: isoDay(now),
    applies_to: [src.appliesTo],
    expires: isoDay(new Date(now.getTime() + EXPIRY_DAYS * DAY_MS))
  };
}

const ownedBy = (id, prefix) => new RegExp(`^${prefix}_\\d{8}$`).test(id || '');

/** Pure update: takes the content and a map of source id -> response body or Error. Returns {content, notices, errors}. */
function updateContent(content, responses, now) {
  const notices = [], errors = [];
  let warnings = (content.content_warnings || []).filter(w => !RETIRED_PREFIXES.some(p => ownedBy(w.id, p)));
  for (const src of SOURCES) {
    // Drop this source's expired notices; hand-written notices are never touched.
    warnings = warnings.filter(w => !(ownedBy(w.id, src.id) && w.expires && w.expires <= isoDay(now)));
    try {
      const body = responses[src.id];
      if (body instanceof Error) throw body;
      if (body === undefined) throw new Error('not fetched');
      const found = findRelevant(src, body, now);
      if (!found.length) continue;
      const notice = buildNotice(src, found[0], now);
      notices.push(notice);
      if (warnings.some(w => w.id === notice.id && w.text === notice.text)) continue; // already announced
      warnings = warnings.filter(w => !ownedBy(w.id, src.id));
      warnings.push(notice);
    } catch (e) {
      errors.push(`${src.id}: ${e.message}`);
    }
  }
  const meta = Object.assign({}, content.meta, {
    last_checked_at: isoDay(now),
    last_check_result: errors.length === SOURCES.length ? 'all_sources_failed'
      : errors.length ? 'partial_check' : notices.length ? 'notices_found' : 'clear'
  });
  delete meta.last_check_errors;
  if (errors.length) meta.last_check_errors = errors;
  return { content: Object.assign({}, content, { meta, content_warnings: warnings }), notices, errors };
}

// ── Network and main ────────────────────────────────────────
function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    if (redirects === 0) return reject(new Error('Too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'regulatory-monitor/3.0 (open-source tool)' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return get(new URL(res.headers.location, url).href, redirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.setTimeout(30000, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}
/** Up to three attempts, because GOV.UK has returned a passing HTTP 503 before. */
async function getWithRetry(url) {
  for (let attempt = 1; ; attempt++) {
    try { return await get(url); } catch (e) {
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, attempt * 5000));
    }
  }
}

async function main() {
  const file = process.env.CONTENT_FILE;
  if (!file) throw new Error('CONTENT_FILE is not set');
  const responses = {};
  for (const src of SOURCES) {
    console.log(`Checking: ${src.name}`);
    try { responses[src.id] = await getWithRetry(src.url); } catch (e) { responses[src.id] = e; }
  }
  const result = updateContent(JSON.parse(fs.readFileSync(file, 'utf8')), responses, new Date());
  result.notices.forEach(n => console.log(`  > [${n.published}] ${n.text}`));
  result.errors.forEach(e => console.log(`::warning title=Regulatory source not checked::${e}`));
  fs.writeFileSync(file, JSON.stringify(result.content, null, 2) + '\n');
  console.log(`Done: ${result.content.meta.last_check_result}. Notices: ${result.notices.length}, errors: ${result.errors.length}, file: ${file}`);
  if (result.errors.length === SOURCES.length) { console.error('All sources failed. Check source URLs.'); process.exitCode = 1; }
}

module.exports = { SOURCES, cleanText, matchTerms, parseDate, parseRSS, parseGovUK, findRelevant, buildNotice, updateContent };
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
