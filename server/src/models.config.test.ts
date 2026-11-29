import { describe, expect, it } from 'vitest';
import {
  configuredTiers,
  eligibleTiers,
  evidenceBudgetFor,
  FREE_EVIDENCE_CHARS,
  FREE_HISTORY_BUDGET,
  FREE_MAX_OUTPUT_TOKENS,
  historyBudgetFor,
  PAID_HISTORY_BUDGET,
  PAID_MAX_OUTPUT_TOKENS,
} from './models.config.js';

const allKeys = { gemini: 'g', groq: 'q', openrouter: 'o' };

describe('model chain configuration', () => {
  it('includes only tiers whose provider key is configured', () => {
    const ids = configuredTiers({ gemini: 'g' }).map((t) => t.id);
    expect(ids).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash']);
  });

  it('leads with the paid OpenRouter workhorse, then a paid non-Google backup, then free tiers', () => {
    const ids = eligibleTiers(allKeys, false).map((t) => t.id);
    expect(ids).toEqual([
      'openrouter-flash',
      'openrouter-deepseek-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'groq-gpt-oss-120b',
      'openrouter-nemotron-super',
      'openrouter-glm-5.2',
      'openrouter-gemma-4-31b',
    ]);
  });

  it('marks both paid tiers non-free and every overflow tier free', () => {
    const byId = new Map(eligibleTiers(allKeys, false).map((t) => [t.id, t]));
    expect(byId.get('openrouter-flash')!.free).toBeUndefined();
    expect(byId.get('openrouter-deepseek-flash')!.free).toBeUndefined();
    expect(byId.get('gemini-3.6-flash')!.free).toBe(true);
    expect(byId.get('groq-gpt-oss-120b')!.free).toBe(true);
    expect(byId.get('openrouter-nemotron-super')!.free).toBe(true);
  });

  it('caps output lower on free tiers than on the paid tiers', () => {
    const byId = new Map(eligibleTiers(allKeys, false).map((t) => [t.id, t]));
    expect(byId.get('openrouter-flash')!.maxOutputTokens).toBe(PAID_MAX_OUTPUT_TOKENS);
    expect(byId.get('openrouter-deepseek-flash')!.maxOutputTokens).toBe(PAID_MAX_OUTPUT_TOKENS);
    expect(byId.get('groq-gpt-oss-120b')!.maxOutputTokens).toBe(FREE_MAX_OUTPUT_TOKENS);
    expect(PAID_MAX_OUTPUT_TOKENS).toBeGreaterThan(FREE_MAX_OUTPUT_TOKENS);
  });

  it('excludes vision-only tiers from text requests', () => {
    const ids = eligibleTiers(allKeys, false).map((t) => t.id);
    expect(ids).not.toContain('groq-qwen3.6-27b');
  });

  it('restricts image requests to vision-capable tiers, in failover order', () => {
    // Paid Gemini flash-lite, then free Gemini, Groq's vision preview, then free Gemma.
    // Text-only backups (DeepSeek, gpt-oss, Nemotron, GLM) never see the image.
    expect(eligibleTiers(allKeys, true).map((t) => t.id)).toEqual([
      'openrouter-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'groq-qwen3.6-27b',
      'openrouter-gemma-4-31b',
    ]);
    expect(eligibleTiers(allKeys, true).every((t) => t.vision)).toBe(true);
    expect(eligibleTiers({ openrouter: 'o' }, true).map((t) => t.id)).toEqual([
      'openrouter-flash',
      'openrouter-gemma-4-31b',
    ]);
    expect(eligibleTiers({ gemini: 'g' }, true).map((t) => t.id)).toEqual([
      'gemini-3.6-flash',
      'gemini-3.5-flash',
    ]);
    expect(eligibleTiers({ groq: 'q' }, true).map((t) => t.id)).toEqual(['groq-qwen3.6-27b']);
  });

  it('returns an empty chain when nothing is configured', () => {
    expect(eligibleTiers({}, false)).toEqual([]);
  });
});

describe('evidence budget', () => {
  it('trims evidence for free tiers and gives paid tiers the full block', () => {
    const byId = new Map(eligibleTiers(allKeys, false).map((t) => [t.id, t]));
    expect(evidenceBudgetFor(byId.get('groq-gpt-oss-120b'))).toBe(FREE_EVIDENCE_CHARS);
    expect(evidenceBudgetFor(byId.get('openrouter-flash'))).toBeUndefined();
    expect(evidenceBudgetFor(undefined)).toBeUndefined();
  });
});

describe('history budget', () => {
  it('keeps free tiers compact and gives paid 1M-context tiers deeper chat memory', () => {
    const byId = new Map(eligibleTiers(allKeys, false).map((t) => [t.id, t]));
    expect(historyBudgetFor(byId.get('groq-gpt-oss-120b'))).toEqual(FREE_HISTORY_BUDGET);
    expect(historyBudgetFor(byId.get('openrouter-flash'))).toEqual(PAID_HISTORY_BUDGET);
    expect(PAID_HISTORY_BUDGET.maxMessages).toBeGreaterThan(FREE_HISTORY_BUDGET.maxMessages);
    expect(PAID_HISTORY_BUDGET.maxChars).toBeGreaterThan(FREE_HISTORY_BUDGET.maxChars);
  });
});
