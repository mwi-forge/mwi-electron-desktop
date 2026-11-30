// lib/license-net.js - 授权控制面网络（Electron net + 专用 session 走 mihomo 网关出口）
// 设计定稿 v1.1：激活/心跳流量必须经软件内代理出海，不直连。
// 内存分区 session（非持久化，控制面 Cookie/状态不落盘），与账号视图 session 完全隔离。
// 薄封装（electron net 仅运行时可用），核心语义由 license-runtime 单测覆盖。

const { net, session } = require('electron');

const LICENSE_SESSION_PARTITION = 'license-control'; // 内存分区：不以 persist: 开头，不落盘
const PROBE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'; // CF 官方连通性端点，轻量无副作用

function assertPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid gateway port: ${port}`);
  }
}

function ensureProxySession(port) {
  assertPort(port);
  const ses = session.fromPartition(LICENSE_SESSION_PARTITION, { cache: false });
  const rules = `http=127.0.0.1:${port};https=127.0.0.1:${port}`;
  return ses.setProxy({ mode: 'fixed_servers', proxyRules: rules }).then(() => ses);
}

// POST JSON（经 mihomo 出口）；返回 { status, json }
function makePostViaProxy() {
  return function post({ url, body, port, timeoutMs }) {
    return ensureProxySession(port).then(
      (ses) =>
        new Promise((resolve, reject) => {
          const req = net.request({ url, method: 'POST', session: ses, useSessionCookies: false });
          req.setHeader('Content-Type', 'application/json');
          const timer = setTimeout(() => {
            req.abort();
            reject(new Error('license request timeout'));
          }, timeoutMs || 15000);
          req.on('response', (resp) => {
            const chunks = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => {
              clearTimeout(timer);
              let json = null;
              try {
                json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch (e) {
                /* 非 JSON 响应按 null 交上层处理 */
              }
              resolve({ status: resp.statusCode, json });
            });
            // 响应流中断（代理断连等）：必须在 response 回调内挂接（resp 作用域在此）
            resp.on('error', (e) => {
              clearTimeout(timer);
              reject(e);
            });
          });
          req.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
          req.write(JSON.stringify(body || {}));
          req.end();
        }),
    );
  };
}

// 代理就绪探活：经代理的轻量 HEAD，仅 2xx/3xx 视为出口可用（407/502 等不误判就绪）
function makeProbe() {
  return function probe({ port, timeoutMs }) {
    return ensureProxySession(port).then(
      (ses) =>
        new Promise((resolve) => {
          const req = net.request({ url: PROBE_URL, method: 'HEAD', session: ses });
          const timer = setTimeout(() => {
            req.abort();
            resolve({ ok: false, detail: 'proxy probe timeout' });
          }, timeoutMs || 6000);
          req.on('response', (r) => {
            clearTimeout(timer);
            resolve({ ok: r.statusCode >= 200 && r.statusCode < 400, status: r.statusCode, detail: r.statusCode >= 400 ? `probe status ${r.statusCode}` : undefined });
          });
          req.on('error', (e) => {
            clearTimeout(timer);
            resolve({ ok: false, detail: e.message });
          });
          req.end();
        }),
    );
  };
}

module.exports = { makePostViaProxy, makeProbe, LICENSE_SESSION_PARTITION, PROBE_URL };
