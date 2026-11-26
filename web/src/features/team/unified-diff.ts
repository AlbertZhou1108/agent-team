export type UnifiedDiffLineKind = 'hunk' | 'context' | 'add' | 'del';

export interface UnifiedDiffRow {
  kind: UnifiedDiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/**
 * 将标准 git unified diff 文本解析为结构化行数组，跳过文件头元数据，
 * 准确追踪旧/新文件行号供渲染器展示。
 */
export function parseUnifiedDiff(rawDiff: string): UnifiedDiffRow[] {
  if (!rawDiff || !rawDiff.trim()) return [];
  const rows: UnifiedDiffRow[] = [];
  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\ No newline at end of file')) {
      rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      continue;
    }
    if (line === '' && index === lines.length - 1) continue;
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
    } else if (line.startsWith(' ')) {
      rows.push({ kind: 'context', oldLine, newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
    } else {
      rows.push({ kind: 'context', oldLine, newLine, text: line });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}
