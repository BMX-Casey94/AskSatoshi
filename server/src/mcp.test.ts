import { describe, expect, it } from 'vitest';
import { parseIndexStatus } from './mcp.js';

describe('parseIndexStatus', () => {
  it('reads the snapshot fields from a get_index_status payload', () => {
    const s = parseIndexStatus(
      {
        status: 'ready',
        sha: 'abc',
        brc_revision: 'cdad35ed6be4c1e8310770ed49f66630b338d4bc',
        fetched_at: '2026-12-18',
        counts: { brcs: 273, essays: 1 },
        policy_version: 'x',
      },
      '1.4.1',
    );
    expect(s).toEqual({
      version: '1.4.1',
      status: 'ready',
      brcRevision: 'cdad35ed6be4c1e8310770ed49f66630b338d4bc',
      fetchedAt: '2026-12-18',
      brcs: 273,
      sha: 'abc',
    });
  });

  it('returns nulls, and never throws, for missing or malformed payloads', () => {
    const empty = {
      version: null,
      status: null,
      brcRevision: null,
      fetchedAt: null,
      brcs: null,
      sha: null,
    };
    expect(parseIndexStatus(undefined, null)).toEqual(empty);
    expect(parseIndexStatus('nope', null)).toEqual(empty);
    expect(parseIndexStatus({ counts: 'x', brc_revision: 5 }, null)).toEqual(empty);
  });
});
