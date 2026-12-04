// lib/license.js - 授权码核心（验签 / 状态机 / 试用 / deviceId）
// 设计定稿 v1.1：思源 01-Projects/03-个人项目/03-MWI桌面多开客户端/20261130-MWI授权码机制设计定稿
// 纯逻辑模块：时间与设备标识读取均参数注入，便于单测（不得在此直接依赖 electron）。
//
// 授权码格式：base32(payloadJSON || ed25519签名64B) → 分组码 XXXXX-XXXXX-…
// payload：{ codeId, maxAccounts, durationDays, issuedAt }
// 时长语义：exp = activatedAt + durationDays（从激活时刻起算，签发间隔不吃时长）。

const crypto = require('crypto');

// === 错误码（激活/验签全链路可区分，见定稿修订 v1.1 错误分类）===
const ERR = {
  FORMAT: 'E_LICENSE_FORMAT',      // 码格式/分组不合法
  SIGNATURE: 'E_LICENSE_SIGNATURE', // 验签失败（篡改/公钥不符）
  PAYLOAD: 'E_LICENSE_PAYLOAD',    // payload 字段缺失或非法
  INVALID: 'E_LICENSE_INVALID',    // 码有效但服务端拒（已绑他机/绑定被吊销等）
  PROXY_DOWN: 'E_PROXY_DOWN',      // 软件内代理出口不可达（激活前置失败）
  SERVER: 'E_SERVER',              // 激活服务端错误
  LIMIT: 'E_LICENSE_LIMIT',        // 额度/到期拦截（闸门用）
  CLOCK: 'E_CLOCK_TAMPERED',       // 本地时钟回拨
};

// === 常量 ===
const TRIAL_DURATION_DAYS = 7;   // 试用期时长（需求①）
const TRIAL_MAX_ACCOUNTS = 1;    // 试用额度（需求①，复用 maxAccounts 闸门逻辑）
const CLOCK_TOLERANCE_MS = 24 * 60 * 60 * 1000; // 时钟回拨容差 24h
const DAY_MS = 24 * 60 * 60 * 1000;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // RFC4648 大写

// === 短码（Issue#29：25 字符服务端凭证，Crockford 5×5，对齐 Win11 产品密钥规格）===
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // 去 I/L/O 歧义
const SHORT_CODE_LEN = 25;

// 规范化：去分隔符/空格、大写、易混淆字符映射（O→0 / I、L→1）
function normalizeShortCode(raw) {
  return String(raw || '').toUpperCase().replace(/[\s-]/g, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
}

// 短码判定：规范化后 25 位且全部落在 Crockford 字母表
function isShortCode(raw) {
  const n = normalizeShortCode(raw);
  return n.length === SHORT_CODE_LEN && [...n].every((ch) => CROCKFORD_ALPHABET.includes(ch));
}

// === base32 编解码（授权码载体，去 padding 大写分组）===
function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// === 授权码编码（生成器复用）/ 分组展示 ===
function encodeLicenseCode(payloadObj, privateKeyPem) {
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const signature = crypto.sign(null, payload, crypto.createPrivateKey(privateKeyPem));
  const raw = Buffer.concat([payload, signature]);
  const b32 = base32Encode(raw);
  return (b32.match(/.{1,5}/g) || []).join('-');
}

// === 授权码验签（客户端离线，秒级反馈）===
// 返回 { ok:true, payload } 或 { ok:false, error:ERR.* }
function verifyLicenseCode(code, publicKeyPem) {
  const raw = base32Decode(code);
  if (!raw || raw.length < 65) return { ok: false, error: ERR.FORMAT };

  const payloadBuf = raw.subarray(0, raw.length - 64);
  const sigBuf = raw.subarray(raw.length - 64);

  let payload;
  try {
    payload = JSON.parse(payloadBuf.toString('utf8'));
  } catch (e) {
    return { ok: false, error: ERR.FORMAT };
  }

  const bad = (msg) => ({ ok: false, error: ERR.PAYLOAD, detail: msg });
  if (!payload || typeof payload !== 'object') return bad('payload not object');
  if (typeof payload.codeId !== 'string' || !payload.codeId) return bad('codeId required');
  if (!Number.isInteger(payload.maxAccounts) || payload.maxAccounts < 1) return bad('maxAccounts invalid');
  if (typeof payload.durationDays !== 'number' || !Number.isFinite(payload.durationDays) || payload.durationDays <= 0) return bad('durationDays invalid');
  if (!Number.isFinite(payload.issuedAt)) return bad('issuedAt invalid');

  let okSig;
  try {
    okSig = crypto.verify(null, payloadBuf, crypto.createPublicKey(publicKeyPem), sigBuf);
  } catch (e) {
    return { ok: false, error: ERR.FORMAT }; // 公钥 PEM 损坏等：按不可验处理，不抛异常
  }
  if (!okSig) return { ok: false, error: ERR.SIGNATURE };

  return { ok: true, payload };
}

// === 时钟回拨检测 ===
// nowMs 落后于上次记录超过容差 → 判定篡改（trial 与 licensed 通用）
function isClockTampered(nowMs, lastSeenAtMs, toleranceMs) {
  const tol = typeof toleranceMs === 'number' ? toleranceMs : CLOCK_TOLERANCE_MS;
  if (typeof lastSeenAtMs !== 'number') return false; // 无记录不判（首启）
  return nowMs < lastSeenAtMs - tol;
}

// === 授权状态机（纯函数）===
// trialRecord: { trialStartAt, lastSeenAt } | null
// licenseRecord: null | { payload, activatedAt, revokedAt? }
// lastSeenAtMs: 最近一次心跳/启动时间（顶层参数，trial 与 licensed 通用；
//   未传时退化读 trialRecord.lastSeenAt。调用方硬性契约：每次启动/心跳必须刷新，
//   包括 licensed 态——否则授权态失去时钟回拨检测）
// 返回 { state, reason?, maxAccounts, daysLeft, expiresAt }
function computeState({ trialRecord, licenseRecord, nowMs, lastSeenAtMs }) {
  const lastSeen = typeof lastSeenAtMs === 'number' ? lastSeenAtMs : trialRecord && trialRecord.lastSeenAt;
  if (isClockTampered(nowMs, lastSeen)) {
    return { state: 'clock_tampered', reason: ERR.CLOCK, maxAccounts: 0, daysLeft: 0, expiresAt: null };
  }

  if (licenseRecord) {
    const { payload, activatedAt, revokedAt } = licenseRecord;
    // 终身版：durationDays === 0 → 永不过期（lifetime 标记；吊销判定仍生效）
    if (payload.durationDays === 0) {
      if (revokedAt) return { state: 'revoked', reason: 'revoked', maxAccounts: 0, daysLeft: 0, expiresAt: null };
      return { state: 'licensed', lifetime: true, maxAccounts: payload.maxAccounts, daysLeft: null, expiresAt: null };
    }
    const expiresAt = activatedAt + payload.durationDays * DAY_MS;
    if (revokedAt) {
      return { state: 'revoked', reason: 'revoked', maxAccounts: 0, daysLeft: 0, expiresAt: null };
    }
    if (nowMs < expiresAt) {
      return {
        state: 'licensed',
        maxAccounts: payload.maxAccounts,
        daysLeft: Math.ceil((expiresAt - nowMs) / DAY_MS),
        expiresAt,
      };
    }
    return { state: 'licensed_expired', maxAccounts: 0, daysLeft: 0, expiresAt };
  }

  if (trialRecord && typeof trialRecord.trialStartAt === 'number') {
    const expiresAt = trialRecord.trialStartAt + TRIAL_DURATION_DAYS * DAY_MS;
    if (nowMs < expiresAt) {
      return {
        state: 'trial_active',
        maxAccounts: TRIAL_MAX_ACCOUNTS,
        daysLeft: Math.ceil((expiresAt - nowMs) / DAY_MS),
        expiresAt,
      };
    }
    return { state: 'trial_expired', maxAccounts: 0, daysLeft: 0, expiresAt };
  }

  // 无任何记录：视作试用未开始（首启时由 initState 落 trialStartAt）
  return { state: 'trial_active', maxAccounts: TRIAL_MAX_ACCOUNTS, daysLeft: TRIAL_DURATION_DAYS, expiresAt: null };
}

// === 闸门①：新增账号额度（trial=1 / 授权 maxAccounts；只锁新增不删存量）===
function canAddAccount(state, currentCount) {
  if (state.state === 'clock_tampered') return { ok: false, reason: ERR.CLOCK, detail: 'clock tampered' };
  if (state.state === 'trial_active') {
    if (currentCount < state.maxAccounts) return { ok: true };
    return { ok: false, reason: ERR.LIMIT, detail: 'trial limit reached (1 account)' };
  }
  if (state.state === 'licensed') {
    if (currentCount < state.maxAccounts) return { ok: true };
    return { ok: false, reason: ERR.LIMIT, detail: `license limit reached (${state.maxAccounts} accounts)` };
  }
  return { ok: false, reason: ERR.LIMIT, detail: `state=${state.state}` };
}

// === 闸门②：启动账号视图（仅 licensed/trial_active 放行）===
function canStartView(state) {
  if (state.state === 'clock_tampered') return { ok: false, reason: ERR.CLOCK, detail: 'clock tampered' };
  if (state.state === 'trial_active' || state.state === 'licensed') return { ok: true };
  return { ok: false, reason: ERR.LIMIT, detail: `state=${state.state}` };
}

// === trial 记录推进（首启落 trialStartAt；每次启动刷新 lastSeenAt）===
function nextTrialRecord(prevRecord, nowMs) {
  if (prevRecord && typeof prevRecord.trialStartAt === 'number') {
    return { trialStartAt: prevRecord.trialStartAt, lastSeenAt: nowMs };
  }
  return { trialStartAt: nowMs, lastSeenAt: nowMs };
}

// === deviceId（平台机器标识 SHA-256，三平台 + 注入读函数）===
// readMachineId 平台默认实现；测试注入假实现。
// 返回 Promise<string>（64 位十六进制）
function computeDeviceId(readMachineId) {
  return Promise.resolve()
    .then(() => readMachineId())
    .then((mid) => {
      const norm = String(mid || '').trim().toLowerCase();
      return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
    });
}

// 平台默认读取实现（child_process/fs 延迟加载，避免测试环境负担）
function makeDefaultMachineIdReader({ platform, execFileFn, readFileSyncFn }) {
  const pf = platform || process.platform;
  const exec = execFileFn || require('child_process').execFile;
  const readFs = readFileSyncFn || require('fs').readFileSync;
  return function readMachineId() {
    if (pf === 'darwin') {
      return new Promise((resolve, reject) => {
        exec('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], (err, stdout) => {
          if (err) return reject(err);
          const m = String(stdout).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
          if (!m) return reject(new Error('IOPlatformUUID not found'));
          resolve(m[1]);
        });
      });
    }
    if (pf === 'win32') {
      return new Promise((resolve, reject) => {
        exec('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], (err, stdout) => {
          if (err) return reject(err);
          const m = String(stdout).match(/MachineGuid\s+REG_SZ\s+(\S+)/);
          if (!m) return reject(new Error('MachineGuid not found'));
          resolve(m[1]);
        });
      });
    }
    // linux 及其它：/etc/machine-id 优先，退化 /var/lib/dbus/machine-id
    for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const v = readFs(p, 'utf8');
        if (v && v.trim()) return Promise.resolve(v);
      } catch (e) { /* 尝试下一个 */ }
    }
    return Promise.reject(new Error('machine-id not available'));
  };
}

module.exports = {
  ERR,
  TRIAL_DURATION_DAYS,
  TRIAL_MAX_ACCOUNTS,
  CLOCK_TOLERANCE_MS,
  DAY_MS,
  base32Encode,
  base32Decode,
  normalizeShortCode,
  isShortCode,
  CROCKFORD_ALPHABET,
  SHORT_CODE_LEN,
  encodeLicenseCode,
  verifyLicenseCode,
  isClockTampered,
  computeState,
  canAddAccount,
  canStartView,
  nextTrialRecord,
  computeDeviceId,
  makeDefaultMachineIdReader,
};
