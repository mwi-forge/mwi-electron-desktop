// lib/license-net.js - 授权控制面网络（Electron net + 专用 session 走 mihomo 网关出口）
// 设计定稿 v1.1：激活/心跳流量必须经软件内代理出海，不直连。
// 专用 in-memory session（license-control），与账号视图 session 完全隔离，互不影响。
// 薄封装（electron net 仅运行时可用），核心语义由 license-runtime 单测覆盖。

const { net, session } = require('electron');

const LICENSE_SESSION_PARTITION = 'persist:license-control';
const PROBE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'; // CF 官方连通性端点，轻量无副作用

function ensureProxySession(port) {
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
          const req = net.request({ url, method: 'POST', session: ses, useSessionCookies: true });
          req.setHeader('Content-Type', 'application/json');
          const timer = setTimeout(() => {
            req.abort();
            reject(new Error('license request timeout'));
          }, timeoutMs || 15000);
          req.on('response', (resp) => {
            let raw = '';
            resp.on('data', (c) => {
              raw += c;
            });
            resp.on('end', () => {
              clearTimeout(timer);
              let json = null;
              try {
                json = JSON.parse(raw);
              } catch (e) {
                /* 非 JSON 响应按 null 交上层处理 */
              }
              resolve({ status: resp.statusCode, json });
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

// 代理就绪探活：一次经代理的轻量 HEAD（出口可用 = mihomo 端口在 + 节点能出海）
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
            resolve({ ok: true, status: r.statusCode });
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
