/**
 * 纯函数 SemVer 解析与宿主 CLI 版本门禁（零 I/O）。
 */

const SEMVER_PATTERN = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

export function parseSemver(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const match = SEMVER_PATTERN.exec(text);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  const prerelease = match[4] ?? null;
  const version = prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
  return { major, minor, patch, prerelease, version };
}

function toParsedSemver(value) {
  if (typeof value === 'string') return parseSemver(value);
  if (value && Number.isInteger(value.major) && Number.isInteger(value.minor) && Number.isInteger(value.patch)) {
    return {
      major: value.major,
      minor: value.minor,
      patch: value.patch,
      prerelease: value.prerelease ?? null,
    };
  }
  return null;
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff > 0 ? 1 : -1;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a === b ? 0 : a > b ? 1 : -1;
}

export function compareSemver(left, right) {
  const a = toParsedSemver(left);
  const b = toParsedSemver(right);
  if (!a || !b) throw new Error('无效的 SemVer 版本比较输入');
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const aParts = a.prerelease.split('.');
  const bParts = b.prerelease.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let index = 0; index < len; index += 1) {
    if (index >= aParts.length) return -1;
    if (index >= bParts.length) return 1;
    const cmp = compareIdentifiers(aParts[index], bParts[index]);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function evaluateVersionGate(rawOutput, gate = null) {
  const parsed = parseSemver(rawOutput);
  if (!parsed) {
    return {
      version: null,
      status: gate?.minSupported ? 'unknown' : 'ok',
      warning: null,
    };
  }
  if (gate?.minSupported && compareSemver(parsed, gate.minSupported) < 0) {
    return {
      version: parsed.version,
      status: 'unsupported',
      warning: gate.unsupportedReason ?? `当前宿主版本 ${parsed.version} 低于最低兼容版本 ${gate.minSupported}，请升级宿主 CLI`,
    };
  }
  if (gate?.recommended && compareSemver(parsed, gate.recommended) < 0) {
    return {
      version: parsed.version,
      status: 'warn',
      warning: gate.warnReason ?? `当前宿主版本 ${parsed.version} 低于推荐版本 ${gate.recommended}，建议升级以获得完整特性`,
    };
  }
  return {
    version: parsed.version,
    status: 'ok',
    warning: null,
  };
}
