import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexSandboxConfig } from '../../hosts/policies.mjs';
import { MAX_FILE_PREVIEW_BYTES, previewGroupTextFile } from '../../workspace/file-preview.mjs';
import { getWorkflowTemplate, listWorkflowTemplates, normalizeWorkflowTemplateId, workflowPromptHint } from '../../workspace/workflow-templates.mjs';
import { assertWorktreeUsable, createMemberWorktree, gitCommonDirForWorktree, inspectGitRepoForWorktree, inspectMemberWorktree, mergeMemberWorktree, removeMemberWorktree, rollbackCreatedWorktrees, worktreeGitWritableRoots } from '../../workspace/worktree.mjs';
import {
  assertIsolatedLinkedWorktree,
  captureWorktreeSnapshot,
  checkpointRefName,
  deleteCheckpointRefsByPrefix,
  inspectGitReview,
  inspectGitReviewFile,
  memberCheckpointRefPrefix,
  restoreWorktreeSnapshot,
} from '../../workspace/worktree-checkpoints.mjs';
import { nodeRunner } from '../../runtime.mjs';
import { mcpConfig } from '../../host-runtime/process.mjs';
import { directText } from '../../cli.mjs';
import { homeWorkbench } from '../../productivity.mjs';
import { busScenario } from '../support/fixture.mjs';
import { fileURLToPath } from 'node:url';
import { AGENT_CHECKS, formatHookContext, formatHostHookOutput, matchAgentChecks } from '../../../scripts/agent-checks.mjs';

describe('worktree-and-templates', () => {
const canonicalPath = (target) => (
  typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target)
);

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-wt-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(repo, 'README.md'), '# Repo\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ }
  });
  return { root, repo, dataDir };
}

test('workflow template registry validates ids and exposes delivery conventions without locks', () => {
  const templates = listWorkflowTemplates();
  assert.deepEqual(templates.map(item => item.id), ['standard-dev', 'quick-fix']);
  assert.equal(normalizeWorkflowTemplateId(null), null);
  assert.equal(normalizeWorkflowTemplateId('none'), null);
  assert.equal(normalizeWorkflowTemplateId('  standard-dev '), 'standard-dev');
  assert.throws(() => normalizeWorkflowTemplateId('unknown-flow'), /未知研发工作流模板/);
  assert.ok(getWorkflowTemplate('standard-dev')?.charter.includes('大文档路径交付'));
  assert.match(workflowPromptHint('standard-dev'), /只传「核心结论 \+ 文件路径/);
  assert.equal(workflowPromptHint(null), '');
});

test('inspectGitRepoForWorktree rejects non-git, subdirectory and empty HEAD repositories', t => {
  const nonGit = mkdtempSync(join(tmpdir(), 'non-git-'));
  const emptyGit = mkdtempSync(join(tmpdir(), 'empty-git-'));
  t.after(() => {
    try { rmSync(nonGit, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(emptyGit, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  assert.throws(() => inspectGitRepoForWorktree(nonGit), /有效的 Git 仓库根目录/);

  git(emptyGit, ['init']);
  assert.throws(() => inspectGitRepoForWorktree(emptyGit), /初始提交/);

  const { repo } = makeGitRepo(t);
  const sub = join(repo, 'nested');
  mkdirSync(sub, { recursive: true });
  assert.throws(() => inspectGitRepoForWorktree(sub), /根目录/);
});

test('create, isolate writes, protected merge, conflict abort and conservative removal behave safely', t => {
  const { repo, dataDir } = makeGitRepo(t);
  const repoInfo = inspectGitRepoForWorktree(repo);
  const reserved = new Set();

  const wtA = createMemberWorktree({
    dataDir, groupId: 'group-12345678', memberId: 'member-aaaa', memberName: '前端开发',
    repoInfo, reservedBranches: reserved,
  });
  const wtB = createMemberWorktree({
    dataDir, groupId: 'group-12345678', memberId: 'member-bbbb', memberName: '后端开发',
    repoInfo, reservedBranches: reserved,
  });

  assert.notEqual(wtA.worktreePath, wtB.worktreePath);
  assert.notEqual(wtA.worktreeBranch, wtB.worktreeBranch);
  assert.ok(wtA.worktreeBranch.startsWith('agent-team/group123-'));
  assert.ok(gitCommonDirForWorktree(wtA.worktreePath));
  assert.equal(gitCommonDirForWorktree(repo), null);

  // 并发写入各自 worktree 互不污染，也不污染主仓库工作区。
  writeFileSync(join(wtA.worktreePath, 'a.txt'), 'from A\n');
  writeFileSync(join(wtB.worktreePath, 'b.txt'), 'from B\n');
  assert.equal(existsSync(join(repo, 'a.txt')), false);
  assert.equal(existsSync(join(wtB.worktreePath, 'a.txt')), false);

  // 有未提交修改时拒绝直接合入、拒绝普通删除（保守保留）。
  assert.throws(() => mergeMemberWorktree({ repoRoot: repo, ...wtA, branch: wtA.worktreeBranch }), /未提交/);
  const retainedDirty = removeMemberWorktree({
    dataDir, repoRoot: repo, worktreePath: wtA.worktreePath, branch: wtA.worktreeBranch,
  });
  assert.equal(retainedDirty.retained, true);
  assert.equal(existsSync(wtA.worktreePath), true);

  // wtA 提交后仍未合并：普通移除保守保留；脏主工作区拒合。
  git(wtA.worktreePath, ['add', 'a.txt']);
  git(wtA.worktreePath, ['commit', '-m', 'add a']);
  writeFileSync(join(repo, 'untracked.tmp'), 'dirty main\n');
  assert.throws(() => mergeMemberWorktree({ repoRoot: repo, worktreePath: wtA.worktreePath, branch: wtA.worktreeBranch }), /主工作区/);
  rmSync(join(repo, 'untracked.tmp'));

  const retainedAhead = removeMemberWorktree({
    dataDir, repoRoot: repo, worktreePath: wtA.worktreePath, branch: wtA.worktreeBranch,
  });
  assert.equal(retainedAhead.retained, true);
  assert.equal(retainedAhead.aheadCount, 1);

  // 合入主分支成功后，wtA 未合并计数归零，随后可自动安全清理。
  const merged = mergeMemberWorktree({ repoRoot: repo, worktreePath: wtA.worktreePath, branch: wtA.worktreeBranch });
  assert.equal(merged.merged, true);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'from A\n');
  const cleanedAfterMerge = removeMemberWorktree({
    dataDir, repoRoot: repo, worktreePath: wtA.worktreePath, branch: wtA.worktreeBranch,
  });
  assert.equal(cleanedAfterMerge.removed, true);
  assert.equal(existsSync(wtA.worktreePath), false);

  // 制造分支冲突：验证冲突合入自动中止且主工作区不受损。
  writeFileSync(join(repo, 'conflict.txt'), 'main side\n');
  git(repo, ['add', 'conflict.txt']);
  git(repo, ['commit', '-m', 'main conflict']);
  writeFileSync(join(wtB.worktreePath, 'conflict.txt'), 'branch side\n');
  git(wtB.worktreePath, ['add', 'b.txt', 'conflict.txt']);
  git(wtB.worktreePath, ['commit', '-m', 'branch conflict']);
  assert.throws(() => mergeMemberWorktree({ repoRoot: repo, worktreePath: wtB.worktreePath, branch: wtB.worktreeBranch }), /自动中止合并/);
  assert.equal(readFileSync(join(repo, 'conflict.txt'), 'utf8').replace(/\r\n/g, '\n'), 'main side\n');
  assert.equal(git(repo, ['status', '--porcelain']), '');

  // 删除目录后 assertWorktreeUsable 明确拒绝，rollback 也能清干净强制清理目标。
  rmSync(wtB.worktreePath, { recursive: true, force: true });
  assert.throws(() => assertWorktreeUsable(wtB.worktreePath), /不存在或已被删除/);
  const statusMissing = inspectMemberWorktree({ repoRoot: repo, worktreePath: wtB.worktreePath, branch: wtB.worktreeBranch });
  assert.equal(statusMissing.exists, false);

  rollbackCreatedWorktrees(repo, [{ worktreePath: wtB.worktreePath, worktreeBranch: wtB.worktreeBranch }]);
  assert.equal(existsSync(wtB.worktreePath), false);
});

test('codexSandboxConfig only appends git common-dir and worktree git-dir without opening main repo tree', t => {
  const { repo, dataDir } = makeGitRepo(t);
  const repoInfo = inspectGitRepoForWorktree(repo);
  const wt = createMemberWorktree({
    dataDir, groupId: 'g-sandbox', memberId: 'm-codex', memberName: 'codex', repoInfo, reservedBranches: new Set(),
  });
  const roots = worktreeGitWritableRoots(wt.worktreePath);
  const sandbox = codexSandboxConfig({ mode: 'workspace-write', allowShell: true }, wt.worktreePath, roots);
  assert.equal(roots.length, 2);
  assert.equal(sandbox.turnSandboxPolicy.writableRoots[0], wt.worktreePath);
  assert.equal(sandbox.turnSandboxPolicy.writableRoots[1], canonicalPath(join(repo, '.git')));
  assert.equal(sandbox.turnSandboxPolicy.writableRoots[2], canonicalPath(join(repo, '.git', 'worktrees', 'm-codex')));
  assert.equal(sandbox.turnSandboxPolicy.writableRoots.includes(canonicalPath(repo)), false);
});

test('previewGroupTextFile enforces realpath boundary, extensions and 128KB cap', t => {
  const { root, repo, dataDir } = makeGitRepo(t);
  const outsideFile = join(root, 'secret.md');
  writeFileSync(outsideFile, '# Secret\n');
  writeFileSync(join(repo, 'docs.md'), '# Spec Heading\nhello\n');
  writeFileSync(join(repo, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  writeFileSync(join(repo, 'big.txt'), 'a'.repeat(MAX_FILE_PREVIEW_BYTES + 200));
  const outsideDir = join(root, 'outside-dir');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.md'), '# Secret\n');
  let escapePath = 'escape.md';
  try {
    symlinkSync(outsideFile, join(repo, 'escape.md'));
  } catch (error) {
    if (process.platform === 'win32' && error?.code === 'EPERM') {
      // Windows 未开启开发者模式时文件 symlink 报 EPERM,改用目录 junction 测试等价的 realpath 越界拦截。
      symlinkSync(outsideDir, join(repo, 'escape-dir'), 'junction');
      escapePath = 'escape-dir/secret.md';
    } else {
      throw error;
    }
  }

  const repoInfo = inspectGitRepoForWorktree(repo);
  const wt = createMemberWorktree({
    dataDir, groupId: 'g-prev', memberId: 'm-wt', memberName: 'writer', repoInfo, reservedBranches: new Set(),
  });
  writeFileSync(join(wt.worktreePath, 'branch-note.md'), '# Branch Spec\n');

  const group = { workspace: repo };
  const members = [{ id: 'm-wt', name: 'writer', workspace_mode: 'worktree', worktree_path: wt.worktreePath }];

  const md = previewGroupTextFile({ group, members, filePath: 'docs.md#L1-L2' });
  assert.equal(md.path, 'docs.md');
  assert.match(md.content, /Spec Heading/);

  const wtDoc = previewGroupTextFile({ group, members, filePath: 'branch-note.md', memberId: 'm-wt' });
  assert.equal(wtDoc.rootKind, 'worktree');
  assert.match(wtDoc.content, /Branch Spec/);

  const truncated = previewGroupTextFile({ group, members, filePath: 'big.txt' });
  assert.equal(truncated.truncated, true);
  assert.equal(Buffer.byteLength(truncated.content), MAX_FILE_PREVIEW_BYTES);

  assert.throws(() => previewGroupTextFile({ group, members, filePath: '../secret.md' }), /边界/);
  assert.throws(() => previewGroupTextFile({ group, members, filePath: escapePath }), /边界/);
  assert.throws(() => previewGroupTextFile({ group, members, filePath: outsideFile }), /边界/);
  assert.throws(() => previewGroupTextFile({ group, members, filePath: 'photo.png' }), /仅支持预览/);
});
});

describe('runtime', () => {
test('普通 Node 运行时不注入 Electron 标记', () => {
  assert.deepEqual(nodeRunner({ execPath: '/usr/bin/node', electron: false }), {
    command: '/usr/bin/node', env: {},
  });
});

test('Electron 运行时沿用同一个可执行文件并声明以 Node 模式启动', () => {
  const app = '/Applications/Agent Team.app/Contents/MacOS/Agent Team';
  assert.deepEqual(nodeRunner({ execPath: app, electron: true }), {
    command: app, env: { ELECTRON_RUN_AS_NODE: '1' },
  });
});

const endpoint = { id: 'endpoint-1', key: 'secret-key' };

test('MCP 启动命令在 Electron 下把 Node 模式声明写进宿主配置', () => {
  const app = '/Applications/Agent Team.app/Contents/MacOS/Agent Team';
  const config = mcpConfig({
    socketPath: '/data/bus.sock',
    endpoint,
    turnId: 'turn-1',
    runner: nodeRunner({ execPath: app, electron: true }),
    cli: '/app/src/cli.mjs',
  });
  assert.equal(config.command, app);
  assert.equal(config.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(config.env.AGENT_TEAM_KEY, 'secret-key');
  assert.equal(config.env.AGENT_TEAM_TURN, 'turn-1');
  assert.deepEqual(config.args.slice(-4), ['--socket', '/data/bus.sock', '--endpoint', 'endpoint-1']);
});

test('MCP 启动命令在普通 Node 下保持原有形态', () => {
  const config = mcpConfig({
    socketPath: '/data/bus.sock',
    endpoint,
    turnId: 'turn-1',
    runner: nodeRunner({ execPath: '/usr/bin/node', electron: false }),
    cli: '/app/src/cli.mjs',
  });
  assert.equal(config.command, '/usr/bin/node');
  assert.deepEqual(config.env, { AGENT_TEAM_KEY: 'secret-key', AGENT_TEAM_TURN: 'turn-1' });
});
});

describe('cli-args', () => {
test('direct 的文本取位置参数，也兼容 --text，位置参数优先', () => {
  assert.equal(directText(['direct', '你好'], {}), '你好');
  assert.equal(directText(['direct'], { text: '开关写法' }), '开关写法');
  assert.equal(directText(['direct', '  前后空格  '], {}), '前后空格');
  assert.equal(directText(['direct', '位置'], { text: '开关' }), '位置');
  // 缺省返回空串，交给业务层统一报错，不在解析层抛类型错误。
  assert.equal(directText(['direct'], {}), '');
  assert.equal(directText(['direct'], { text: undefined }), '');
});

test('指令文本非法时在业务层报错，而不是落到存储绑定', async t => {
  const { bus, group } = await busScenario(t, { members: [] });
  assert.throws(() => bus.directive(group.id, undefined), /指令须为 1–48000 字符/);
  assert.throws(() => bus.directive(group.id, '   '), /指令须为 1–48000 字符/);
  assert.throws(() => bus.directive(group.id, 'x'.repeat(48001)), /指令须为 1–48000 字符/);

  const receipt = bus.directive(group.id, '正常指令');
  assert.match(receipt.messageId, /^[\w-]{36}$/);
  // 用户自己发出的指令不算未读（未读只统计发给用户的消息）。
  assert.equal(homeWorkbench(bus).unreadTotal, 0);
});
});

describe('agent-checks', () => {
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

test('注册表内所有检查脚本均真实存在', () => {
  assert.ok(AGENT_CHECKS.length >= 2);
  for (const entry of AGENT_CHECKS) {
    assert.ok(existsSync(join(repoRoot, entry.check)), `检查脚本缺失: ${entry.check}`);
  }
});

test('按路径域分发对应检查（兼容 POSIX 与 Windows 分隔符）', () => {
  assert.deepEqual(
    matchAgentChecks('/repo/web/src/App.vue').map(x => x.name),
    ['design', 'layering'],
  );
  assert.deepEqual(
    matchAgentChecks('C:\\repo\\web\\tests\\shared\\motion.test.ts').map(x => x.name),
    ['layering'],
  );
  assert.deepEqual(
    matchAgentChecks('/repo/src/tests/core/collaboration.test.mjs').map(x => x.name),
    [],
  );
  assert.deepEqual(matchAgentChecks('/repo/README.md'), []);
  assert.deepEqual(matchAgentChecks(''), []);
});

test('按宿主环境变量输出对应 hook JSON 结构', () => {
  const context = formatHookContext([{ entry: AGENT_CHECKS[0], output: 'web/src/Foo.vue:10 违例' }]);
  assert.match(context, /scripts\/check-design\.mjs/);
  assert.match(context, /Foo\.vue:10/);

  const zcode = JSON.parse(formatHostHookOutput(context, {}));
  assert.equal(zcode.additionalContext, context);
  assert.equal(zcode.hookSpecificOutput, undefined);

  const claude = JSON.parse(formatHostHookOutput(context, { CLAUDE_PROJECT_DIR: '/repo' }));
  assert.equal(claude.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.equal(claude.hookSpecificOutput.additionalContext, context);

  const both = JSON.parse(formatHostHookOutput(context, { CLAUDE_PROJECT_DIR: '/repo', ZCODE_PROJECT_DIR: '/repo' }));
  assert.equal(both.additionalContext, context);
});
});

describe('worktree-checkpoints-and-git-review', () => {
function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-cp-'));
  const repo = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(repo, 'README.md'), '# Repo\nline 1\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ }
  });
  return { root, repo, dataDir };
}

test('shadow ref snapshots never pollute branch log, deduplicate unchanged trees, and restore exact files including untracked', t => {
  const { repo, dataDir } = makeGitRepo(t);
  const repoInfo = inspectGitRepoForWorktree(repo);
  const wt = createMemberWorktree({
    dataDir, groupId: 'grp-1', memberId: 'mem-1', memberName: 'coder',
    repoInfo, reservedBranches: new Set(),
  });
  const initialLogCount = Number(git(wt.worktreePath, ['rev-list', '--count', 'HEAD']));

  // 1. 首次基线快照
  const cp1 = captureWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: checkpointRefName('grp-1', 'mem-1', 'cp1'),
    message: 'pre_turn',
  });
  assert.equal(cp1.skipped, false);
  // 2. 无改动去重跳过
  const dup = captureWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: checkpointRefName('grp-1', 'mem-1', 'cp-dup'),
    previousTreeSha: cp1.treeSha,
  });
  assert.equal(dup.skipped, true);

  // 3. 修改已跟踪文件 + 新增未跟踪文件后拍 cp2
  writeFileSync(join(wt.worktreePath, 'README.md'), '# Repo\nline 1\nline 2\n');
  writeFileSync(join(wt.worktreePath, 'draft.txt'), 'untracked content\n');
  const cp2 = captureWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: checkpointRefName('grp-1', 'mem-1', 'cp2'),
    message: 'post_turn',
    previousTreeSha: cp1.treeSha,
  });
  assert.equal(cp2.skipped, false);
  assert.equal(cp2.changedFilesCount, 2);
  // 分支 commit 数量零增加（隐藏引用不污染分支日志）
  assert.equal(Number(git(wt.worktreePath, ['rev-list', '--count', 'HEAD'])), initialLogCount);

  // 4. 成员自己再改文件、加垃圾文件甚至提交一次新 commit
  writeFileSync(join(wt.worktreePath, 'README.md'), '# Broken\n');
  writeFileSync(join(wt.worktreePath, 'junk.txt'), 'remove me\n');
  git(wt.worktreePath, ['add', 'README.md']);
  git(wt.worktreePath, ['commit', '-m', 'member bad commit']);
  assert.equal(Number(git(wt.worktreePath, ['rev-list', '--count', 'HEAD'])), initialLogCount + 1);

  // 5. 回滚回 cp2：分支回到原基线，README 与 draft.txt 精确还原，junk.txt 被清理
  restoreWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: cp2.refName, commitSha: cp2.commitSha, treeSha: cp2.treeSha, baseHeadSha: cp2.baseHeadSha,
  });
  assert.equal(readFileSync(join(wt.worktreePath, 'README.md'), 'utf8'), '# Repo\nline 1\nline 2\n');
  assert.equal(readFileSync(join(wt.worktreePath, 'draft.txt'), 'utf8'), 'untracked content\n');
  assert.equal(existsSync(join(wt.worktreePath, 'junk.txt')), false);
  assert.equal(Number(git(wt.worktreePath, ['rev-list', '--count', 'HEAD'])), initialLogCount);

  // 5b. 模拟 Windows 默认 core.autocrlf=true，确认回滚不将 LF 文件改写为 CRLF
  git(repo, ['config', 'core.autocrlf', 'true']);
  writeFileSync(join(wt.worktreePath, 'README.md'), '# Dirty before autocrlf restore\n');
  restoreWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: cp2.refName, commitSha: cp2.commitSha, treeSha: cp2.treeSha, baseHeadSha: cp2.baseHeadSha,
  });
  assert.equal(readFileSync(join(wt.worktreePath, 'README.md'), 'utf8'), '# Repo\nline 1\nline 2\n');
  assert.equal(readFileSync(join(wt.worktreePath, 'draft.txt'), 'utf8'), 'untracked content\n');

  // 6. 清理该成员全部隐藏引用
  const cleaned = deleteCheckpointRefsByPrefix(repo, memberCheckpointRefPrefix('grp-1', 'mem-1'));
  assert.equal(cleaned, 2);
  assert.equal(git(repo, ['for-each-ref', memberCheckpointRefPrefix('grp-1', 'mem-1')]), '');
});

test('inspectGitReview handles non-git safely, lists tracked/untracked diffs, and guards traversal and binary files', t => {
  const nonGit = mkdtempSync(join(tmpdir(), 'agent-team-nongit-review-'));
  t.after(() => { try { rmSync(nonGit, { recursive: true, force: true }); } catch { /* ignore */ } });
  const nonGitReview = inspectGitReview({ workspace: nonGit, target: 'workspace' });
  assert.equal(nonGitReview.isGitRepo, false);
  assert.deepEqual(nonGitReview.files, []);

  const { repo } = makeGitRepo(t);
  writeFileSync(join(repo, 'README.md'), '# Repo\nline 1\nchanged\n');
  writeFileSync(join(repo, 'notes.txt'), 'hello\nworld\n');
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 4]));

  const review = inspectGitReview({ workspace: repo, target: 'workspace' });
  assert.equal(review.isGitRepo, true);
  assert.equal(review.readOnly, true);
  assert.deepEqual(review.files.map(f => f.path), ['bin.dat', 'notes.txt', 'README.md']);
  assert.equal(review.files.find(f => f.path === 'bin.dat')?.isBinary, true);

  const trackedDiff = inspectGitReviewFile({ workspace: repo, target: 'workspace', filePath: 'README.md' });
  assert.equal(trackedDiff.isBinary, false);
  assert.match(trackedDiff.diff, /\+changed/);

  const untrackedDiff = inspectGitReviewFile({ workspace: repo, target: 'workspace', filePath: 'notes.txt' });
  assert.match(untrackedDiff.diff, /\+\+\+ b\/notes\.txt/);
  assert.match(untrackedDiff.diff, /\+hello/);

  const binaryDiff = inspectGitReviewFile({ workspace: repo, target: 'workspace', filePath: 'bin.dat' });
  assert.equal(binaryDiff.isBinary, true);
  assert.equal(binaryDiff.diff, '');

  assert.throws(() => inspectGitReviewFile({ workspace: repo, target: 'workspace', filePath: '../secret.txt' }), /越界|无效/);
  assert.throws(() => inspectGitReviewFile({ workspace: repo, target: 'workspace', filePath: '/etc/passwd' }), /越界|无效/);
});

test('Bus lifecycle enforces checkpoint limit, undo rollback, running-turn 409 guard, rollback notice injection and cleanup', async t => {
  const { repo } = makeGitRepo(t);
  const { bus } = await busScenario(t, { members: [] });
  const group = bus.createGroup({
    name: 'wt-cp-group',
    workspace: repo,
    policy: 'workspace-write',
    allowShell: true,
    lead: { name: 'lead', host: 'fake' },
    members: [{ name: 'coder', host: 'fake', workspaceMode: 'worktree' }],
  });
  const coder = bus.members(group.id).find(m => m.name === 'coder');
  assert.equal(coder.workspace_mode, 'worktree');
  await bus.stopWhere(endpoint => endpoint.group_id === group.id);

  // 1. 设保留上限为 5，连续写入 7 次不同内容 → 自动裁剪到 5 个并同步删旧 ref
  assert.equal(bus.worktreeSettings().checkpointLimit, 30);
  bus.updateWorktreeSettings({ checkpointLimit: 5 });
  for (let i = 1; i <= 7; i += 1) {
    writeFileSync(join(coder.worktree_path, 'step.txt'), `step ${i}\n`);
    bus.lifecycle.captureWorktreeCheckpointForMember(group.id, coder.id, { kind: 'post_turn', summary: `步骤 ${i}` });
  }
  const cps = bus.listMemberCheckpoints(group.id, coder.id);
  assert.equal(cps.length, 5);
  assert.equal(cps[0].summary, '步骤 7');
  assert.equal(cps[4].summary, '步骤 3');
  const liveRefs = git(repo, ['for-each-ref', '--format=%(refname)', memberCheckpointRefPrefix(group.id, coder.id)])
    .split(/\r?\n/).filter(Boolean);
  assert.equal(liveRefs.length, 5);

  // 2. 运行中成员禁止回滚（409）
  bus.running.set('fake-conv', { endpoint: { member_id: coder.id }, abort: new AbortController(), done: Promise.resolve() });
  assert.throws(
    () => bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: cps[2].id }),
    err => err.status === 409 && /运行或启动|运行中/.test(err.message),
  );
  bus.running.delete('fake-conv');

  // 3. 正常回滚到 步骤 5（默认保留会话 + 写入 pending_rollback_notice + 生成回滚前反悔快照）
  const targetStep5 = cps.find(item => item.summary === '步骤 5');
  const rb = bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: targetStep5.id, resetSession: false });
  assert.equal(rb.rolledBack, true);
  assert.equal(rb.resetSession, false);
  assert.ok(rb.undoCheckpointId);
  assert.equal(readFileSync(join(coder.worktree_path, 'step.txt'), 'utf8'), 'step 5\n');
  const afterMember = bus.store.member(coder.id);
  assert.match(afterMember.pending_rollback_notice, /步骤 5/);

  // 4. 点反悔快照可完整退回步骤 7，且 resetSession: true 时清除 pending_rollback_notice
  const undoRb = bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: rb.undoCheckpointId, resetSession: true });
  assert.equal(undoRb.resetSession, true);
  assert.equal(readFileSync(join(coder.worktree_path, 'step.txt'), 'utf8'), 'step 7\n');
  assert.equal(bus.store.member(coder.id).pending_rollback_notice, null);

  // 5. 强制清理 worktree 时隐藏 refs 与 DB 行同步清空
  bus.removeMemberWorktree(group.id, coder.id, { force: true });
  assert.equal(git(repo, ['for-each-ref', memberCheckpointRefPrefix(group.id, coder.id)]), '');
  assert.equal(bus.store.all('SELECT * FROM worktree_checkpoints WHERE group_id=?', group.id).length, 0);
});

test('falsification hardening: non-ASCII/renames, pathspec/dir/subdir scoping, broken .git isolation, commit-only dedup, oldest rollback protection, and starting/unknown 409 guards', async t => {
  const { root, repo, dataDir } = makeGitRepo(t);

  // 1. 中文路径 + 重命名（-z 模式）+ pathspec 魔法语法拦截 + 目录拦截 + 子目录工作区边界隔离
  mkdirSync(join(repo, 'apps', 'web', 'nested-dir'), { recursive: true });
  writeFileSync(join(repo, 'apps', 'web', '说明文档.md'), '初始内容\n');
  writeFileSync(join(repo, 'apps', 'web', '旧名.txt'), 'rename me\n');
  writeFileSync(join(repo, 'outside.txt'), 'outer sibling\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'add subdir and utf8 files']);

  writeFileSync(join(repo, 'apps', 'web', '说明文档.md'), '初始内容\n中文新增行\n');
  git(repo, ['mv', 'apps/web/旧名.txt', 'apps/web/新名.txt']);
  writeFileSync(join(repo, 'apps', 'web', '未跟踪中文.txt'), '你好世界\n');
  writeFileSync(join(repo, 'outside.txt'), 'outer modified\n');

  const subReview = inspectGitReview({ workspace: join(repo, 'apps', 'web'), target: 'workspace' });
  assert.equal(subReview.isGitRepo, true);
  assert.deepEqual(
    subReview.files.map(f => ({ path: f.path, status: f.status })),
    [
      { path: '未跟踪中文.txt', status: 'untracked' },
      { path: '说明文档.md', status: 'modified' },
      { path: '新名.txt', status: 'renamed' },
    ].sort((a, b) => a.path.localeCompare(b.path)),
  );
  // 子目录工作区严禁泄露父目录 outside.txt
  assert.equal(subReview.files.some(f => f.path.includes('outside')), false);

  const utf8Tracked = inspectGitReviewFile({ workspace: join(repo, 'apps', 'web'), target: 'workspace', filePath: '说明文档.md' });
  assert.match(utf8Tracked.diff, /\+中文新增行/);
  const utf8Untracked = inspectGitReviewFile({ workspace: join(repo, 'apps', 'web'), target: 'workspace', filePath: '未跟踪中文.txt' });
  assert.match(utf8Untracked.diff, /\+你好世界/);

  assert.throws(
    () => inspectGitReviewFile({ workspace: join(repo, 'apps', 'web'), target: 'workspace', filePath: ':(top)outside.txt' }),
    /越界|无效/,
  );
  assert.throws(
    () => inspectGitReviewFile({ workspace: join(repo, 'apps', 'web'), target: 'workspace', filePath: 'nested-dir' }),
    /不是可审阅的常规文件/,
  );

  // 2. worktree .git 链接文件丢失时，绝不允许向上回溯命中宿主仓库
  const nestedFakeWt = join(repo, 'fake-worktree-dir');
  mkdirSync(nestedFakeWt, { recursive: true });
  assert.throws(() => assertIsolatedLinkedWorktree(repo, nestedFakeWt), /\.git|拒绝/);
  assert.throws(() => assertIsolatedLinkedWorktree(repo, repo), /主工作区|\.git|拒绝/);

  // 3. 成员仅 git commit（treeSha 未变但 HEAD 推进）时，不得误判去重跳过
  const repoInfo = inspectGitRepoForWorktree(repo);
  const wt = createMemberWorktree({
    dataDir, groupId: 'grp-hard', memberId: 'mem-hard', memberName: 'hardener',
    repoInfo, reservedBranches: new Set(),
  });
  writeFileSync(join(wt.worktreePath, 'commit-test.txt'), 'same content\n');
  const beforeCommit = captureWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: checkpointRefName('grp-hard', 'mem-hard', 'c1'),
  });
  git(wt.worktreePath, ['add', 'commit-test.txt']);
  git(wt.worktreePath, ['commit', '-m', 'commit same tree']);
  const afterCommit = captureWorktreeSnapshot({
    repoRoot: repo, worktreePath: wt.worktreePath,
    refName: checkpointRefName('grp-hard', 'mem-hard', 'c2'),
    previousTreeSha: beforeCommit.treeSha,
    previousBaseHeadSha: beforeCommit.baseHeadSha,
  });
  assert.equal(afterCommit.skipped, false);
  assert.equal(afterCommit.treeSha, beforeCommit.treeSha);
  assert.notEqual(afterCommit.baseHeadSha, beforeCommit.baseHeadSha);

  // 4. 存档点已满上限时回滚最旧一条，pre_rollback 裁剪必须保护 target 不被误删
  // 5. startingConversations 与 unknown 回合态必须返回 409
  const { bus } = await busScenario(t, { members: [] });
  const group = bus.createGroup({
    name: 'wt-hard-group',
    workspace: repo,
    policy: 'workspace-write',
    allowShell: true,
    lead: { name: 'lead', host: 'fake' },
    members: [{ name: 'coder', host: 'fake', workspaceMode: 'worktree' }],
  });
  const coder = bus.members(group.id).find(m => m.name === 'coder');
  await bus.stopWhere(endpoint => endpoint.group_id === group.id);
  bus.updateWorktreeSettings({ checkpointLimit: 5 });
  for (let i = 1; i <= 5; i += 1) {
    writeFileSync(join(coder.worktree_path, 'seq.txt'), `v${i}\n`);
    bus.lifecycle.captureWorktreeCheckpointForMember(group.id, coder.id, { kind: 'post_turn', summary: `版本 ${i}` });
  }
  const oldest = bus.listMemberCheckpoints(group.id, coder.id).at(-1);
  assert.equal(oldest.summary, '版本 1');

  // 触发 startingConversations 守卫（409）
  const coderConv = bus.store.get('SELECT id FROM conversations WHERE member_id=?', coder.id);
  assert.ok(coderConv?.id);
  bus.dispatch.beginStarting(coderConv.id);
  assert.throws(
    () => bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: oldest.id }),
    err => err.status === 409 && /运行或启动/.test(err.message),
  );
  bus.dispatch.endStarting(coderConv.id);

  // 触发 unknown 回合守卫（409）
  bus.store.run(
    "INSERT INTO turns (id, conversation_id, executor_kind, executor_id, group_id, state, created) VALUES ('t-unk', ?, 'member', ?, ?, 'unknown', ?)",
    coderConv.id, coder.id, group.id, new Date().toISOString(),
  );
  assert.throws(
    () => bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: oldest.id }),
    err => err.status === 409 && /unknown/.test(err.message),
  );
  bus.store.run("DELETE FROM turns WHERE id='t-unk'");

  // 制造当前最新改动（不同于版本 5，触发 pre_rollback 落盘并超限裁剪），验证 oldest 受保护并成功回滚到 v1
  writeFileSync(join(coder.worktree_path, 'seq.txt'), 'v6-dirty\n');
  const rbOldest = bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: oldest.id, resetSession: false });
  assert.equal(rbOldest.rolledBack, true);
  assert.ok(rbOldest.undoCheckpointId);
  assert.equal(readFileSync(join(coder.worktree_path, 'seq.txt'), 'utf8'), 'v1\n');
  // 还能再用反悔快照退回 v6-dirty
  bus.rollbackMemberWorktree(group.id, coder.id, { checkpointId: rbOldest.undoCheckpointId, resetSession: false });
  assert.equal(readFileSync(join(coder.worktree_path, 'seq.txt'), 'utf8'), 'v6-dirty\n');
  // 清理测试 worktree
  bus.removeMemberWorktree(group.id, coder.id, { force: true });
  deleteCheckpointRefsByPrefix(repo, memberCheckpointRefPrefix('grp-hard', 'mem-hard'));
  try { rmSync(join(root, 'data'), { recursive: true, force: true }); } catch { /* ignore */ }
});
});
