// settings 聚合:模型策略(global_model_policy)、自定义策略配置(model_policy_presets)、
// 主题包(theme_packs)、附件设置(attachment_settings)与全局发送偏好(dispatch_settings)的存取边界。
// 业务模块只通过本模块读写这些表;策略/主题的语义校验仍留在 model-policy.mjs 与 Bus。
// 所有函数接收 store,不持有全局状态。
//
// 不变式:
// - global_model_policy 是单行(singleton=1),preset_id 只允许指向存在的自定义配置或内置哨兵;
// - model_policy_presets.name 唯一,且在用的配置不允许删除;
// - theme_packs.name 唯一;内置主题不进库,库里只存用户上传的包;
// - attachment_settings 是单行(singleton=1),空表读取默认值;
// - dispatch_settings 是单行(singleton=1),空表读取默认 'queue'。

import { DEFAULT_SEND_MODE, normalizeSendMode } from '../core/dispatch-decisions.mjs';

// --- 模型策略 ---------------------------------------------------------------

/** 当前生效的全局策略(单行)。 */
export function modelPolicy(store) {
  return store.get('SELECT mode,rules,preset_id,created,updated FROM global_model_policy WHERE singleton=1');
}

/** 生效策略当前引用的自定义配置 id(内置哨兵或没有引用时为 null)。 */
export function activePresetId(store) {
  return modelPolicy(store)?.preset_id ?? null;
}

export function updateModelPolicy(store, { mode, rules, presetId, updated }) {
  return store.run(
    'UPDATE global_model_policy SET mode=?,rules=?,preset_id=?,updated=? WHERE singleton=1',
    mode, rules, presetId, updated,
  );
}

// --- 自定义策略配置 ---------------------------------------------------------

export function presetById(store, id) {
  return store.get('SELECT * FROM model_policy_presets WHERE id=?', id) ?? null;
}

export function presetNameTaken(store, name) {
  return Boolean(store.get('SELECT 1 FROM model_policy_presets WHERE name=?', name));
}

/** 重命名冲突检查:同名但排除自己。 */
export function presetNameConflict(store, name, excludeId) {
  return Boolean(store.get('SELECT 1 FROM model_policy_presets WHERE name=? AND id<>?', name, excludeId));
}

export function listPresets(store) {
  return store.all('SELECT id,name,mode,rules,created,updated FROM model_policy_presets ORDER BY updated DESC');
}

export function insertPreset(store, { id, name, mode, rules, created, updated }) {
  return store.run(
    'INSERT INTO model_policy_presets(id,name,mode,rules,created,updated) VALUES(?,?,?,?,?,?)',
    id, name, mode, rules, created, updated,
  );
}

export function renamePreset(store, id, name, updated) {
  return store.run('UPDATE model_policy_presets SET name=?,updated=? WHERE id=?', name, updated, id);
}

export function updatePreset(store, id, { mode, rules, updated }) {
  return store.run('UPDATE model_policy_presets SET mode=?,rules=?,updated=? WHERE id=?', mode, rules, updated, id);
}

export function deletePreset(store, id) {
  return store.run('DELETE FROM model_policy_presets WHERE id=?', id);
}

// --- 主题包 -----------------------------------------------------------------

export function listThemePacks(store) {
  return store.all('SELECT id,name,light,dark,created,updated FROM theme_packs ORDER BY updated DESC');
}

export function themeNameTaken(store, name) {
  return Boolean(store.get('SELECT 1 FROM theme_packs WHERE name=?', name));
}

export function insertThemePack(store, { id, name, light, dark, created, updated }) {
  return store.run(
    'INSERT INTO theme_packs(id,name,light,dark,created,updated) VALUES(?,?,?,?,?,?)',
    id, name, light, dark, created, updated,
  );
}

export function themePackById(store, id) {
  return store.get('SELECT id,name,light,dark,created,updated FROM theme_packs WHERE id=?', id) ?? null;
}

export function deleteThemePack(store, id) {
  return store.run('DELETE FROM theme_packs WHERE id=?', id);
}

// --- 附件设置(单行;现有 Store 方法已封装默认值与校验) --------------------

export function attachmentSettings(store) {
  return store.attachmentSettings();
}

export function updateAttachmentSettings(store, value) {
  return store.updateAttachmentSettings(value);
}

// --- Worktree 存档点设置(单行;默认保留 30 个,范围 5–200) ---------------------

export const DEFAULT_WORKTREE_CHECKPOINT_LIMIT = 30;
export const MIN_WORKTREE_CHECKPOINT_LIMIT = 5;
export const MAX_WORKTREE_CHECKPOINT_LIMIT = 200;

export function normalizeWorktreeSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Worktree 设置格式无效');
  }
  const unknown = Object.keys(value).filter(key => key !== 'checkpointLimit');
  if (unknown.length) throw new Error(`未知 Worktree 设置字段：${unknown.join(', ')}`);
  const raw = value.checkpointLimit;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_WORKTREE_CHECKPOINT_LIMIT || raw > MAX_WORKTREE_CHECKPOINT_LIMIT) {
    throw new Error(`存档点保留上限必须为 ${MIN_WORKTREE_CHECKPOINT_LIMIT}–${MAX_WORKTREE_CHECKPOINT_LIMIT} 的整数`);
  }
  return { checkpointLimit: raw };
}

export function worktreeSettings(store) {
  const row = store.get('SELECT checkpoint_limit,updated FROM worktree_settings WHERE singleton=1');
  if (!row) {
    return {
      checkpointLimit: DEFAULT_WORKTREE_CHECKPOINT_LIMIT,
      minCheckpointLimit: MIN_WORKTREE_CHECKPOINT_LIMIT,
      maxCheckpointLimit: MAX_WORKTREE_CHECKPOINT_LIMIT,
      updated: null,
    };
  }
  return {
    checkpointLimit: Number(row.checkpoint_limit) || DEFAULT_WORKTREE_CHECKPOINT_LIMIT,
    minCheckpointLimit: MIN_WORKTREE_CHECKPOINT_LIMIT,
    maxCheckpointLimit: MAX_WORKTREE_CHECKPOINT_LIMIT,
    updated: row.updated ?? null,
  };
}

export function updateWorktreeSettings(store, value) {
  const { checkpointLimit } = normalizeWorktreeSettings(value);
  const updated = new Date().toISOString();
  store.run(
    `INSERT INTO worktree_settings(singleton,checkpoint_limit,updated) VALUES(1,?,?)
     ON CONFLICT(singleton) DO UPDATE SET checkpoint_limit=excluded.checkpoint_limit,updated=excluded.updated`,
    checkpointLimit, updated,
  );
  return worktreeSettings(store);
}

// --- 全局发送调度偏好(单行;默认 'queue',可选 'interrupt') --------------------

export function normalizeDispatchSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('发送偏好设置格式无效');
  }
  const unknown = Object.keys(value).filter(key => key !== 'defaultSendMode');
  if (unknown.length) throw new Error(`未知发送偏好字段：${unknown.join(', ')}`);
  if (typeof value.defaultSendMode !== 'string' || !value.defaultSendMode) {
    throw new Error('缺少 defaultSendMode');
  }
  return { defaultSendMode: normalizeSendMode(value.defaultSendMode) };
}

export function dispatchSettings(store) {
  const row = store.get('SELECT default_send_mode,updated FROM dispatch_settings WHERE singleton=1');
  if (!row) {
    return {
      defaultSendMode: DEFAULT_SEND_MODE,
      updated: null,
    };
  }
  return {
    defaultSendMode: normalizeSendMode(row.default_send_mode),
    updated: row.updated ?? null,
  };
}

export function updateDispatchSettings(store, value) {
  const { defaultSendMode } = normalizeDispatchSettings(value);
  const updated = new Date().toISOString();
  store.run(
    `INSERT INTO dispatch_settings(singleton,default_send_mode,updated) VALUES(1,?,?)
     ON CONFLICT(singleton) DO UPDATE SET default_send_mode=excluded.default_send_mode,updated=excluded.updated`,
    defaultSendMode, updated,
  );
  return dispatchSettings(store);
}
