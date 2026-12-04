// lib/__tests__/license-runtime.test.js - 授权运行时层单测（持久化/加密落盘/激活链路/心跳/解绑）
// 运行：node --test lib/__tests__/license-runtime.test.js
// electron 能力（store/safeStorage/网络）全部 mock 注入，不触真实 keychain 与网络。
const { test, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const license = require('../license');
const { createLicenseRuntime } = require('../license-runtime');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });

// 公钥注入：runtime 内部 require license-public-key —— 测试用 Module._load hook 太重，
// 改为直接生成有效码（公钥占位文件不影响激活链路逻辑测试的前提是验签通过），
// 因此用 require cache 替换：临时覆写 module exports；测试结束恢复，不污染同进程其它单测。
const pubKeyModulePath = require.resolve('../license-public-key');
const origPubModule = require.cache[pubKeyModulePath];
require.cache[pubKeyModulePath] = { id: pubKeyModulePath, filename: pubKeyModulePath, loaded: true, exports: { publicKeyPem: PUB } };
after(() => {
  if (origPubModule) require.cache[pubKeyModulePath] = origPubModule;
  else delete require.cache[pubKeyModulePath];
});

// 默认 machine-id 读取替换为固定桩：容器/CI 环境无 /etc/machine-id、无 IOPlatformUUID，
// 未注入时 activate 链路在 deviceId 步全数 E_SERVER（Issue#30 期间定位，PR#31 测试基建缺陷）。
// 用例各自注入的 machineIdReader 不受影响；after 恢复，不污染同进程其它单测。
const origMakeDefaultReader = license.makeDefaultMachineIdReader;
license.makeDefaultMachineIdReader = () => () => Promise.resolve('test-machine-id-stable');
after(() => { license.makeDefaultMachineIdReader = origMakeDefaultReader; });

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
      return { status: 200, json: { ok: true, credential: 'cred-token-abc', licId: 'lic_f60b839bdeaa', licensePayload: { maxAccounts: 3, durationDays: 365 } } };
    },
    gatewayPort: 7897,
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, true);
  assert.equal(r.state.state, 'licensed');
  assert.equal(r.payload.codeId, 'lic_f60b839bdeaa'); // 新模型：codeId = 服务端 licId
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
test('heartbeat：服务端下发吊销（密文预置）→ revokedAt 落盘且无明文回写', async () => {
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
  // 预置已激活记录（密文形态，与真实落盘一致）
  store.set('licenseRecord', { payload: { codeId: 'lic_hb', maxAccounts: 3, durationDays: 365, issuedAt: now }, activatedAt: now - DAY, deviceId: 'd', credentialEncrypted: Buffer.from('enc:c', 'utf8').toString('base64') });
  const r = await rt.heartbeat();
  assert.equal(r.ok, true);
  assert.equal(r.state.state, 'revoked');
  assert.ok(store.data.licenseRecord.revokedAt);
  assert.equal(store.data.licenseRecord.credential, undefined, '落盘无明文凭证');
});

test('heartbeat：服务端 E_REVOKED 错误路径 → 同样吊销落盘', async () => {
  const store = makeMockStore();
  const now = 1700000000000;
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 410, json: { ok: false, error: 'E_REVOKED' } }),
    nowMs: () => now,
  });
  store.set('licenseRecord', { payload: { codeId: 'lic_hb2', maxAccounts: 3, durationDays: 365, issuedAt: now }, activatedAt: now - DAY, deviceId: 'd', credentialEncrypted: Buffer.from('enc:c2', 'utf8').toString('base64') });
  const r = await rt.heartbeat();
  assert.equal(r.ok, true);
  assert.equal(r.state.state, 'revoked');
});

test('heartbeat：服务端 500 失败 → store 完全不变（宽限期兜底）', async () => {
  const store = makeMockStore();
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 500, json: null }),
    nowMs: () => 1700000000000,
  });
  store.set('licenseRecord', { payload: { codeId: 'lic_hb3', maxAccounts: 3, durationDays: 365, issuedAt: 1 }, activatedAt: 2, deviceId: 'd', credentialEncrypted: Buffer.from('enc:c3', 'utf8').toString('base64') });
  const before = JSON.stringify(store.data); // 预置后的字节快照
  const r = await rt.heartbeat();
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SERVER);
  // 失败不得修改持久化状态（宽限期内原授权仍有效）——字节级不变断言
  assert.equal(JSON.stringify(store.data), before);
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

// ---------- 评审 V1：坏码必须严格先于任何网络探活 ----------
test('activate：坏码连探活都不发起（离线验签严格前置）', async () => {
  let probeCalled = 0;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => { probeCalled++; return { ok: true }; },
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true, credential: 'c' } }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate('XXXX-INVALID');
  assert.equal(r.ok, false);
  assert.equal(probeCalled, 0, '验签失败不发起探活');
});

// ---------- 评审 V2：safeStorage 不可用绝不静默明文落盘 ----------
test('activate：safeStorage 不可用 → 激活失败且磁盘无任何明文凭证', async () => {
  const { code } = makeCode();
  const store = makeMockStore();
  const rt = createLicenseRuntime({
    store,
    safeStorage: { isAvailable: () => false, encrypt: () => { throw new Error('no keyring'); }, decrypt: () => { throw new Error('no keyring'); } },
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true, credential: 'cred-SECRET' } }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false, '加密不可用不得进入 licensed');
  const persisted = store.data.licenseRecord;
  if (persisted) {
    assert.equal(persisted.credential, undefined, '磁盘绝无明文凭证');
  }
});

test('activate：encrypt 抛错 → 激活失败且磁盘无明文凭证', async () => {
  const { code } = makeCode();
  const store = makeMockStore();
  const rt = createLicenseRuntime({
    store,
    safeStorage: { isAvailable: () => true, encrypt: () => { throw new Error('encrypt boom'); }, decrypt: () => { throw new Error('x'); } },
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true, credential: 'cred-SECRET' } }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false);
  assert.equal(store.data.licenseRecord || undefined, undefined, '磁盘无授权记录（无明文落盘）');
});

// ---------- 评审 V4：时钟回拨（trial/licensed 两态，锚点不被回拨污染）----------
test('initState：trial 态时钟回拨 >24h → clock_tampered 且锚点保持高水位', () => {
  const store = makeMockStore();
  let t = 1700000000000;
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    httpPostViaProxy: async () => { throw new Error('x'); },
    proxyProbe: async () => ({ ok: true }),
    nowMs: () => t,
  });
  rt.initState(); // T0 首启
  t += 3 * DAY;
  rt.initState(); // 正常前进
  t -= 40 * DAY;  // 回拨 40 天
  const s = rt.initState();
  assert.equal(s.state, 'clock_tampered');
  // 锚点未被回拨拉低（保持回拨前的高水位）
  const rec = rt.getTrialRecord();
  assert.equal(rec.lastSeenAt, 1700000000000 + 3 * DAY);
});

test('initState：licensed 态时钟回拨（无 trialRecord 依赖）→ clock_tampered', () => {
  const store = makeMockStore();
  const now = 1700000000000;
  store.set('licenseRecord', { payload: { codeId: 'lic_cb', maxAccounts: 3, durationDays: 365, issuedAt: now - DAY }, activatedAt: now - DAY, deviceId: 'd', credentialEncrypted: Buffer.from('enc:c', 'utf8').toString('base64') });
  store.set('trialRecord', { trialStartAt: now - 2 * DAY, lastSeenAt: now });
  const rt = createLicenseRuntime({
    store,
    safeStorage: makeMockSafeStorage(),
    httpPostViaProxy: async () => { throw new Error('x'); },
    proxyProbe: async () => ({ ok: true }),
    nowMs: () => now - 40 * DAY, // 回拨 40 天
  });
  const s = rt.initState();
  assert.equal(s.state, 'clock_tampered');
});

// ---------- 评审 V5 附带：超长/非字符串码输入防护 ----------
test('activate：超长码（>2048）与非字符串输入 → FORMAT 且零网络', async () => {
  let probeCalled = 0;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => { probeCalled++; return { ok: true }; },
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true } }),
    nowMs: () => 1700000000000,
  });
  const r1 = await rt.activate('X'.repeat(2049));
  assert.equal(r1.ok, false);
  const r2 = await rt.activate(12345);
  assert.equal(r2.ok, false);
  assert.equal(probeCalled, 0);
});

// ---------- Issue#29 短码模型：响应完整性校验 ----------
test('activate：服务端响应缺 licId/licensePayload → E_SERVER（宁可不进 licensed）', async () => {
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true, credential: 'cred' } }), // 缺 licId/licensePayload
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(require('../license').CROCKFORD_ALPHABET.slice(0, 25)); // 25 位合法 Crockford 短码（程序生成防手数错）
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.SERVER);
  assert.match(r.detail, /incomplete/);
});

test('activate：短码归一化（O→0 / I、L→1）后发规范化形式', async () => {
  let sent = null;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    proxyProbe: async () => ({ ok: true }),
    httpPostViaProxy: async (req) => { sent = req.body.code; return { status: 200, json: { ok: true, credential: 'c', licId: 'A0BCDEFGHJKMNPQRSTVWXYZ1', licensePayload: { maxAccounts: 1, durationDays: 30 } } }; },
    nowMs: () => 1700000000000,
  });
  await rt.activate('abcdefghojklmn0pqrstvwxyz'); // 含 O/L（映射→0/1）的小写输入
  assert.equal(sent, license.normalizeShortCode('abcdefghojklmn0pqrstvwxyz')); // 规范化：大写 + O→0 / I,L→1
});

// ---------- Issue#29 联调修复：控制面网关按需自启 ----------
test('ensureProxyChannel：无现有网关 → 从订阅节点 allocate → 成功且请求走分配端口', async () => {
  const { code } = makeCode();
  const allocCalls = [];
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    listGatewayPorts: () => [],
    pickGatewayNode: async () => [{ server: 'n1.example.com', port: 443, password: 'secret-a' }],
    allocateGateway: async (node) => {
      allocCalls.push(node.server);
      return { id: 'gw-7891', port: 7891 };
    },
    releaseGateway: async () => {},
    proxyProbe: async ({ port }) => ({ ok: true, port }),
    httpPostViaProxy: async (req) => {
      assert.equal(req.port, 7891, '请求必须走分配的网关端口');
      return { status: 200, json: { ok: true, credential: 'c', licId: 'lic_x', licensePayload: { maxAccounts: 3, durationDays: 365 } } };
    },
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, true);
  assert.deepEqual(allocCalls, ['n1.example.com']);
});

test('ensureProxyChannel：首节点探活失败 → release 泄漏防护 + 换下一节点成功', async () => {
  const { code } = makeCode();
  const released = [];
  const probes = [];
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    listGatewayPorts: () => [],
    pickGatewayNode: async () => [
      { server: 'bad.example.com', port: 443 },
      { server: 'good.example.com', port: 443 },
    ],
    allocateGateway: async (node) => ({ id: 'gw-' + node.server, port: node.server.startsWith('bad') ? 7891 : 7892 }),
    releaseGateway: async (id) => { released.push(id); },
    proxyProbe: async ({ port }) => {
      probes.push(port);
      return { ok: port === 7892 };
    },
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true, credential: 'c', licId: 'lic_x', licensePayload: { maxAccounts: 3, durationDays: 365 } } }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, true);
  assert.deepEqual(released, ['gw-bad.example.com'], '探活失败节点立即释放防 mihomo 泄漏');
  assert.deepEqual(probes, [7891, 7892]);
});

test('ensureProxyChannel：全部候选失败 → E_PROXY_DOWN', async () => {
  const { code } = makeCode();
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    listGatewayPorts: () => [],
    pickGatewayNode: async () => [{ server: 'n1.example.com', port: 443 }],
    allocateGateway: async () => { throw new Error('spawn failed'); },
    releaseGateway: async () => {},
    proxyProbe: async () => ({ ok: false }),
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true } }),
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, false);
  assert.equal(r.error, license.ERR.PROXY_DOWN);
});

test('ensureProxyChannel：现有网关端口复用优先（不 allocate）', async () => {
  const { code } = makeCode();
  let allocCalled = 0;
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    listGatewayPorts: () => [7890],
    pickGatewayNode: async () => { throw new Error('should not pick'); },
    allocateGateway: async () => { allocCalled++; return { id: 'gw-x', port: 7891 }; },
    releaseGateway: async () => {},
    proxyProbe: async ({ port }) => ({ ok: port === 7890 }),
    httpPostViaProxy: async (req) => {
      assert.equal(req.port, 7890, '复用现有网关端口');
      return { status: 200, json: { ok: true, credential: 'c', licId: 'lic_x', licensePayload: { maxAccounts: 3, durationDays: 365 } } };
    },
    nowMs: () => 1700000000000,
  });
  const r = await rt.activate(code);
  assert.equal(r.ok, true);
  assert.equal(allocCalled, 0);
});

// ---------- Issue#29 追加：终身版（--days 0）与可观测性 ----------
test('computeState：durationDays=0 → licensed 永久（lifetime 标记，无到期）', () => {
  const now = 1700000000000;
  const lic = { payload: { codeId: 'lic_life', maxAccounts: 5, durationDays: 0, issuedAt: now }, activatedAt: now - 400 * DAY };
  const s = license.computeState({ licenseRecord: lic, nowMs: now });
  assert.equal(s.state, 'licensed');
  assert.equal(s.lifetime, true);
  assert.equal(s.daysLeft, null);
  assert.equal(s.expiresAt, null);
});

test('ensureProxyChannel：onTrace 回调落三级结果', async () => {
  const traces = [];
  const rt = createLicenseRuntime({
    store: makeMockStore(),
    safeStorage: makeMockSafeStorage(),
    listGatewayPorts: () => [],
    pickGatewayNode: async () => [{ server: 'n1.example.com', port: 443 }],
    allocateGateway: async () => ({ id: 'gw-7891', port: 7891 }),
    releaseGateway: async () => {},
    proxyProbe: async ({ port }) => ({ ok: true, port }),
    httpPostViaProxy: async () => ({ status: 200, json: { ok: true, credential: 'c', licId: 'lic_x', licensePayload: { maxAccounts: 3, durationDays: 0 } } }),
    onTrace: (msg) => traces.push(msg),
    nowMs: () => 1700000000000,
  });
  await rt.activate('ABCDEF0123GHJKMNPQRSTVWXYZ1'.replace(/[ILOU]/g, 'A').slice(0, 25));
  assert.ok(traces.some((t) => /on-demand gateway ready/.test(t)), '自启成功落 trace');
});
