import { describe, expect, it } from 'vitest';
import {
  buildBrcCatalogueGrounding,
  isBrcCatalogueQuestion,
  loadBrcCatalogue,
  parseBrcCatalogue,
} from './brcCatalogue.js';

describe('isBrcCatalogueQuestion', () => {
  it('matches BRC catalogue recency, count, and category questions', () => {
    expect(isBrcCatalogueQuestion("What's the most recent BRC?")).toBe(true);
    expect(isBrcCatalogueQuestion('What is the latest BRC?')).toBe(true);
    expect(isBrcCatalogueQuestion('What are the newest BRCs?')).toBe(true);
    expect(isBrcCatalogueQuestion('What is the highest-numbered BRC?')).toBe(true);
    expect(isBrcCatalogueQuestion('How many BRCs are there?')).toBe(true);
    expect(isBrcCatalogueQuestion('What BRC categories exist?')).toBe(true);
    expect(isBrcCatalogueQuestion('What is the latest wallet BRC?')).toBe(true);
  });

  it('does not match specific BRC lookups or general BRC explanations', () => {
    expect(isBrcCatalogueQuestion('What is BRC-100?')).toBe(false);
    expect(isBrcCatalogueQuestion('What is the latest version of BRC-62?')).toBe(false);
    expect(isBrcCatalogueQuestion('Explain BRC 65')).toBe(false);
    expect(isBrcCatalogueQuestion('What is a BRC?')).toBe(false);
    expect(isBrcCatalogueQuestion('What is the latest news on BSV?')).toBe(false);
  });
});

describe('parseBrcCatalogue & buildBrcCatalogueGrounding', () => {
  it('sorts by added_at descending when per-BRC addition dates are present, even if a lower number is newer', () => {
    const dated = parseBrcCatalogue({
      generated: '2026-12-18',
      revision: 'cdad35ed6be4c1e8310770ed49f66630b338d4bc',
      count: 3,
      by_category: { payments: 1, tokens: 1, wallet: 1 },
      brcs: [
        {
          number: 370,
          id: 'BRC-370',
          title: 'Sealed 1Sat Ordinal Reveal',
          category: 'tokens',
          path: 'tokens/0370.md',
          added_at: '2026-12-01T10:00:00Z',
        },
        {
          number: 270,
          id: 'BRC-270',
          title: 'Vault-to-Vault Payments to Post-Quantum Wallet Outputs',
          category: 'payments',
          path: 'payments/0270.md',
          added_at: '2026-12-16T03:35:16Z',
        },
        {
          number: 65,
          id: 'BRC-65',
          title: 'Transaction Labels',
          category: 'wallet',
          path: 'wallet/0065.md',
          added_at: '2024-05-01T00:00:00Z',
        },
      ],
    })!;

    const g = buildBrcCatalogueGrounding(dated, "What's the most recent BRC?");
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).toContain(
      'Most recently added BRC in this snapshot: BRC-270 — Vault-to-Vault Payments to Post-Quantum Wallet Outputs (added 2026-12-16',
    );
    expect(g.evidenceText).toContain('Highest-numbered BRC in this snapshot (numbering is not strictly chronological): BRC-370');
    expect(g.citations[0]?.title).toContain('BRC-270');
    expect(g.citations[0]?.date).toBe('2026-12-16');
    expect(g.citations.every((c) => c.sourceClass === 'spec')).toBe(true);
  });

  it('refuses to claim chronological recency from BRC numbers when added_at is absent', () => {
    const undated = parseBrcCatalogue({
      generated: '2026-12-18',
      revision: 'cdad35ed6be4c1e8310770ed49f66630b338d4bc',
      count: 3,
      by_category: { wallet: 2, tokens: 1 },
      brcs: [
        { number: 65, id: 'BRC-65', title: 'Transaction Labels', category: 'wallet', path: 'wallet/0065.md' },
        { number: 370, id: 'BRC-370', title: 'Sealed 1Sat Ordinal Reveal', category: 'tokens', path: 'tokens/0370.md' },
        { number: 326, id: 'BRC-326', title: 'Wallet Failure Presentation', category: 'wallet', path: 'wallet/0326.md' },
      ],
    })!;

    const g = buildBrcCatalogueGrounding(undated, "What's the most recent BRC?");
    expect(g.mode).toBe('mcp');
    expect(g.evidenceText).toContain('DO NOT GUESS CHRONOLOGICAL RECENCY');
    expect(g.evidenceText).toContain('cannot confirm which single BRC was merged most recently chronologically');
    expect(g.evidenceText).toContain('https://github.com/bsv-blockchain/BRCs/commits/master');
    expect(g.citations.some((c) => c.url === 'https://github.com/bsv-blockchain/BRCs/commits/master')).toBe(true);
  });

  it('includes a category-specific breakdown when the question names a category', () => {
    const sample = parseBrcCatalogue({
      generated: '2026-12-18',
      count: 2,
      by_category: { wallet: 2 },
      brcs: [
        { number: 65, id: 'BRC-65', title: 'Transaction Labels', category: 'wallet', path: 'wallet/0065.md', added_at: '2024-05-01' },
        { number: 181, id: 'BRC-181', title: 'Wallet-Enforced Autonomous-Agent Spend Policy', category: 'wallet', path: 'wallet/0181.md', added_at: '2026-11-10' },
      ],
    })!;
    const g = buildBrcCatalogueGrounding(sample, 'What is the latest wallet BRC?');
    expect(g.evidenceText).toContain('MOST RECENTLY ADDED BRCs IN CATEGORY "wallet"');
    expect(g.evidenceText).toContain('BRC-181: Wallet-Enforced Autonomous-Agent Spend Policy (added 2026-11-10)');
  });

  it('loads the installed bsv-aio-mcp BRC index', () => {
    const live = loadBrcCatalogue();
    expect(live).not.toBeNull();
    expect(live!.count).toBeGreaterThan(200);
    expect(live!.brcs.length).toBeGreaterThan(200);
  });
});
