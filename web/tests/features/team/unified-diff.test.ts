import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '@/features/team/unified-diff';

describe('parseUnifiedDiff', () => {
  it('parses hunks, context, additions and deletions with accurate line numbers', () => {
    const diff = [
      'diff --git a/src/a.mjs b/src/a.mjs',
      'index 1111111..2222222 100644',
      '--- a/src/a.mjs',
      '+++ b/src/a.mjs',
      '@@ -10,3 +10,4 @@ export function demo() {',
      ' const keep = 1;',
      '-const oldVal = 2;',
      '+const nextVal = 3;',
      '+const extra = 4;',
      ' return keep;',
      '',
    ].join('\n');

    const rows = parseUnifiedDiff(diff);
    expect(rows).toEqual([
      { kind: 'hunk', oldLine: null, newLine: null, text: '@@ -10,3 +10,4 @@ export function demo() {' },
      { kind: 'context', oldLine: 10, newLine: 10, text: 'const keep = 1;' },
      { kind: 'del', oldLine: 11, newLine: null, text: 'const oldVal = 2;' },
      { kind: 'add', oldLine: null, newLine: 11, text: 'const nextVal = 3;' },
      { kind: 'add', oldLine: null, newLine: 12, text: 'const extra = 4;' },
      { kind: 'context', oldLine: 12, newLine: 13, text: 'return keep;' },
    ]);
  });

  it('returns empty array for empty or header-only diff', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
    expect(parseUnifiedDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n')).toEqual([]);
  });
});
