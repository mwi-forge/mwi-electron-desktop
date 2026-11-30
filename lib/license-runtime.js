// lib/license-runtime.js - 授权机制运行时层（主进程粘合：持久化 / 凭证加密 / 代理出口网络）
// 设计定稿 v1.1：激活/心跳强制走软件内 mihomo 网关出口（v1.1 修订记录）；凭证 safeStorage 加密。
// 纯逻辑复用 lib/license.js；electron 相关能力（safeStorage / 网络）全部注入，保证 node 测试可跑。

const license = require('./license');

const STORE_KEYS = {
  trial: 'trialRecord',
  license: 'licenseRecord',
};

const HEARTBEAT_INTERVAL_MS = 7 * license.DAY_MS; // 每 7 天在线复核（v1.1）

// === 工厂：createLicenseRuntime(deps) ===
// deps:
//   store            electron-store 实例（name: 'license'）；测试注入内存 mock {get,set}
//   safeStorage      lib/safe-storage.js（encrypt/decrypt/isAvailable）；测试注入 mock
//   httpPostViaProxy ({ url, body, port, timeoutMs }) => Promise<{status, json}>
//                    经 mihomo 网关本地端口发 HTTPS POST；测试注入 mock
//   proxyProbe       ({ port, timeoutMs }) => Promise<{ok, error?}> 代理就绪探活
//   apiBase          激活服务基址（默认 mwi-license-svc.workers.dev）
//   gatewayPort      mihomo 控制面本地端口（默认 7890；生产由 socks-gateway 注入）
//   nowMs            () => number（默认 Date.now；测试注入）
function createLicenseRuntime(deps) {
  const store = deps.store;
  const safeStorage = deps.safeStorage;
  const httpPostViaProxy = deps.httpPostViaProxy;
  const proxyProbe = deps.proxyProbe;
  const apiBase = (deps.apiBase || 'https://mwi-license-svc.laoshe.workers.dev').replace(/\/$/, '');
  const gatewayPort = deps.gatewayPort || 7890;
  const now = deps.nowMs || Date.now;

  // --- 存取（licenseRecord.credential 经 safeStorage 加密落盘）---
  function getTrialRecord() {
    return store.get(STORE_KEYS.trial) || null;
  }

  function setTrialRecord(rec) {
    store.set(STORE_KEYS.trial, rec);
  }

  function getLicenseRecord() {
    const rec = store.get(STORE_KEYS.license) || null;
    if (!rec) return null;
    if (rec.credentialEncrypted && safeStorage && safeStorage.isAvailable()) {
      try {
        rec.credential = safeStorage.decrypt(rec.credentialEncrypted);
      } catch (e) {
        // 解密失败 = 凭证不可用（keychain 不随文件迁移，符合绑机器设计），按无凭证处理
        rec.credential = null;
      }
    }
    return rec;
  }

  function setLicenseRecord(rec) {
    const persist = Object.assign({}, rec);
    if (persist.credential && safeStorage && safeStorage.isAvailable()) {
      persist.credentialEncrypted = safeStorage.encrypt(String(persist.credential));
      delete persist.credential; // 明文不落盘
    }
    store.set(STORE_KEYS.license, persist);
  }

  // --- 状态查询（每次启动/心跳后调用，内部刷新 lastSeenAt）---
  // 返回 state（lib/license.computeState 结果）+ trial 信息，供渲染层展示
  function initState() {
    const nowMs = now();
    const prevTrial = getTrialRecord();
    const nextTrial = license.nextTrialRecord(prevTrial, nowMs);
    setTrialRecord(nextTrial);
    const licRec = getLicenseRecord();
    return license.computeState({
      trialRecord: nextTrial,
      licenseRecord: licRec,
      nowMs,
      lastSeenAtMs: nextTrial.lastSeenAt,
    });
  }

  // --- 激活前置：代理就绪检测（v1.1 修订：激活必须走软件内代理）---
  // 返回 { ok:true } 或 { ok:false, error:license.ERR.PROXY_DOWN, detail }
  async function ensureProxyReady() {
    try {
      const r = await proxyProbe({ port: gatewayPort, timeoutMs: 6000 });
      if (!r || !r.ok) {
        return { ok: false, error: license.ERR.PROXY_DOWN, detail: (r && r.detail) || 'proxy gateway not ready' };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: license.ERR.PROXY_DOWN, detail: e && e.message };
    }
  }

  // --- 激活（码验签离线先行 → 代理就绪 → 服务端绑定 → 凭证落盘）---
  // 返回 { ok:true, state, payload } 或 { ok:false, error, detail }
  async function activate(code) {
    // ① 离线验签（秒级反馈，格式/额度问题不耗流量）
    const v = license.verifyLicenseCode(code, require('./license-public-key').publicKeyPem);
    if (!v.ok) return { ok: false, error: v.error, detail: v.detail };

    // ② 代理就绪（v1.1：激活强制走软件内代理）
    const proxy = await ensureProxyReady();
    if (!proxy.ok) return proxy;

    // ③ 服务端绑定（一码一机在服务端落库；服务端返回激活凭证）
    let resp;
    try {
      resp = await httpPostViaProxy({
        url: `${apiBase}/activate`,
        body: { code: String(code || '').trim(), deviceId: await getDeviceIdCached() },
        port: gatewayPort,
        timeoutMs: 20000,
      });
    } catch (e) {
      return { ok: false, error: license.ERR.PROXY_DOWN, detail: 'activate request failed: ' + (e && e.message) };
    }
    if (resp.status !== 200 || !resp.json || resp.json.ok !== true) {
      const code2 = resp.json && resp.json.error;
      if (code2 === 'E_LICENSE_INVALID' || code2 === 'E_ALREADY_BOUND') {
        return { ok: false, error: 'E_LICENSE_INVALID', detail: resp.json && resp.json.detail };
      }
      return { ok: false, error: license.ERR.SERVER, detail: `status=${resp.status}` };
    }

    // ④ 落盘（凭证 safeStorage 加密；credential 含服务端签名与 exp）
    const { payload } = v;
    const rec = {
      payload,
      activatedAt: now(),
      deviceId: await getDeviceIdCached(),
      credential: resp.json.credential || null,
    };
    setLicenseRecord(rec);
    return { ok: true, state: initState(), payload };
  }

  // --- 心跳复核（距上次成功 >7 天时由调用方触发；吊销即时落盘下线）---
  // 返回 { ok:true, state } 或 { ok:false, error, detail }（失败不落盘，宽限期兜底）
  async function heartbeat() {
    const licRec = getLicenseRecord();
    if (!licRec || !licRec.credential) return { ok: false, error: license.ERR.SERVER, detail: 'no credential' };
    const proxy = await ensureProxyReady();
    if (!proxy.ok) return proxy;
    let resp;
    try {
      resp = await httpPostViaProxy({
        url: `${apiBase}/heartbeat`,
        body: { codeId: licRec.payload.codeId, deviceId: licRec.deviceId, credential: licRec.credential },
        port: gatewayPort,
        timeoutMs: 15000,
      });
    } catch (e) {
      return { ok: false, error: license.ERR.PROXY_DOWN, detail: e && e.message };
    }
    if (resp.status !== 200 || !resp.json || resp.json.ok !== true) {
      if (resp.json && resp.json.error === 'E_REVOKED') {
        licRec.revokedAt = now();
        setLicenseRecord(licRec); // 吊销即时下线
        return { ok: true, state: license.computeState({ licenseRecord: getLicenseRecord(), nowMs: now(), lastSeenAtMs: now() }) };
      }
      return { ok: false, error: license.ERR.SERVER, detail: `status=${resp.status}` };
    }
    if (resp.json.revokedAt && !licRec.revokedAt) {
      licRec.revokedAt = resp.json.revokedAt;
      setLicenseRecord(licRec);
    }
    return { ok: true, state: initState() };
  }

  // --- 自助解绑（走代理；服务端计数 ≤3）---
  async function deactivate() {
    const licRec = getLicenseRecord();
    if (!licRec) return { ok: false, error: license.ERR.SERVER, detail: 'no license' };
    const proxy = await ensureProxyReady();
    if (!proxy.ok) return proxy;
    let resp;
    try {
      resp = await httpPostViaProxy({
        url: `${apiBase}/deactivate`,
        body: { codeId: licRec.payload.codeId, deviceId: licRec.deviceId, credential: licRec.credential },
        port: gatewayPort,
        timeoutMs: 15000,
      });
    } catch (e) {
      return { ok: false, error: license.ERR.PROXY_DOWN, detail: e && e.message };
    }
    if (resp.status !== 200 || !resp.json || resp.json.ok !== true) {
      return { ok: false, error: license.ERR.SERVER, detail: (resp.json && resp.json.detail) || `status=${resp.status}` };
    }
    store.delete(STORE_KEYS.license); // 本地授权清除（用户数据不动）
    return { ok: true, state: initState() };
  }

  // --- deviceId 缓存（一次计算，进程内复用）---
  let deviceIdCache = null;
  function getDeviceIdCached() {
    if (deviceIdCache) return Promise.resolve(deviceIdCache);
    const reader = deps.machineIdReader || license.makeDefaultMachineIdReader({});
    return license.computeDeviceId(reader).then((id) => {
      deviceIdCache = id;
      return id;
    });
  }

  return {
    initState,
    ensureProxyReady,
    activate,
    heartbeat,
    deactivate,
    getTrialRecord,
    getLicenseRecord,
    getDeviceIdCached,
    HEARTBEAT_INTERVAL_MS,
  };
}

module.exports = { createLicenseRuntime, STORE_KEYS, HEARTBEAT_INTERVAL_MS };
