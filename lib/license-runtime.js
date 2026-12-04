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
  const onTrace = deps.onTrace || function () {}; // 可观测性（评审 P1-1）：三级策略每级结果落 trace，生产装配传 logs.warn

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
    if (rec.credentialEncrypted) {
      // 有密文但加密能力不可用（keychain 不随文件迁移等）→ 凭证按不可用处理（绑机器设计）
      if (!safeStorage || !safeStorage.isAvailable()) {
        rec.credential = null;
        return rec;
      }
      try {
        rec.credential = safeStorage.decrypt(rec.credentialEncrypted);
      } catch (e) {
        rec.credential = null; // 解密失败 = 凭证不可用，按无凭证处理
      }
    }
    return rec;
  }

  function setLicenseRecord(rec) {
    const persist = Object.assign({}, rec);
    if (persist.credential) {
      // 凭证明文不落盘红线（评审 P0-2）：加密能力不可用时绝不静默明文写入
      if (!safeStorage || !safeStorage.isAvailable()) {
        throw new Error('safeStorage unavailable: refusing to persist credential in plaintext');
      }
      persist.credentialEncrypted = safeStorage.encrypt(String(persist.credential));
      delete persist.credential;
    }
    store.set(STORE_KEYS.license, persist);
  }

  // --- 状态查询（每次启动/心跳后调用）---
  // 时钟锚点采用高水位单调策略（评审 P0-1 修复）：
  //   先取历史锚点 prevSeen 判回拨，落盘值取 max(prevSeen, nowMs) 不被回拨拉低；
  //   computeState 收 prevSeen（相对历史判回拨），而非刚写入的当前时间。
  function initState() {
    const nowMs = now();
    const prevTrial = getTrialRecord();
    const prevSeen = prevTrial && typeof prevTrial.lastSeenAt === 'number' ? prevTrial.lastSeenAt : undefined;
    const highWater = typeof prevSeen === 'number' && prevSeen > nowMs ? prevSeen : nowMs;
    setTrialRecord(license.nextTrialRecord(prevTrial, highWater));
    const licRec = getLicenseRecord();
    return license.computeState({
      trialRecord: getTrialRecord(),
      licenseRecord: licRec,
      nowMs,
      lastSeenAtMs: prevSeen,
    });
  }

  // --- 激活前置：代理通道就绪（v1.1 修订 + Issue#29 联调修复：网关按需自启）---
  // 背景：mihomo 网关是「启动账号时才拉起」的——用户只配订阅、没启动任何账号时，
  // 固定端口探活必然失败（2026-12-04 老沈试用实测）。三级策略：
  //   ① 复用现有网关端口（账号启动过的场景）
  //   ② 无网关 → 从账号绑定的订阅节点按需 allocate 控制面网关（探活失败换下一节点，最多 3 个，
  //      失败节点立即 release 防 mihomo 泄漏）
  //   ③ 兜底写死端口（防御性保留，旧装配无网关注入时仍可用）
  // 返回 { ok:true, port }（port 供 activate/heartbeat 请求使用）或 { ok:false, error:PROXY_DOWN }
  async function ensureProxyChannel() {
    // ① 现有网关端口
    let ports = [];
    try {
      ports = (deps.listGatewayPorts ? deps.listGatewayPorts() : []).filter(Number.isInteger);
    } catch (e) { /* 装配缺失按空处理 */ }
    for (const port of ports) {
      try {
        const r = await proxyProbe({ port, timeoutMs: 6000 });
        if (r && r.ok) {
          onTrace(`proxy channel: reuse existing gateway port=${port}`);
          return { ok: true, port };
        }
        onTrace(`proxy channel: existing gateway port=${port} probe failed`);
      } catch (e) {
        onTrace(`proxy channel: existing gateway port=${port} probe error: ${e && e.message}`);
      }
    }

    // ② 按需自启：账号绑定的订阅节点 → allocate 控制面网关
    if (deps.pickGatewayNode && deps.allocateGateway) {
      let nodes = [];
      try {
        nodes = await deps.pickGatewayNode();
      } catch (e) { /* 节点解析失败按空处理（解密失败等） */ }
      for (const node of nodes.slice(0, 3)) {
        let gwPort = null;
        let gid = null;
        try {
          const gw = await deps.allocateGateway(node);
          gwPort = gw.port;
          gid = gw.id;
        } catch (e) {
          onTrace(`proxy channel: allocate failed for ${node.server}:${node.port}: ${e && e.message}`);
          continue; // 该节点起不来，换下一个
        }
        try {
          const r = await proxyProbe({ port: gwPort, timeoutMs: 6000 });
          if (r && r.ok) {
            onTrace(`proxy channel: on-demand gateway ready port=${gwPort} node=${node.server}（常驻供心跳复用，quit 时 releaseAll 兜底）`);
            return { ok: true, port: gwPort };
          }
          onTrace(`proxy channel: gateway port=${gwPort} probe failed`);
        } catch (e) {
          onTrace(`proxy channel: gateway port=${gwPort} probe error: ${e && e.message}`);
        }
        // 探活失败：释放刚起的网关（refCount 归零销毁），防 mihomo 泄漏
        try { if (gid) await deps.releaseGateway(gid); } catch (e) { /* 释放失败静默 */ }
      }
    }

    // ③ 兜底：固定端口（防御性保留）
    try {
      const r = await proxyProbe({ port: gatewayPort, timeoutMs: 6000 });
      if (r && r.ok) return { ok: true, port: gatewayPort };
    } catch (e) { /* 全部失败 */ }

    return { ok: false, error: license.ERR.PROXY_DOWN, detail: 'no usable proxy gateway（请确认订阅已导入且节点可用）' };
  }

  // 兼容旧名（probeProxy IPC 通道）：返回含 port
  const ensureProxyReady = ensureProxyChannel;

  // --- 激活（Issue#29 短码模型：短码=服务端凭证，长码=Ed25519 兼容）---
  // 返回 { ok:true, state, payload } 或 { ok:false, error, detail }
  async function activate(code) {
    // ⓪ 输入防护（超长/非字符串码直接拒）
    if (typeof code !== 'string' || code.length === 0 || code.length > 2048) {
      return { ok: false, error: license.ERR.FORMAT, detail: 'invalid code input' };
    }

    // ① 分流：短码（≤25，Crockford）格式校验本地即拒；长码走 Ed25519 离线验签（兼容已发码）
    let wireCode; // 发给服务端的码（短码发规范化形式）
    if (license.isShortCode(code)) {
      wireCode = license.normalizeShortCode(code);
    } else {
      const v = license.verifyLicenseCode(code.trim(), require('./license-public-key').publicKeyPem);
      if (!v.ok) return { ok: false, error: v.error, detail: v.detail };
      wireCode = code.trim();
    }

    // ② 代理通道就绪（v1.1：激活强制走软件内代理；网关按需自启，动态 port）
    const proxy = await ensureProxyChannel();
    if (!proxy.ok) return proxy;

    // ③ deviceId（独立于网络异常分类；本机标识读取失败 ≠ 代理问题；维持统一返回契约）
    let deviceId;
    try {
      deviceId = await getDeviceIdCached();
    } catch (e) {
      return { ok: false, error: license.ERR.SERVER, detail: 'deviceId unavailable: ' + (e && e.message) };
    }

    // ④ 服务端绑定（一码一机在服务端落库；payload 单一可信源 = 服务端响应）
    let resp;
    try {
      resp = await httpPostViaProxy({
        url: `${apiBase}/activate`,
        body: { code: wireCode, deviceId },
        port: proxy.port,
        timeoutMs: 20000,
      });
    } catch (e) {
      return { ok: false, error: license.ERR.PROXY_DOWN, detail: 'activate request failed: ' + (e && e.message) };
    }
    if (resp.status !== 200 || !resp.json || resp.json.ok !== true) {
      const serverErr = resp.json && resp.json.error;
      if (serverErr === license.ERR.INVALID || serverErr === 'E_ALREADY_BOUND') {
        return { ok: false, error: license.ERR.INVALID, detail: resp.json && resp.json.detail };
      }
      return { ok: false, error: license.ERR.SERVER, detail: `status=${resp.status}` };
    }
    // 响应完整性：凭证 / licId / licensePayload 三者必须齐备（缺失则后续心跳永久失败）
    const { credential, licId, licensePayload } = resp.json;
    if (typeof credential !== 'string' || !credential ||
        typeof licId !== 'string' || !licId ||
        !licensePayload || !Number.isInteger(licensePayload.maxAccounts) || !Number.isFinite(licensePayload.durationDays)) {
      return { ok: false, error: license.ERR.SERVER, detail: 'incomplete activate response' };
    }

    // ⑤ 落盘（payload 以服务端返回为可信源；凭证 safeStorage 加密，绝不明文落盘）
    const payload = { codeId: licId, maxAccounts: licensePayload.maxAccounts, durationDays: licensePayload.durationDays };
    try {
      setLicenseRecord({
        payload,
        activatedAt: now(),
        deviceId,
        credential,
      });
    } catch (e) {
      return { ok: false, error: license.ERR.SERVER, detail: 'credential persistence unavailable: ' + (e && e.message) };
    }
    return { ok: true, state: initState(), payload, persisted: true };
  }

  // --- 心跳复核（由调用方在 licensed 态触发；吊销即时落盘下线）---
  // 返回 { ok:true, state } 或 { ok:false, error, detail }（失败不落盘，宽限期兜底）
  async function heartbeat() {
    const licRec = getLicenseRecord();
    if (!licRec || !licRec.credential) return { ok: false, error: license.ERR.SERVER, detail: 'no credential' };
    const proxy = await ensureProxyChannel();
    if (!proxy.ok) return proxy;
    let resp;
    try {
      resp = await httpPostViaProxy({
        url: `${apiBase}/heartbeat`,
        body: { licId: licRec.payload.codeId, deviceId: licRec.deviceId, credential: licRec.credential },
        port: proxy.port,
        timeoutMs: 15000,
      });
    } catch (e) {
      return { ok: false, error: license.ERR.PROXY_DOWN, detail: e && e.message };
    }
    if (resp.status !== 200 || !resp.json || resp.json.ok !== true) {
      if (resp.json && resp.json.error === 'E_REVOKED') {
        licRec.revokedAt = now();
        setLicenseRecord(licRec); // 吊销即时下线（setLicenseRecord 走加密分支，明文不回写）
        return { ok: true, state: initState() };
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
    if (!licRec || !licRec.payload || typeof licRec.payload.codeId !== 'string') {
      return { ok: false, error: license.ERR.SERVER, detail: 'no license' };
    }
    const proxy = await ensureProxyChannel();
    if (!proxy.ok) return proxy;
    let resp;
    try {
      resp = await httpPostViaProxy({
        url: `${apiBase}/deactivate`,
        body: { licId: licRec.payload.codeId, deviceId: licRec.deviceId, credential: licRec.credential },
        port: proxy.port,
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
