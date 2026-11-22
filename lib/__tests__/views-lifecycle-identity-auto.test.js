// lib/__tests__/views-lifecycle-identity-auto.test.js - Issue#11 身份自动适应：降级处置验证
// A. real 账号降级重启；B/C. 已透明不重复降级（引导换节点）；D. 熔断守卫；
// E. 视图未运行静默返回；F. 重启失败如实提示（P1-1）。
// Module._load 拦截 stub 模式（沿用 views-lifecycle-identity.test.js）。
// 运行：node --test lib/__tests__/views-lifecycle-identity-auto.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Module = require('module');
const path = require('node:path');

const realSecHeaders = require('../sec-headers');
const realIdentityPolicy = require('../identity-policy');

let createdViews = [];
let logLines = { info: [], warn: [], error: [] };
let updateCalls = [];
let alertCalls = [];
let proxyFailNext = false; // F 用：重启路径模拟代理失败

function makeWebContents() {
  const listeners = {};
  const wc = {
    destroyed: false,
    _on: function (ch, fn, once) { (listeners[ch] = listeners[ch] || []).push({ fn: fn, once: !!once }); return wc; },
    on: function (ch, fn) { return wc._on(ch, fn, false); },
    once: function (ch, fn) { return wc._on(ch, fn, true); },
    emit: function (ch) {
      const args = Array.prototype.slice.call(arguments, 1);
      for (const item of listeners[ch] || []) { try { item.fn.apply(null, args); } catch (e) { /* 不冒泡 */ } }
      return wc;
    },
    insertCSS: function () { return Promise.resolve(); },
    loadURL: function () { setTimeout(function () { wc.emit('dom-ready'); }, 5); return Promise.resolve(); },
    setUserAgent: function () {},
    setWebRTCIPHandlingPolicy: function () { return Promise.resolve(); },
    getURL: function () { return 'https://example.com/game'; },
    executeJavaScript: function () { return Promise.resolve(); },
    destroy: function () { wc.destroyed = true; },
    session: {
      setUserAgent: function () {},
      setPermissionRequestHandler: function () {},
      webRequest: { onBeforeSendHeaders: function () {}, onBeforeRequest: function () {} },
    },
  };
  return wc;
}

class FakeWebContentsView {
  constructor(opts) { this._opts = opts; this.webContents = makeWebContents(); createdViews.push(this); }
  setBounds() {}
}

const electronMock = { WebContentsView: FakeWebContentsView };

function makeMainWindow() {
  return {
    isDestroyed: function () { return false; },
    on: function () {},
    contentView: { children: [], addChildView: function () {}, removeChildView: function () {} },
  };
}

// 以 id 为键的 store 模拟 electron-store：getAccount 未命中返回 null（真实语义），
// updateAccount 落 store 供重启后的 startView 读到 identityAuto
let accountStore = {};
const baseAccount = { name: '账号X', url: 'https://example.com/game' };

const origLoad = Module._load;
before(function () {
  Module._load = function (request, parent) {
    if (request === 'electron') return electronMock;
    const from = ((parent && parent.filename) || '').split('\\').join('/');
    if (/\/lib\/views\/lifecycle\.js$/.test(from)) {
      if (request === '../accounts') {
        return {
          getAccount: function (id) { return accountStore[id] ? Object.assign({}, accountStore[id], { id: id }) : null; },
          updateAccount: function (id, patch) {
            updateCalls.push(patch);
            accountStore[id] = Object.assign({}, accountStore[id] || {}, patch);
            return Object.assign({}, accountStore[id], { id: id });
          },
        };
      }
      if (request === '../proxy') {
        return {
          bindSessionProxy: function () { return proxyFailNext ? Promise.resolve({ ok: false, error: 'boom' }) : Promise.resolve({ ok: true, mode: 'subscription', gatewayId: 'gw-1', port: 7890 }); },
          releaseSessionGateway: function () { return Promise.resolve({ ok: true }); },
        };
      }
      if (request === '../fingerprint') {
        return { buildFingerprint: function (acc) { return { ua: 'fake-ua', acceptLanguages: 'zh-CN', permState: {}, identity: (acc && acc.userAgent) ? 'custom' : 'real' }; } };
      }
      if (request === '../tampermonkey') return { loadTampermonkeyForSession: function () { return Promise.resolve({ ok: false, error: 'stub' }); } };
      if (request === '../sec-headers') return realSecHeaders;
      if (request === '../identity-policy') return realIdentityPolicy;
      if (request === '../identity-watchdog') return { attachToSession: function () { return function () {}; } };
      if (request === '../alert') return { showAppAlert: function (payload) { alertCalls.push(payload); return Promise.resolve(0); } };
      if (request === '../logs') {
        return {
          info: function (id, msg) { logLines.info.push(String(msg)); },
          warn: function (id, msg) { logLines.warn.push(String(msg)); },
          error: function (id, msg) { logLines.error.push(String(msg)); },
        };
      }
      if (request === './idle') {
        return { armIdleTimer: function () {}, disarmIdleTimer: function () {}, resetActivity: function () {}, broadcastCountdownIfArmed: function () {}, disposeAllIdleTimers: function () {} };
      }
      if (request === './layout') {
        return { computeViewBounds: function () { return { x: 0, y: 0, width: 800, height: 600 }; }, applyLayoutToPool: function () {} };
      }
    }
    return origLoad.apply(this, arguments);
  };
});
after(function () {
  Module._load = origLoad;
});

function fresh(override) {
  createdViews = [];
  logLines = { info: [], warn: [], error: [] };
  updateCalls = [];
  alertCalls = [];
  proxyFailNext = false;
  accountStore = { acc_x: Object.assign({}, override || {}) };
  const lifecycle = require('../views/lifecycle');
  // lifecycle 模块被 require 缓存，池子跨测试残留（上个用例启动的账号会撞 already_running），先清池
  lifecycle.pool.clear();
  lifecycle.identityRestarting.clear();
  lifecycle.setMainWindow(makeMainWindow());
  return lifecycle;
}

test('A. real 账号拒绝 → 持久化 identityAuto + 重启视图（新视图无注入）+ 弹窗告知', async function () {
  const lifecycle = fresh({});
  assert.strictEqual((await lifecycle.startView('acc_x')).ok, true);
  assert.strictEqual(createdViews[0]._opts.webPreferences.additionalArguments.length, 1, '降级前按 real 身份注入');

  await lifecycle.handleCaptchaRefusal('acc_x');

  assert.strictEqual(updateCalls.length, 1, 'identityAuto 持久化一次');
  assert.strictEqual(updateCalls[0].identityAuto.mode, 'transparent');
  assert.strictEqual(updateCalls[0].identityAuto.reason, 'captcha_refused');
  assert.strictEqual(typeof updateCalls[0].identityAuto.at, 'number');
  assert.strictEqual(createdViews.length, 2, 'stop + start 重启视图');
  assert.strictEqual(createdViews[1]._opts.webPreferences.additionalArguments.length, 0, '重启后 transparent 无注入');
  assert.strictEqual(alertCalls.length, 1, '用户可见弹窗');
  assert.ok(alertCalls[0].title.indexOf('已自动切换透明身份') !== -1, '弹窗标题');
  assert.ok(logLines.warn.some(function (m) { return m.indexOf('auto downgrade to transparent') !== -1; }), '降级留痕日志');
});

test('B/C. 已透明（显式开关 / identityAuto 粘滞）→ 不重复降级，弹窗引导换节点', async function () {
  for (const override of [{ transparentMode: true }, { identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1700000000000 } }]) {
    const lifecycle = fresh(override);
    assert.strictEqual((await lifecycle.startView('acc_x')).ok, true);

    await lifecycle.handleCaptchaRefusal('acc_x');

    assert.strictEqual(updateCalls.length, 0, '不写 identityAuto');
    assert.strictEqual(createdViews.length, 1, '不重启视图');
    assert.strictEqual(alertCalls.length, 1);
    assert.ok(alertCalls[0].title.indexOf('仍被拒') !== -1, '换节点引导弹窗');
  }
  assert.ok(logLines.warn.some(function (m) { return m.indexOf('exit IP reputation') !== -1; }), '出口 IP 信誉日志');
});

test('D. 重启熔断守卫：identityRestarting 期间重入 → 幂等拦截', async function () {
  const lifecycle = fresh({});
  assert.strictEqual((await lifecycle.startView('acc_x')).ok, true);
  lifecycle.identityRestarting.add('acc_x');

  await lifecycle.handleCaptchaRefusal('acc_x');

  assert.strictEqual(updateCalls.length, 0, '守卫期内不写 identityAuto');
  assert.strictEqual(createdViews.length, 1, '不重启视图');
  assert.strictEqual(alertCalls.length, 0);
});

test('E. 视图未运行（用户已停止/账号不存在）→ 静默返回，不拉起已停账号', async function () {
  const lifecycle = fresh({});
  await lifecycle.handleCaptchaRefusal('acc_x');
  assert.strictEqual(updateCalls.length, 0);
  assert.strictEqual(alertCalls.length, 0);
  assert.strictEqual(createdViews.length, 0, '不创建视图');
});

test('F. 重启失败（代理起不来）→ identityAuto 已保存 + 如实弹失败提示（P1-1）', async function () {
  const lifecycle = fresh({});
  assert.strictEqual((await lifecycle.startView('acc_x')).ok, true);
  proxyFailNext = true; // 重启路径代理失败 → startView 返回 {ok:false}

  await lifecycle.handleCaptchaRefusal('acc_x');

  assert.strictEqual(updateCalls.length, 1, '降级已持久化');
  assert.strictEqual(createdViews.length, 2);
  assert.strictEqual(createdViews[1].webContents.destroyed, true, '失败启动的视图已销毁');
  assert.strictEqual(alertCalls.length, 2, 'startView 代理失败弹窗 + 降级失败如实提示弹窗');
  const failAlert = alertCalls[alertCalls.length - 1];
  assert.ok(failAlert.title.indexOf('重启失败') !== -1, '失败弹窗（不谎报成功）');
  assert.ok(failAlert.message.indexOf('boom') !== -1, '携带失败原因');
  assert.ok(logLines.error.some(function (m) { return m.indexOf('view restart failed') !== -1; }), '失败留痕日志');
});
