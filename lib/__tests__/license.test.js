// lib/__tests__/license.test.js - 授权码核心单测（验签 / 状态机 / 闸门 / trial / deviceId）
// 运行：node --test lib/__tests__/license.test.js
// 纯逻辑测试：时间与设备标识读取全部参数注入，不触 electron / 网络 / 文件系统。
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const license = require('../license');

const DAY = license.DAY_MS;

// 测试专用密钥对（每轮随机，私钥仅存在于测试进程内存）
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });

function makePayload(overrides) {
  return Object.assign(
    { codeId: 'lic_test0001', maxAccounts: 3, durationDays: 365, issuedAt: 1700000000000 },
    overrides,
  );
}

// ---------- base32 ----------
test('base32 编解码往返', () => {
  const bufs = [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from('hello world', 'utf8'),
    crypto.randomBytes(1),
    crypto.randomBytes(64),
    crypto.randomBytes(200),
  ];
  for (const b of bufs) {
    const enc = license.base32Encode(b);
    const dec = license.base32Decode(enc);
    assert.ok(dec.equals(b), `roundtrip fail len=${b.length}`);
    assert.ok(/^[A-Z2-7]*$/.test(enc), 'alphabet RFC4648');
    assert.equal(enc.includes('='), false, 'no padding');
  }
});

test('base32 解码非法字符返回 null', () => {
  assert.equal(license.base32Decode('AB!CD'), null);
  assert.equal(license.base32Decode('AB1CD-01'), null); // 1/0 不在 RFC4648 字母表
});

// ---------- 编码 / 验签往返 ----------
test('encode → verify 往返：payload 完整还原', () => {
  const payload = makePayload();
  const code = license.encodeLicenseCode(payload, PRIV);
  assert.ok(code.includes('-'), '分组码带连字符');
  const r = license.verifyLicenseCode(code, PUB);
  assert.equal(r.ok, true);
  assert.deepEqual(r.payload, payload);
});

test('篡改分组码任一字符 → 必须被拒（FORMAT 或 SIGNATURE）', () => {
  const payload = makePayload({ maxAccounts: 3 });
  const code = license.encodeLicenseCode(payload, PRIV);
  const tampered = code.replace(/^....../, (m) => (m[0] === 'A' ? 'B' + m.slice(1) : 'A' + m.slice(1)));
  const r = license.verifyLicenseCode(tampered, PUB);
  assert.equal(r.ok, false);
  assert.ok(
    [license.ERR.FORMAT, license.ERR.SIGNATURE].includes(r.error),
    `unexpected error: ${r.error}`,
  );
});

test('合法 payload + 错误签名 → E_LICENSE_SIGNATURE', () => {
  const payloadBuf = Buffer.from(JSON.stringify(makePayload()), 'utf8');
  const badSig = crypto.sign(null, Buffer.from('other data'), crypto.createPrivateKey(PRIV));
  const code = license.base32Encode(Buffer.concat([payloadBuf, badSig])).match(/.{1,5}/g).join('-');
  const r = license.verifyLicenseCode(code, PUB);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SIGNATURE);
});

test('用错误公钥验签 → E_LICENSE_SIGNATURE', () => {
  const other = crypto.generateKeyPairSync('ed25519');
  const code = license.encodeLicenseCode(makePayload(), PRIV);
  const r = license.verifyLicenseCode(code, other.publicKey.export({ type: 'spki', format: 'pem' }));
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SIGNATURE);
});

test('截断码 → E_LICENSE_FORMAT', () => {
  const code = license.encodeLicenseCode(makePayload(), PRIV);
  const r = license.verifyLicenseCode(code.slice(0, 12), PUB);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.FORMAT);
});

test('payload 字段缺失/非法 → E_LICENSE_PAYLOAD', () => {
  const bads = [
    makePayload({ codeId: '' }),
    makePayload({ maxAccounts: 0 }),
    makePayload({ maxAccounts: 2.5 }),
    makePayload({ durationDays: 0 }),
    makePayload({ durationDays: '365' }),
  ];
  for (const p of bads) {
    // 直接绕过 encode 的字段校验：手工拼 raw（payload 不合法也应有编码能力）
    const raw = Buffer.concat([
      Buffer.from(JSON.stringify(p), 'utf8'),
      crypto.sign(null, Buffer.from(JSON.stringify(p), 'utf8'), crypto.createPrivateKey(PRIV)),
    ]);
    const code = license.base32Encode(raw).match(/.{1,5}/g).join('-');
    const r = license.verifyLicenseCode(code, PUB);
    assert.equal(r.ok, false, JSON.stringify(p));
    assert.equal(r.error, license.ERR.PAYLOAD);
  }
});

// ---------- 状态机 ----------
test('无任何记录 → trial_active（额度 1，剩余 7 天）', () => {
  const s = license.computeState({ trialRecord: null, licenseRecord: null, nowMs: Date.now() });
  assert.equal(s.state, 'trial_active');
  assert.equal(s.maxAccounts, license.TRIAL_MAX_ACCOUNTS);
  assert.equal(s.daysLeft, license.TRIAL_DURATION_DAYS);
});

test('trial 3 天前启动 → trial_active 剩余 4 天', () => {
  const now = 1700000000000;
  const s = license.computeState({ trialRecord: { trialStartAt: now - 3 * DAY, lastSeenAt: now - DAY }, nowMs: now });
  assert.equal(s.state, 'trial_active');
  assert.equal(s.daysLeft, 4);
  assert.equal(s.maxAccounts, 1);
});

test('trial 8 天前启动 → trial_expired', () => {
  const now = 1700000000000;
  const s = license.computeState({ trialRecord: { trialStartAt: now - 8 * DAY, lastSeenAt: now - DAY }, nowMs: now });
  assert.equal(s.state, 'trial_expired');
  assert.equal(s.maxAccounts, 0);
});

test('licensed 未到期 → licensed（额度 = maxAccounts）', () => {
  const now = 1700000000000;
  const lic = { payload: makePayload({ maxAccounts: 5, durationDays: 365 }), activatedAt: now - 100 * DAY };
  const s = license.computeState({ licenseRecord: lic, nowMs: now });
  assert.equal(s.state, 'licensed');
  assert.equal(s.maxAccounts, 5);
  assert.equal(s.daysLeft, 265);
  assert.equal(s.expiresAt, lic.activatedAt + 365 * DAY);
});

test('licensed 过期 → licensed_expired（时长从激活时刻起算）', () => {
  const now = 1700000000000;
  const lic = { payload: makePayload({ durationDays: 30 }), activatedAt: now - 31 * DAY };
  const s = license.computeState({ licenseRecord: lic, nowMs: now });
  assert.equal(s.state, 'licensed_expired');
  assert.equal(s.maxAccounts, 0);
});

test('revokedAt → revoked（优先于有效期判定）', () => {
  const now = 1700000000000;
  const lic = { payload: makePayload({ durationDays: 365 }), activatedAt: now - DAY, revokedAt: now - 1000 };
  const s = license.computeState({ licenseRecord: lic, nowMs: now });
  assert.equal(s.state, 'revoked');
});

test('时钟回拨超容差 → clock_tampered（trial 与 licensed 均拦截）', () => {
  const now = 1700000000000;
  // 本地时钟被回拨 2 天（now 比 lastSeenAt 早 48h > 24h 容差）
  const s1 = license.computeState({ trialRecord: { trialStartAt: now + 10 * DAY, lastSeenAt: now + 2 * DAY }, nowMs: now });
  assert.equal(s1.state, 'clock_tampered');
  const s2 = license.computeState({
    licenseRecord: { payload: makePayload(), activatedAt: now + 10 * DAY },
    trialRecord: { trialStartAt: now + 10 * DAY, lastSeenAt: now + 2 * DAY },
    nowMs: now,
  });
  assert.equal(s2.state, 'clock_tampered');
});

test('时钟容差内（1 小时波动）不误判', () => {
  const now = 1700000000000;
  const s = license.computeState({ trialRecord: { trialStartAt: now - DAY, lastSeenAt: now + license.CLOCK_TOLERANCE_MS - 3600e3 }, nowMs: now });
  assert.notEqual(s.state, 'clock_tampered');
});

// ---------- 闸门 ----------
test('canAddAccount：trial_active 限 1 个', () => {
  const s = { state: 'trial_active', maxAccounts: 1 };
  assert.equal(license.canAddAccount(s, 0).ok, true);
  assert.equal(license.canAddAccount(s, 1).ok, false);
  assert.equal(license.canAddAccount(s, 1).reason, license.ERR.LIMIT);
});

test('canAddAccount：licensed 按 maxAccounts', () => {
  const s = { state: 'licensed', maxAccounts: 3 };
  assert.equal(license.canAddAccount(s, 2).ok, true);
  assert.equal(license.canAddAccount(s, 3).ok, false);
});

test('canAddAccount：非活跃状态全拒', () => {
  for (const st of ['trial_expired', 'licensed_expired', 'revoked', 'clock_tampered']) {
    assert.equal(license.canAddAccount({ state: st, maxAccounts: 5 }, 0).ok, false, st);
  }
});

test('canStartView：仅 trial_active / licensed 放行', () => {
  assert.equal(license.canStartView({ state: 'trial_active' }).ok, true);
  assert.equal(license.canStartView({ state: 'licensed' }).ok, true);
  for (const st of ['trial_expired', 'licensed_expired', 'revoked', 'clock_tampered']) {
    assert.equal(license.canStartView({ state: st }).ok, false, st);
  }
});

// ---------- trial 记录推进 ----------
test('nextTrialRecord：首启落 trialStartAt，后续保留起点刷 lastSeenAt', () => {
  const first = license.nextTrialRecord(null, 1000);
  assert.deepEqual(first, { trialStartAt: 1000, lastSeenAt: 1000 });
  const second = license.nextTrialRecord(first, 9999);
  assert.deepEqual(second, { trialStartAt: 1000, lastSeenAt: 9999 });
});

// ---------- deviceId ----------
test('computeDeviceId：注入 reader 输出 sha256 hex（64 位）且归一化 trim/lowercase', () => {
  return license.computeDeviceId(() => Promise.resolve('  ABC-UUID-123  ')).then((id) => {
    assert.equal(id, crypto.createHash('sha256').update('abc-uuid-123', 'utf8').digest('hex'));
    assert.match(id, /^[0-9a-f]{64}$/);
  });
});

test('makeDefaultMachineIdReader：linux 分支读 /etc/machine-id', () => {
  const reader = license.makeDefaultMachineIdReader({
    platform: 'linux',
    readFileSyncFn: (p) => {
      assert.equal(p, '/etc/machine-id');
      return 'abcd-1234\n';
    },
  });
  return reader().then((v) => assert.equal(v, 'abcd-1234\n'));
});

test('makeDefaultMachineIdReader：darwin 分支正则提取 IOPlatformUUID', () => {
  const reader = license.makeDefaultMachineIdReader({
    platform: 'darwin',
    execFileFn: (cmd, args, cb) => cb(null, '"IOPlatformUUID" = "ABCD-EFGH-1234"'),
  });
  return reader().then((v) => assert.equal(v, 'ABCD-EFGH-1234'));
});

test('makeDefaultMachineIdReader：win32 分支正则提取 MachineGuid', () => {
  const reader = license.makeDefaultMachineIdReader({
    platform: 'win32',
    execFileFn: (cmd, args, cb) => cb(null, '    MachineGuid    REG_SZ    9f8a7b6c-1111-2222-3333'),
  });
  return reader().then((v) => assert.equal(v, '9f8a7b6c-1111-2222-3333'));
});

// ---------- 评审增补：P1-1 顶层 lastSeenAtMs 解耦 ----------
test('licensed 态时钟回拨：顶层 lastSeenAtMs 独立生效（不依赖 trialRecord）', () => {
  const now = 1700000000000;
  const lic = { payload: makePayload({ durationDays: 365 }), activatedAt: now - DAY };
  // 无 trialRecord，仅顶层 lastSeenAtMs——回拨 48h 必须拦
  const s = license.computeState({ licenseRecord: lic, nowMs: now, lastSeenAtMs: now + 2 * DAY });
  assert.equal(s.state, 'clock_tampered');
  // 容差内正常
  const s2 = license.computeState({ licenseRecord: lic, nowMs: now, lastSeenAtMs: now + 3600e3 });
  assert.equal(s2.state, 'licensed');
});

// ---------- 评审增补：P2-3 坏公钥 PEM 不抛异常 ----------
test('无效公钥 PEM → 返回 FORMAT 而非抛异常', () => {
  const code = license.encodeLicenseCode(makePayload(), PRIV);
  const r = license.verifyLicenseCode(code, 'not a pem');
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.FORMAT);
});

// ---------- 评审增补：P2-4 clock_tampered 闸门错误码 ----------
test('clock_tampered 闸门返回 ERR.CLOCK（与额度限制可区分）', () => {
  const s = { state: 'clock_tampered', maxAccounts: 0 };
  assert.equal(license.canAddAccount(s, 0).reason, license.ERR.CLOCK);
  assert.equal(license.canStartView(s).reason, license.ERR.CLOCK);
});

// ---------- 评审增补用例缺口 M1：非整数天（ceil 语义保护）----------
test('daysLeft 向上取整：trial 剩 3.5 天 → 4；licensed 剩 264.8 天 → 265', () => {
  const now = 1700000000000;
  const t = license.computeState({ trialRecord: { trialStartAt: now - 3.5 * DAY, lastSeenAt: now }, nowMs: now });
  assert.equal(t.daysLeft, 4);
  const lic = license.computeState({
    licenseRecord: { payload: makePayload({ durationDays: 365 }), activatedAt: now - 100.2 * DAY },
    nowMs: now,
  });
  assert.equal(lic.daysLeft, 265);
});

// ---------- 评审增补用例缺口 M2：到期等值点（now === expiresAt 即过期）----------
test('到期等值点：licensed 与 trial 在 now === expiresAt 时均已过期', () => {
  const now = 1700000000000;
  const lic = license.computeState({
    licenseRecord: { payload: makePayload({ durationDays: 30 }), activatedAt: now - 30 * DAY },
    nowMs: now,
  });
  assert.equal(lic.state, 'licensed_expired');
  const t = license.computeState({ trialRecord: { trialStartAt: now - 7 * DAY, lastSeenAt: now }, nowMs: now });
  assert.equal(t.state, 'trial_expired');
});

// ---------- 评审增补用例缺口 M3：maxAccounts=1 合法签发面（与 TRIAL_MAX_ACCOUNTS 对齐）----------
test('maxAccounts=1 的签名往返正确放行', () => {
  const code = license.encodeLicenseCode(makePayload({ maxAccounts: 1 }), PRIV);
  const r = license.verifyLicenseCode(code, PUB);
  assert.equal(r.ok, true);
  assert.equal(r.payload.maxAccounts, 1);
});

// ---------- 评审增补用例缺口 M4：raw 落在 33..64 字节 → FORMAT（防短签名穿透）----------
test('raw 不足 65 字节（合法 JSON + 短签名）→ FORMAT', () => {
  const payloadBuf = Buffer.from('{"codeId":"a","maxAccounts":1,"durationDays":1,"issuedAt":0}', 'utf8');
  const raw = Buffer.concat([payloadBuf, Buffer.alloc(6)]); // 58 + 6 = 64 字节
  const code = license.base32Encode(raw).match(/.{1,5}/g).join('-');
  const r = license.verifyLicenseCode(code, PUB);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.FORMAT);
});

// ---------- 评审增补用例缺口 M5：时钟容差精确等值点不误判 ----------
test('时钟容差等值点：now 比 lastSeenAt 恰早 24h → 不判篡改', () => {
  const now = 1700000000000;
  const s = license.computeState({ trialRecord: { trialStartAt: now - DAY, lastSeenAt: now + license.CLOCK_TOLERANCE_MS }, nowMs: now });
  assert.notEqual(s.state, 'clock_tampered');
});

// ---------- 评审增补用例缺口 M7：吊销优先于过期（组合态）----------
test('既吊销又过期 → 仍判 revoked', () => {
  const now = 1700000000000;
  const lic = { payload: makePayload({ durationDays: 30 }), activatedAt: now - 60 * DAY, revokedAt: now - 40 * DAY };
  const s = license.computeState({ licenseRecord: lic, nowMs: now });
  assert.equal(s.state, 'revoked');
});
