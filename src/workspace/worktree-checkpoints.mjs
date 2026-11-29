/**
 * 受管 Worktree 隐藏 Git 引用存档点与只读 Diff 审阅（ADR 0017）：
 * - 三平台中性：所有 git 命令一律通过 execFileSync 参数数组执行，绝不走 shell 拼接；
 * - 隐藏快照命名空间：refs/agent-team/checkpoints/<groupId>/<memberId>/<checkpointId>，
 *   通过临时 GIT_INDEX_FILE 捕获含未跟踪文件的完整工作树，绝不污染成员分支 HEAD 与 index；
 * - 强受管 Worktree 边界：强制验证 .git 链接文件、show-toplevel 等于 worktreePath 且绝不等于主工作区；
 * - 只读 Diff 审阅使用 --literal-pathspecs + -z（兼容中文路径与重命名）并严格拦截越界、二进制与超大载荷。
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { assertWorktreeUsable } from './worktree.mjs';

export const CHECKPOINT_REF_PREFIX = 'refs/agent-team/checkpoints';
export const MAX_DIFF_BYTES = 256 * 1024;
export const MAX_DIFF_LINES = 4000;
const BINARY_PROBE_BYTES = 8192;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function sanitizeRefSegment(value, fallback = 'item') {
  const cleaned = String(value ?? '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.\.+/g, '.')
    .slice(0, 64);
  return cleaned || fallback;
}

export function checkpointRefName(groupId, memberId, checkpointId) {
  return `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(groupId, 'group')}/${sanitizeRefSegment(memberId, 'member')}/${sanitizeRefSegment(checkpointId, 'cp')}`;
}

export function memberCheckpointRefPrefix(groupId, memberId) {
  return `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(groupId, 'group')}/${sanitizeRefSegment(memberId, 'member')}/`;
}

export function groupCheckpointRefPrefix(groupId) {
  return `${CHECKPOINT_REF_PREFIX}/${sanitizeRefSegment(groupId, 'group')}/`;
}

function runGit(cwd, args, { env = process.env, maxBuffer = 8 * 1024 * 1024, literalPathspecs = false } = {}) {
  try {
    const prefix = literalPathspecs ? ['--literal-pathspecs', '-C', cwd] : ['-C', cwd];
    return execFileSync('git', [...prefix, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
      maxBuffer,
    });
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : '';
    const detail = stderr || stdout || error?.message || 'git 命令执行失败';
    const wrapped = new Error(detail);
    wrapped.cause = error;
    throw wrapped;
  }
}

function safeRealpath(targetPath) {
  const resolved = resolve(targetPath);
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(resolved)
      : realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sameCanonicalPath(left, right) {
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function isInsideRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSafeRepoRelativePath(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('-') || trimmed.startsWith(':') || isAbsolute(trimmed)) return false;
  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.endsWith('/') || normalized.split('/').includes('..')) return false;
  return true;
}

/**
 * 强校验受管独立 worktree 身份：防止目录内 .git 文件缺失时 git 向上回溯命中宿主主仓库，
 * 从而确保 capture / restore 绝不可能对共享主工作区执行任何破坏性操作。
 */
export function assertIsolatedLinkedWorktree(repoRoot, worktreePath) {
  assertWorktreeUsable(worktreePath);
  const dotGitPath = join(worktreePath, '.git');
  if (!existsSync(dotGitPath) || !statSync(dotGitPath).isFile()) {
    throw httpError(400, '成员 worktree 缺少有效的 .git 链接文件，已拒绝操作（绝不回退主工作区）');
  }
  const worktreeReal = safeRealpath(worktreePath);
  const repoReal = safeRealpath(repoRoot);
  if (sameCanonicalPath(worktreeReal, repoReal)) {
    throw httpError(400, '目标路径指向共享主工作区，禁止执行 worktree 快照或回滚操作');
  }
  const topLevel = safeRealpath(runGit(worktreePath, ['rev-parse', '--show-toplevel']).trim());
  if (!sameCanonicalPath(topLevel, worktreeReal)) {
    throw httpError(400, '成员 worktree 根目录校验不一致，已拒绝操作（绝不回退主工作区）');
  }
}

function probeFileBinaryAndLines(fullPath) {
  const stat = statSync(fullPath);
  if (!stat.isFile()) return { isFile: false, isBinary: false, tooLarge: false, lineCount: 0, size: 0 };
  const fd = openSync(fullPath, 'r');
  try {
    const readLen = Math.min(stat.size, MAX_DIFF_BYTES);
    const probeLen = Math.min(stat.size, BINARY_PROBE_BYTES);
    const probe = Buffer.alloc(probeLen);
    if (probeLen > 0) readSync(fd, probe, 0, probeLen, 0);
    if (probe.includes(0)) {
      return { isFile: true, isBinary: true, tooLarge: false, lineCount: 0, size: stat.size };
    }
    const contentBuf = Buffer.alloc(readLen);
    if (readLen > 0) readSync(fd, contentBuf, 0, readLen, 0);
    if (contentBuf.includes(0)) {
      return { isFile: true, isBinary: true, tooLarge: false, lineCount: 0, size: stat.size };
    }
    const text = contentBuf.toString('utf8');
    const lines = text.length === 0 ? [] : text.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const truncatedByBytes = stat.size > MAX_DIFF_BYTES;
    return {
      isFile: true,
      isBinary: false,
      tooLarge: truncatedByBytes || lines.length > MAX_DIFF_LINES,
      truncatedByBytes,
      lineCount: lines.length,
      size: stat.size,
      text,
      lines,
    };
  } finally {
    closeSync(fd);
  }
}

function gitRefValid(repoRoot, ref) {
  if (!repoRoot || !existsSync(repoRoot) || !ref) return false;
  try {
    execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', ref], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function assertCheckpointObjectsValid({ repoRoot, refName, commitSha, treeSha, baseHeadSha }) {
  if (!gitRefValid(repoRoot, refName) && !gitRefValid(repoRoot, `${commitSha}^{commit}`)) {
    throw httpError(404, '目标存档点的 Git 快照对象已不存在，无法回滚');
  }
  if (!gitRefValid(repoRoot, `${treeSha}^{tree}`)) {
    throw httpError(404, '目标存档点的 Git 树对象已缺失，无法回滚');
  }
  if (!gitRefValid(repoRoot, `${baseHeadSha}^{commit}`)) {
    throw httpError(404, '目标存档点的基线提交已不存在，无法回滚');
  }
}

/**
 * 为受管 worktree 捕获完整工作树快照（已跟踪修改 + 暂存区 + 未跟踪文件），
 * 全程使用临时 GIT_INDEX_FILE，零修改 worktree 自己的 index 与分支 HEAD。
 * 仅当 treeSha 与 baseHeadSha 同时未变时才跳过写入（避免成员仅执行 git commit 时漏记新 HEAD）。
 */
export function captureWorktreeSnapshot({
  repoRoot,
  worktreePath,
  refName,
  message = 'worktree checkpoint',
  previousTreeSha = null,
  previousBaseHeadSha = null,
}) {
  assertIsolatedLinkedWorktree(repoRoot, worktreePath);
  const headSha = runGit(worktreePath, ['rev-parse', 'HEAD']).trim();
  const tempIndex = join(tmpdir(), `agent-team-cp-idx-${randomUUID()}`);
  const indexEnv = { ...process.env, GIT_INDEX_FILE: tempIndex };
  let treeSha;
  let changedFilesCount;
  try {
    runGit(worktreePath, ['read-tree', headSha], { env: indexEnv });
    runGit(worktreePath, ['add', '-A'], { env: indexEnv });
    treeSha = runGit(worktreePath, ['write-tree'], { env: indexEnv }).trim();
    if (previousTreeSha && treeSha === previousTreeSha && (!previousBaseHeadSha || headSha === previousBaseHeadSha)) {
      return { skipped: true, treeSha, baseHeadSha: headSha };
    }
    const compareTarget = previousTreeSha || `${headSha}^{tree}`;
    try {
      const diffNames = runGit(repoRoot, ['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', compareTarget, treeSha]);
      changedFilesCount = diffNames ? diffNames.split('\0').filter(Boolean).length : 0;
    } catch {
      changedFilesCount = 0;
    }
  } finally {
    try { rmSync(tempIndex, { force: true }); } catch { /* 清理临时索引失败不影响主流程 */ }
  }

  const commitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Agent Team',
    GIT_AUTHOR_EMAIL: 'checkpoint@agent-team.local',
    GIT_COMMITTER_NAME: 'Agent Team',
    GIT_COMMITTER_EMAIL: 'checkpoint@agent-team.local',
  };
  const commitSha = runGit(
    repoRoot,
    ['commit-tree', treeSha, '-p', headSha, '-m', String(message || 'worktree checkpoint')],
    { env: commitEnv },
  ).trim();
  runGit(repoRoot, ['update-ref', refName, commitSha]);
  return {
    skipped: false,
    refName,
    commitSha,
    treeSha,
    baseHeadSha: headSha,
    changedFilesCount,
  };
}

/**
 * 将受管 worktree 精确恢复到指定存档点：
 * 1. 强制核验受管 linked worktree 与目标快照对象有效性；
 * 2. 若分支 HEAD 与存档点基线不一致，安全重置分支到 baseHeadSha；
 * 3. 用 read-tree --reset -u 恢复完整树（含当时未跟踪文件），再 clean -fd 清除多余新文件；
 * 4. reset --mixed baseHeadSha 使索引回到 HEAD，工作树保持快照时的精确文件状态。
 */
export function restoreWorktreeSnapshot({ repoRoot, worktreePath, refName, commitSha, treeSha, baseHeadSha }) {
  assertIsolatedLinkedWorktree(repoRoot, worktreePath);
  assertCheckpointObjectsValid({ repoRoot, refName, commitSha, treeSha, baseHeadSha });
  const currentHead = runGit(worktreePath, ['rev-parse', 'HEAD']).trim();
  if (currentHead !== baseHeadSha) {
    runGit(worktreePath, ['-c', 'core.autocrlf=false', 'reset', '--hard', baseHeadSha]);
  }
  runGit(worktreePath, ['-c', 'core.autocrlf=false', 'read-tree', '--reset', '-u', treeSha]);
  runGit(worktreePath, ['clean', '-fd']);
  runGit(worktreePath, ['reset', '--mixed', baseHeadSha]);
  return {
    restored: true,
    headCommit: runGit(worktreePath, ['rev-parse', '--short', 'HEAD']).trim(),
    treeSha,
  };
}

export function deleteCheckpointRef(repoRoot, refName) {
  if (!repoRoot || !existsSync(repoRoot) || !refName) return false;
  try {
    runGit(repoRoot, ['update-ref', '-d', refName]);
    return true;
  } catch {
    return false;
  }
}

export function deleteCheckpointRefsByPrefix(repoRoot, prefix) {
  if (!repoRoot || !existsSync(repoRoot) || !prefix) return 0;
  try {
    const out = runGit(repoRoot, ['for-each-ref', '--format=%(refname)', prefix]).trim();
    if (!out) return 0;
    const refs = out.split(/\r?\n/).filter(Boolean);
    let removed = 0;
    for (const ref of refs) {
      if (deleteCheckpointRef(repoRoot, ref)) removed += 1;
    }
    return removed;
  } catch {
    return 0;
  }
}

/** 解析 `git diff --name-status --find-renames -z`（完整支持中文路径与重命名配对）。 */
function parseNameStatusZ(output) {
  const map = new Map();
  const tokens = String(output ?? '').split('\0');
  let index = 0;
  while (index < tokens.length) {
    const code = tokens[index];
    if (!code) { index += 1; continue; }
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const nextPath = tokens[index + 2] ?? '';
      if (nextPath) map.set(nextPath, 'renamed');
      index += 3;
    } else {
      const path = tokens[index + 1] ?? '';
      if (path) {
        const status = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified';
        map.set(path, status);
      }
      index += 2;
    }
  }
  return map;
}

/** 解析 `git diff --numstat --find-renames -z`（重命名记录形如 `add\tdel\t\0old\0new\0`）。 */
function parseNumstatZ(output, statusMap) {
  const files = [];
  const tokens = String(output ?? '').split('\0');
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) { index += 1; continue; }
    const tab1 = token.indexOf('\t');
    const tab2 = tab1 >= 0 ? token.indexOf('\t', tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) { index += 1; continue; }
    const addRaw = token.slice(0, tab1);
    const delRaw = token.slice(tab1 + 1, tab2);
    let path = token.slice(tab2 + 1);
    if (path === '') {
      // Rename/copy entry in -z mode: next two NUL tokens are oldPath and newPath.
      path = tokens[index + 2] ?? '';
      index += 3;
    } else {
      index += 1;
    }
    if (!path) continue;
    const isBinary = addRaw === '-' || delRaw === '-';
    files.push({
      path,
      status: statusMap.get(path) ?? 'modified',
      additions: isBinary ? 0 : (Number(addRaw) || 0),
      deletions: isBinary ? 0 : (Number(delRaw) || 0),
      isBinary,
      tooLarge: false,
    });
  }
  return files;
}

function truncateUnifiedDiff(rawDiff) {
  const text = String(rawDiff ?? '');
  const lines = text.split(/\r?\n/);
  const byteSize = Buffer.byteLength(text, 'utf8');
  if (byteSize <= MAX_DIFF_BYTES && lines.length <= MAX_DIFF_LINES) {
    return { diff: text, truncated: false, byteSize, lineCount: lines.length };
  }
  const kept = [];
  let bytes = 0;
  for (const line of lines) {
    if (kept.length >= MAX_DIFF_LINES) break;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + lineBytes > MAX_DIFF_BYTES) break;
    kept.push(line);
    bytes += lineBytes;
  }
  return { diff: kept.join('\n'), truncated: true, byteSize, lineCount: lines.length };
}

function formatUntrackedUnifiedDiff(filePath, probe) {
  const header = [
    `diff --git a/${filePath} b/${filePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${filePath}`,
  ];
  if (!probe.lines || !probe.lines.length) {
    return { diff: header.join('\n'), truncated: Boolean(probe.truncatedByBytes), byteSize: probe.size ?? 0, lineCount: 0 };
  }
  const hunk = [`@@ -0,0 +1,${probe.lines.length} @@`, ...probe.lines.map(line => `+${line}`)];
  const result = truncateUnifiedDiff([...header, ...hunk].join('\n'));
  return { ...result, truncated: result.truncated || Boolean(probe.truncatedByBytes) };
}

function resolveGitReviewTarget({ workspace, target = 'workspace', member = null, scope = 'all', fromRef = null, toRef = null }) {
  if (!workspace || !existsSync(workspace)) {
    return { isGitRepo: false, reason: '团队工作目录不存在' };
  }
  if (target === 'workspace') {
    let topLevel;
    try {
      topLevel = runGit(workspace, ['rev-parse', '--show-toplevel']).trim();
    } catch {
      return { isGitRepo: false, reason: '当前团队工作目录不是 Git 仓库' };
    }
    if (!topLevel || !gitRefValid(workspace, 'HEAD')) {
      return { isGitRepo: false, reason: '当前 Git 仓库尚无初始提交（HEAD）' };
    }
    const branch = (() => {
      try { return runGit(workspace, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch { return null; }
    })();
    const headCommit = runGit(workspace, ['rev-parse', '--short', 'HEAD']).trim();
    return {
      isGitRepo: true,
      targetDir: workspace,
      repoRoot: topLevel,
      branch,
      headCommit,
      baseCommit: headCommit,
      baseRef: fromRef || 'HEAD',
      toRef: toRef || null,
      readOnly: true,
      relativeScope: !sameCanonicalPath(safeRealpath(topLevel), safeRealpath(workspace)),
    };
  }

  if (!member || member.workspace_mode !== 'worktree' || !member.worktree_path) {
    throw httpError(400, '目标成员未启用 git worktree 隔离');
  }
  if (!existsSync(member.worktree_path)) {
    return { isGitRepo: false, reason: '成员 worktree 目录不存在或已失效' };
  }
  let topLevel;
  try {
    topLevel = runGit(workspace, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    return { isGitRepo: false, reason: '团队主工作区不是有效 Git 仓库' };
  }
  try {
    assertIsolatedLinkedWorktree(topLevel, member.worktree_path);
  } catch (error) {
    return { isGitRepo: false, reason: error.message };
  }
  const headCommit = runGit(member.worktree_path, ['rev-parse', '--short', 'HEAD']).trim();
  let mergeBase;
  if (member.worktree_branch && gitRefValid(topLevel, `refs/heads/${member.worktree_branch}`)) {
    try {
      mergeBase = runGit(topLevel, ['merge-base', 'HEAD', member.worktree_branch]).trim();
    } catch {
      mergeBase = runGit(member.worktree_path, ['rev-parse', 'HEAD']).trim();
    }
  } else {
    mergeBase = runGit(member.worktree_path, ['rev-parse', 'HEAD']).trim();
  }
  const baseRef = fromRef || (scope === 'uncommitted' ? 'HEAD' : mergeBase);
  return {
    isGitRepo: true,
    targetDir: member.worktree_path,
    repoRoot: topLevel,
    branch: member.worktree_branch ?? null,
    headCommit,
    baseCommit: mergeBase.slice(0, 12),
    baseRef,
    toRef: toRef || null,
    readOnly: false,
    relativeScope: false,
  };
}

/** 只读巡检工作区或受管 worktree 的变更文件清单（非 Git 目录返回 isGitRepo: false，绝不 500）。 */
export function inspectGitReview({ workspace, target = 'workspace', member = null, scope = 'all', fromRef = null, toRef = null }) {
  const ctx = resolveGitReviewTarget({ workspace, target, member, scope, fromRef, toRef });
  if (!ctx.isGitRepo) {
    return {
      isGitRepo: false,
      target,
      readOnly: target === 'workspace',
      reason: ctx.reason,
      branch: null,
      headCommit: null,
      baseCommit: null,
      files: [],
    };
  }
  const diffRange = ctx.toRef ? [ctx.baseRef, ctx.toRef] : [ctx.baseRef];
  const relativeFlags = ctx.relativeScope ? ['--relative'] : [];
  const scopeTail = ctx.relativeScope ? ['--', '.'] : [];
  const nameStatus = runGit(ctx.targetDir, ['diff', '--name-status', '--find-renames', '-z', ...relativeFlags, ...diffRange, ...scopeTail]);
  const numstat = runGit(ctx.targetDir, ['diff', '--numstat', '--find-renames', '-z', ...relativeFlags, ...diffRange, ...scopeTail]);
  const statusMap = parseNameStatusZ(nameStatus);
  const files = parseNumstatZ(numstat, statusMap);

  // 仅当对比目标包含当前工作树（未指定固定 toRef）时，把未跟踪文件也并入变更清单。
  if (!ctx.toRef) {
    const trackedSet = new Set(files.map(item => item.path));
    const untrackedRaw = runGit(ctx.targetDir, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']);
    const untracked = untrackedRaw ? untrackedRaw.split('\0').filter(Boolean) : [];
    const targetReal = safeRealpath(ctx.targetDir);
    for (const relPath of untracked) {
      if (trackedSet.has(relPath) || !isSafeRepoRelativePath(relPath)) continue;
      const fullPath = resolve(ctx.targetDir, relPath);
      if (!existsSync(fullPath)) continue;
      const real = safeRealpath(fullPath);
      if (!isInsideRoot(targetReal, real)) continue;
      try {
        const probe = probeFileBinaryAndLines(real);
        if (!probe.isFile) continue;
        files.push({
          path: relPath,
          status: 'untracked',
          additions: probe.lineCount,
          deletions: 0,
          isBinary: probe.isBinary,
          tooLarge: probe.tooLarge,
        });
      } catch { /* 跳过不可读临时条目 */ }
    }
  }

  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    isGitRepo: true,
    target,
    readOnly: ctx.readOnly,
    reason: null,
    branch: ctx.branch,
    headCommit: ctx.headCommit,
    baseCommit: ctx.baseCommit,
    files,
  };
}

/** 按需读取单个文件的 Unified Diff，严格拦截路径穿越、pathspec 魔法语法、目录、二进制与超长截断。 */
export function inspectGitReviewFile({ workspace, target = 'workspace', member = null, filePath, scope = 'all', fromRef = null, toRef = null }) {
  if (!isSafeRepoRelativePath(filePath)) {
    throw httpError(400, '文件路径无效或存在越界风险');
  }
  const normalizedPath = filePath.trim().replace(/\\/g, '/');
  const ctx = resolveGitReviewTarget({ workspace, target, member, scope, fromRef, toRef });
  if (!ctx.isGitRepo) {
    throw httpError(400, ctx.reason || '当前目录不是有效 Git 仓库');
  }

  // 若未指定固定 toRef 且工作树内对应路径是目录（而非普通文件），立即拒绝，防止 git diff 展开整个目录或误读目录。
  if (!ctx.toRef) {
    const candidateFull = resolve(ctx.targetDir, normalizedPath);
    if (existsSync(candidateFull)) {
      const targetReal = safeRealpath(ctx.targetDir);
      const candidateReal = safeRealpath(candidateFull);
      if (!isInsideRoot(targetReal, candidateReal)) throw httpError(403, '文件路径超出工作区边界');
      if (!statSync(candidateReal).isFile()) throw httpError(400, '目标路径不是可审阅的常规文件');
    }
    const untrackedRaw = runGit(
      ctx.targetDir,
      ['ls-files', '--others', '--exclude-standard', '-z', '--', normalizedPath],
      { literalPathspecs: true },
    );
    const untrackedMatches = untrackedRaw ? untrackedRaw.split('\0').filter(Boolean) : [];
    if (untrackedMatches.includes(normalizedPath)) {
      const targetReal = safeRealpath(ctx.targetDir);
      const fullPath = resolve(ctx.targetDir, normalizedPath);
      if (!existsSync(fullPath)) throw httpError(404, '目标文件不存在');
      const real = safeRealpath(fullPath);
      if (!isInsideRoot(targetReal, real)) throw httpError(403, '文件路径超出工作区边界');
      const probe = probeFileBinaryAndLines(real);
      if (!probe.isFile) throw httpError(400, '仅支持查看普通文件的差异');
      if (probe.isBinary) {
        return { path: normalizedPath, status: 'untracked', isBinary: true, truncated: false, diff: '' };
      }
      const formatted = formatUntrackedUnifiedDiff(normalizedPath, probe);
      return {
        path: normalizedPath,
        status: 'untracked',
        isBinary: false,
        truncated: formatted.truncated,
        diff: formatted.diff,
      };
    }
  }

  const diffRange = ctx.toRef ? [ctx.baseRef, ctx.toRef] : [ctx.baseRef];
  const relativeFlags = ctx.relativeScope ? ['--relative'] : [];
  const rawDiff = runGit(
    ctx.targetDir,
    ['diff', '--no-color', '--unified=3', ...relativeFlags, ...diffRange, '--', normalizedPath],
    { literalPathspecs: true },
  );
  const isBinary = /^Binary files .+ differ$/m.test(rawDiff) || /^GIT binary patch$/m.test(rawDiff);
  if (isBinary) {
    return { path: normalizedPath, status: 'modified', isBinary: true, truncated: false, diff: '' };
  }
  const truncated = truncateUnifiedDiff(rawDiff);
  return {
    path: normalizedPath,
    status: 'modified',
    isBinary: false,
    truncated: truncated.truncated,
    diff: truncated.diff,
  };
}
