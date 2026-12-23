/**
 * Pins the canonical English Bitcoin whitepaper into data/satoshi-whitepaper.json.
 *
 * Source: the Nakamoto Institute library copy of the paper
 * (github.com/NakamotoInstitute/nakamotoinstitute.org), resolved at the repository's
 * current HEAD and recorded in `pin.commit` so every spoken quote is auditable against
 * a pinned snapshot — the same discipline as fetch-satoshi-corpus.mjs.
 *
 * Only Satoshi's own 13 prose sections are kept. The bibliography ("References") is a
 * list of other authors' papers and is omitted, and the figures, code listings and
 * display equations are dropped because they cannot be read aloud. Kept separate from
 * satoshi-corpus.json so the chat retrieval and activity timeline, which both read that
 * file, keep their existing shape.
 *
 * Usage: node scripts/fetch-satoshi-whitepaper.mjs
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'NakamotoInstitute/nakamotoinstitute.org';
const RAW = `https://raw.githubusercontent.com/${REPO}/master/server/content/library/bitcoin.en.md`;
const API = `https://api.github.com/repos/${REPO}/commits/master`;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'satoshi-whitepaper.json');
const SNI = 'https://satoshi.nakamotoinstitute.org/bitcoin-whitepaper';

/**
 * The paper was announced to the cryptography mailing list at 18:10 UTC on 31 October
 * 2008; the archive records no per-section timestamps, so every section carries it.
 */
const PAPER_DATE = '2008-10-31T18:10:00Z';

const HEADERS = {
  'User-Agent': 'ask-satoshi-whitepaper-fetch',
  Accept: 'application/vnd.github+json',
};

/** Section ids the corpus must produce, in order. Anything else is a broken parse. */
const EXPECTED_IDS = [
  'whitepaper-abstract',
  'whitepaper-1',
  'whitepaper-2',
  'whitepaper-3',
  'whitepaper-4',
  'whitepaper-5',
  'whitepaper-6',
  'whitepaper-7',
  'whitepaper-8',
  'whitepaper-9',
  'whitepaper-10',
  'whitepaper-11',
  'whitepaper-12',
];

const NAMED_ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  laquo: '\u00AB', raquo: '\u00BB', middot: '\u00B7', bull: '\u2022',
  copy: '\u00A9', deg: '\u00B0', plusmn: '\u00B1', times: '\u00D7', divide: '\u00F7',
};
const fromCode = (n) => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');

function decodeEntities(text) {
  return String(text)
    .replace(/&#(\d+);/g, (_m, n) => fromCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => fromCode(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

/**
 * Read an inline LaTeX expression aloud. The paper only uses a handful of constructs in
 * its prose ("$p \gt q$", "$z$"), so this handles those plus the obvious neighbours
 * instead of attempting a TeX parser.
 */
function latexToText(expr) {
  return String(expr)
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '$1 / $2')
    .replace(/\\text\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\mathrm\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\left|\\right/g, '')
    .replace(/\\gt\b/g, '>')
    .replace(/\\lt\b/g, '<')
    .replace(/\\leq\b/g, '\u2264')
    .replace(/\\geq\b/g, '\u2265')
    .replace(/\\cdot\b/g, '\u00D7')
    .replace(/\\(?:quad|qquad)\b/g, ' ')
    .replace(/\\[;,!]/g, ' ')
    .replace(/\\[a-z]+/gi, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Turn one section's markdown body into spoken-ready plain text.
 *
 * Removed outright: figures, code listings (`<pre>` and fenced), display math (`$$…$$`)
 * and footnote markers — none of them can be read aloud, and the bibliography they
 * point into is a list of other people's work. Inline math and links keep their words.
 */
function sectionToText(body) {
  let text = String(body)
    .replace(/<figure[\s\S]*?<\/figure>/gi, '')
    .replace(/<pre[\s\S]*?<\/pre>/gi, '')
    .replace(/^```[\s\S]*?^```/gm, '')
    .replace(/\$\$[\s\S]*?\$\$/g, '')
    .replace(/<sup[\s\S]*?<\/sup>/gi, '')
    .replace(/\[\^\d+\]/g, '')
    .replace(/\$([^$\n]+)\$/g, (_m, expr) => latexToText(expr))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Markdown escapes ("80 bytes \* 6") are formatting, not text.
    .replace(/\\([\\`*_{}[\]()#+\-.!>])/g, '$1');

  // Strip only known tags. A generic `<[^>]*>` strip would also eat decoded `p > q`
  // fragments, and the lookahead keeps `<stdio.h>` intact. Block tags read as line
  // breaks; inline tags carry no text of their own.
  text = text
    .replace(
      /<\/?(?:br|div|p|li|ul|ol|tr|td|th|table|thead|tbody|blockquote|pre|code|h[1-6]|hr)(?=[\s/>])[^>]*>/gi,
      '\n',
    )
    .replace(/<\/?(?:em|strong|i|b|u|span|a|small|sub|sup)(?=[\s/>])[^>]*>/gi, '');

  return decodeEntities(text)
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ +([,.;:!?])/g, '$1') // removed <sup>/links can leave a space before punctuation
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** "1. Introduction" → 1; "Abstract" → null. The anchor text carries the ordinal. */
function sectionNumber(title) {
  const match = /^(\d+)\.\s/.exec(title);
  return match ? Number(match[1]) : null;
}

const HEADING = /<h2 id="([^"]+)"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/g;

function splitSections(markdown) {
  const headings = [...markdown.matchAll(HEADING)].map((m) => ({
    anchor: m[1],
    title: decodeEntities(m[2]).replace(/\s+/g, ' ').trim(),
    start: m.index,
    end: m.index + m[0].length,
  }));

  return headings.map((heading, i) => ({
    ...heading,
    body: markdown.slice(heading.end, i + 1 < headings.length ? headings[i + 1].start : undefined),
  }));
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
  return res.text();
}

async function main() {
  console.log('[whitepaper] resolving upstream commit…');
  const commit = await fetchJson(API);
  const sha = commit.sha;
  console.log(`[whitepaper] pinning ${REPO}@${sha.slice(0, 7)}`);

  console.log('[whitepaper] downloading bitcoin.en.md…');
  const markdown = (await fetchText(RAW)).replace(/^---[\s\S]*?---\s*/, '');

  const sections = splitSections(markdown);
  if (sections.length === 0) throw new Error('no <h2> sections found — upstream layout changed');

  const documents = [];
  for (const section of sections) {
    if (section.anchor === 'references') continue; // bibliography of other authors
    const number = sectionNumber(section.title);
    const id = number === null ? `whitepaper-${section.anchor}` : `whitepaper-${number}`;
    const text = sectionToText(section.body);
    if (text.length < 40) continue;
    documents.push({
      id,
      kind: 'whitepaper',
      title: `Bitcoin Whitepaper — ${section.title}`,
      date: PAPER_DATE,
      url: `${SNI}/#${section.anchor}`,
      text,
    });
  }

  const ids = documents.map((d) => d.id);
  const missing = EXPECTED_IDS.filter((id) => !ids.includes(id));
  const unexpected = ids.filter((id) => !EXPECTED_IDS.includes(id));
  if (documents.length !== EXPECTED_IDS.length || missing.length || unexpected.length) {
    throw new Error(
      `expected ${EXPECTED_IDS.length} sections, got ${documents.length}` +
        `${missing.length ? ` — missing ${missing.join(', ')}` : ''}` +
        `${unexpected.length ? ` — unexpected ${unexpected.join(', ')}` : ''}`,
    );
  }

  const payload = {
    pin: {
      repo: REPO,
      commit: sha,
      fetchedAt: new Date().toISOString(),
      sections: documents.length,
    },
    documents,
  };

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(
    `[whitepaper] wrote ${OUT} — ${documents.length} sections, ${documents.reduce((n, d) => n + d.text.length, 0)} chars`,
  );
}

main().catch((err) => {
  console.error(`[whitepaper] failed: ${err.message}`);
  process.exit(1);
});
