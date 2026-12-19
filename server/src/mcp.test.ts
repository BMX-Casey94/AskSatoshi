import { describe, expect, it } from 'vitest';
import { latestSnapshotDate, parseIndexStatus } from './mcp.js';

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

describe('latestSnapshotDate', () => {
  it('picks the newest date across corpus timestamps and the MCP YYYY-MM-DD pin', () => {
    expect(
      latestSnapshotDate([
        '2026-10-28T15:20:54.914Z',
        '2026-10-28T15:24:10.575Z',
        '2026-10-28T16:34:42.721Z',
        '2026-12-19',
      ]),
    ).toBe('2026-12-19');
  });

  it('ignores missing or malformed values without letting junk out-sort ISO dates', () => {
    expect(latestSnapshotDate([undefined, null, 'unknown', '2026-10-28T16:34:42.721Z'])).toBe(
      '2026-10-28T16:34:42.721Z',
    );
    expect(latestSnapshotDate([undefined, null, 'nope'])).toBeUndefined();
  });
});
