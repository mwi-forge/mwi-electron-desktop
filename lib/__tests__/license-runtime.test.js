// lib/__tests__/license-runtime.test.js - 授权运行时层单测（持久化/加密落盘/激活链路/心跳/解绑）
// 运行：node --test lib/__tests__/license-runtime.test.js
// electron 能力（store/safeStorage/网络）全部 mock 注入，不触真实 keychain 与网络。
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const license = require('../license');
const { createLicenseRuntime } = require('../license-runtime');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });

// 公钥注入：runtime 内部 require license-public-key —— 测试用 Module._load hook 太重，
// 改为直接生成有效码（公钥占位文件不影响激活链路逻辑测试的前提是验签通过），
// 因此用 require cache 替换：临时覆写 module exports。
const pubKeyModulePath = require.resolve('../license-public-key');
const origPubModule = require.cache[pubKeyModulePath];
require.cache[pubKeyModulePath] = { id: pubKeyModulePath, filename: pubKeyModulePath, loaded: true, exports: { publicKeyPem: PUB } };

const DAY = license.DAY_MS;

function makeMockStore() {
  const data = {};
  return {
    data,
    // 对齐 electron-store 真实语义：get 返回反序列化副本，调用方修改副本不污染存储
    get: (k) => (k in data ? JSON.parse(JSON.stringify(data[k])) : null),
    set: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); },
    delete: (k) => { delete data[k]; },
  };
}

function makeMockSafeStorage({ broken = false } = {}) {
  return {
    isAvailable: () => true,
    encrypt: (s) => Buffer.from('enc:' + s, 'utf8').toString('base64'),
    decrypt: (b64) => {
      const s = Buffer.from(b64, 'base64').toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('decrypt failed');
      if (broken) throw new Error('keychain unavailable');
      return s.slice(4);
    },
  };
}

function makeCode(payloadOverrides) {
  const payload = Object.assign(
    { codeId: 'lic_t' + crypto.randomBytes(3).toString('hex'), maxAccounts: 3, durationDays: 365, issuedAt: 1700000000000 },
    payloadOverrides,
  );
  const code = license.encodeLicenseCode(payload, PRIV);
  return { code, payload };
}

// --- 基础：首启 trial ---
test('initState 首启：落 trialStartAt 并返回 trial_active', () => {
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    httpPostViaProxy: async () => { throw new Error('should not call'); },
    proxyProbe: async () => ({ ok: true }),
    nowMs: () => 1700000000000,
  });
  const s = rt.initState();
  assert.equal(s.state, 'trial_active');
  assert.equal(s.maxAccounts, 1);
  const rec = rt.getTrialRecord();
  assert.equal(rec.trialStartAt, 1700000000000);
  assert.equal(rec.lastSeenAt, 1700000000000);
});

test('initState 二次启动：保留 trialStartAt 刷新 lastSeenAt', () => {
  let t = 1700000000000;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    httpPostViaProxy: async () => { throw new Error('x'); },
    proxyProbe: async () => ({ ok: true }),
    nowMs: () => t,
  });
  rt.initState();
  t += 3 * DAY;
  rt.initState();
  const rec = rt.getTrialRecord();
  assert.equal(rec.trialStartAt, 1700000000000);
  assert.equal(rec.lastSeenAt, 1700000000000 + 3 * DAY);
});

// --- 激活链路 ---
test('activate：坏码离线验签失败，不发起网络请求', async () => {
  let called = 0;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    httpPostViaProxy: async () => { called++; return { status: 200, json: { ok: true } }; },
    proxyProbe: async () => ({ ok: true }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate('XXXX-INVALID');
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.FORMAT);
  assert.equal(called, 0, '验签失败不耗流量');
});

test('activate：代理未就绪 → E_PROXY_DOWN（激活前置）', async () => {
  const { code } = makeCode();
  let postCalled = 0;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    httpPostViaProxy: async () => { postCalled++; return { status: 200, json: { ok: true } }; },
    proxyProbe: async () => ({ ok: false, detail: 'gateway down' }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.PROXY_DOWN);
  assert.equal(postCalled, 0, '代理未就绪不发激活请求');
});

test('activate 全链路成功：绑定请求 → 凭证加密落盘 → licensed', async () => {
  const { code, payload } = makeCode();
  const store = makeMockStore();
  const calls = [];
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async (req) => {
      calls.push(req);
      return { status: 200, json: { ok: true, credential: 'cred-token-abc' } };
    },
    gatewayPort: 7897,
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, true);
  assert.equal(r.state.state, 'licensed');
  assert.equal(r.payload.codeId, payload.codeId);
  // 网络请求：走指定网关端口 + deviceId 已带上
  assert.equal(calls.length, 1);
  assert.equal(calls[0].port, 7897);
  assert.match(calls[0].url, /\/activate$/);
  assert.match(calls[0].body.deviceId, /^[0-9a-f]{64}$/);
  // 凭证加密落盘：store 内无明文 credential，有 credentialEncrypted（base64）
  const persisted = store.data.licenseRecord;
  assert.equal(persisted.credential, undefined);
  assert.match(persisted.credentialEncrypted, /^[A-Za-z0-9+/=]+$/);
  assert.ok(Buffer.from(persisted.credentialEncrypted, 'base64').toString('utf8').startsWith('enc:'), '密文为 mock 加密产物');
  assert.equal(rt.getLicenseRecord().credential, 'cred-token-abc');
});

test('activate：服务端拒（码已绑他机）→ E_LICENSE_INVALID', async () => {
  const { code } = makeCode();
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 409, json: { ok: false, error: 'E_ALREADY_BOUND', detail: 'bound to another device' } }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'E_LICENSE_INVALID');
});

test('activate：服务端 500 → E_SERVER', async () => {
  const { code } = makeCode();
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 500, json: null }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SERVER);
});

test('activate：网络异常（代理出口断）→ E_PROXY_DOWN', async () => {
  const { code } = makeCode();
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => { throw new Error('ECONNREFUSED via gateway'); },
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.PROXY_DOWN);
});

// --- 心跳 ---
test('heartbeat：服务端下发吊销 → revokedAt 落盘 → state revoked', async () => {
  const store = makeMockStore();
  const now = 1700000000000;
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async (req) => {
      assert.match(req.url, /\/heartbeat$/);
      return { status: 200, json: { ok: true, revokedAt: now - 1000 } };
    },
    nowMs: () => now,
  });
  // 预置已激活记录
  store.set('licenseRecord', { payload: { codeId: 'lic_hb', maxAccounts: 3, durationDays: 365, issuedAt: now }, activatedAt: now - DAY, deviceId: 'd', credential: 'c' });
  const r = await rt.heartbeat();
  assert.equal(r.ok, true);
  assert.equal(r.state.state, 'revoked');
  assert.ok(store.data.licenseRecord.revokedAt);
});

test('heartbeat：无凭证 → E_SERVER（宽限期兜底，不落盘）', async () => {
  const store = makeMockStore();
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage({ broken: true }),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true } }),
    nowMs: () => 1700000000000,
  });
  store.set('licenseRecord', { payload: { codeId: 'x', maxAccounts: 3, durationDays: 365, issuedAt: 1 }, activatedAt: 2, deviceId: 'd', credentialEncrypted: Buffer.from('garbage').toString('base64') });
  assert.equal(rt.getLicenseRecord().credential, null, '解密失败按无凭证处理');
  const r = await rt.heartbeat();
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SERVER);
});

// --- 解绑 ---
test('deactivate 成功：本地授权清除 → 回到 trial_active（用户数据不动）', async () => {
  const store = makeMockStore();
  const now = 1700000000000;
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async (req) => {
      assert.match(req.url, /\/deactivate$/);
      return { status: 200, json: { ok: true } };
    },
    nowMs: () => now,
  });
  store.set('licenseRecord', { payload: { codeId: 'lic_da', maxAccounts: 3, durationDays: 365, issuedAt: now }, activatedAt: now - DAY, deviceId: 'd', credential: 'c' });
  const r = await rt.deactivate();
  assert.equal(r.ok, true);
  assert.equal(store.data.licenseRecord, undefined);
  assert.equal(r.state.state, 'trial_active');
});

test('deactivate：服务端拒绝（超限等）→ E_SERVER，本地授权保留', async () => {
  const store = makeMockStore();
  const now = 1700000000000;
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 403, json: { ok: false, detail: 'unbind limit reached' } }),
    nowMs: () => now,
  });
  store.set('licenseRecord', { payload: { codeId: 'lic_da2', maxAccounts: 3, durationDays: 365, issuedAt: now }, activatedAt: now - DAY, deviceId: 'd', credential: 'c' });
  const r = await rt.deactivate();
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SERVER);
  assert.ok(store.data.licenseRecord, '失败不清本地授权');
});
