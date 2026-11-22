// lib/__tests__/views-lifecycle-identity.test.js - Issue#7 一致性优先：lifecycle 门控验证
// 验证 startView 按账号配置分流身份面：
//   ① 默认账号（无自定义 UA）→ 不覆写 UA、不注册 Sec-* 头改写、注入探测面画像（identity=real）
//   ② 自定义 UA 账号 → 头（session+webContents setUserAgent）与 Sec-* 头改写齐上（identity=custom）
//   ③ 透明模式账号 → 注入/UA/Sec-* 全跳过（真实指纹逃生门）
//   ④ 自定义 UA + 透明模式 → 透明优先，全跳过
//   ⑤ identityAuto 自动降级（Issue#11）→ 与显式透明同门控 + watchdog 挂载
// electron / 邻接 lib 模块以 Module._load 拦截 stub（沿用 views-lifecycle-err3.test.js 模式）。
// sec-headers / identity-policy 为零依赖纯模块，直接用真实实现（测门控联动而非 mock 自证）。
// 运行：node --test lib/__tests__/views-lifecycle-identity.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Module = require('module');
const path = require('node:path');

// 纯模块在 Module._load 拦截安装前加载，缓存真实实现供拦截器返回
const realSecHeaders = require('../sec-headers');
const realIdentityPolicy = require('../identity-policy');

let createdViews = [];
let logLines = { info: [], warn: [], error: [] };
let secHeadersRegistered = 0;
let beforeRequestRegistered = 0;
let sessionUaCalls = [];
let wcUaCalls = [];
let watchdogAttachCalls = 0;

function makeWebContents() {
  const listeners = {};
  const wc = {
    destroyed: false,
    _on: function (ch, fn, once) {
      (listeners[ch] = listeners[ch] || []).push({ fn: fn, once: !!once });
      return wc;
    },
    on: function (ch, fn) { return wc._on(ch, fn, false); },
    once: function (ch, fn) { return wc._on(ch, fn, true); },
    emit: function (ch) {
      const args = Array.prototype.slice.call(arguments, 1);
      const list = listeners[ch] || [];
      for (const item of list) { try { item.fn.apply(null, args); } catch (e) { /* 不冒泡 */ } }
      return wc;
    },
    insertCSS: function () { return Promise.resolve(); },
    loadURL: function () {
      setTimeout(function () { wc.emit('dom-ready'); }, 5);
      return Promise.resolve();
    },
    setUserAgent: function (ua) { wcUaCalls.push(ua); },
    setWebRTCIPHandlingPolicy: function () { return Promise.resolve(); },
    getURL: function () { return 'https://example.com/game'; },
    executeJavaScript: function () { return Promise.resolve(); },
    destroy: function () { wc.destroyed = true; },
    session: {
      setUserAgent: function (ua) { sessionUaCalls.push(ua); },
      setPermissionRequestHandler: function () {},
      webRequest: {
        onBeforeSendHeaders: function () { secHeadersRegistered += 1; },
        onBeforeRequest: function () { beforeRequestRegistered += 1; },
      },
    },
  };
  return wc;
}

class FakeWebContentsView {
  constructor(opts) {
    this._opts = opts;
    this.webContents = makeWebContents();
    createdViews.push(this);
  }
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

// 账号基座 + 每用例覆盖
let accountOverride = {};
const baseAccount = { id: 'acc_x', name: '账号X', url: 'https://example.com/game' };

const origLoad = Module._load;
before(function () {
  Module._load = function (request, parent) {
    if (request === 'electron') return electronMock;
    const from = ((parent && parent.filename) || '').split('\\').join('/');
    if (/\/lib\/views\/lifecycle\.js$/.test(from)) {
      if (request === '../accounts') {
        return { getAccount: function (id) { return Object.assign({}, baseAccount, accountOverride, { id: id }); } };
      }
      if (request === '../proxy') {
        return { bindSessionProxy: function () { return Promise.resolve({ ok: true, mode: 'subscription', gatewayId: 'gw-1', port: 7890 }); }, releaseSessionGateway: function () { return Promise.resolve({ ok: true }); } };
      }
      if (request === '../fingerprint') {
        return { buildFingerprint: function (acc) { return { ua: 'fake-ua', acceptLanguages: 'zh-CN', permState: {}, identity: (acc && acc.userAgent) ? 'custom' : 'real' }; } };
      }
      if (request === '../tampermonkey') return { loadTampermonkeyForSession: function () { return Promise.resolve({ ok: false, error: 'stub' }); } };
      if (request === '../sec-headers') return realSecHeaders;
      if (request === '../identity-policy') return realIdentityPolicy;
      if (request === '../identity-watchdog') {
        return { attachToSession: function (sess, opts) { watchdogAttachCalls += 1; return function () {}; } };
      }
      if (request === '../alert') return { showAppAlert: function () { return Promise.resolve(); } };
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

function fresh() {
  createdViews = [];
  logLines = { info: [], warn: [], error: [] };
  secHeadersRegistered = 0;
  beforeRequestRegistered = 0;
  sessionUaCalls = [];
  wcUaCalls = [];
  watchdogAttachCalls = 0;
  const lifecycle = require('../views/lifecycle');
  lifecycle.setMainWindow(makeMainWindow());
  return lifecycle;
}

test('① 默认账号（真实身份）→ 不覆写 UA、不注册头改写、注入仍走 profile 通道', async function () {
  accountOverride = {};
  const lifecycle = fresh();
  const r = await lifecycle.startView('acc_id1');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(sessionUaCalls.length, 0, 'session.setUserAgent 不被调用（原生 UA 一致）');
  assert.strictEqual(wcUaCalls.length, 0, 'webContents.setUserAgent 不被调用');
  assert.strictEqual(secHeadersRegistered, 0, 'Sec-* 头改写不注册（原生 UA-CH 自洽）');
  const args = createdViews[0]._opts.webPreferences.additionalArguments;
  assert.ok(args.length === 1 && args[0].indexOf('--mwi-fp-profile=') === 0, '探测面画像仍经 preload 通道注入');
  assert.ok(logLines.info.some(function (m) { return m.indexOf('UA override skipped') !== -1; }), 'UA 跳过日志');
  assert.ok(logLines.info.some(function (m) { return m.indexOf('sec headers skipped') !== -1; }), '头改写跳过日志');
});

test('② 自定义 UA 账号 → 头与 JS 同源覆写 + Sec-* 头改写注册', async function () {
  accountOverride = { userAgent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' };
  const lifecycle = fresh();
  const r = await lifecycle.startView('acc_id2');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(sessionUaCalls, [accountOverride.userAgent], 'session UA = 自定义值');
  assert.deepStrictEqual(wcUaCalls, [accountOverride.userAgent], 'webContents UA = 自定义值');
  assert.strictEqual(secHeadersRegistered, 1, 'Sec-* 头改写注册');
  assert.ok(logLines.info.some(function (m) { return m.indexOf('sec headers registered') !== -1; }), '注册日志');
});

test('③ 透明模式账号 → 注入/UA/头改写全跳过', async function () {
  accountOverride = { transparentMode: true };
  const lifecycle = fresh();
  const r = await lifecycle.startView('acc_id3');
  assert.strictEqual(r.ok, true);
  const args = createdViews[0]._opts.webPreferences.additionalArguments;
  assert.strictEqual(args.length, 0, '不传 fp profile（无注入）');
  assert.strictEqual(sessionUaCalls.length, 0, 'UA 不覆写');
  assert.strictEqual(secHeadersRegistered, 0, 'Sec-* 头改写不注册');
});

test('④ 自定义 UA + 透明模式 → 透明优先，全跳过', async function () {
  accountOverride = { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0', transparentMode: true };
  const lifecycle = fresh();
  const r = await lifecycle.startView('acc_id4');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(createdViews[0]._opts.webPreferences.additionalArguments.length, 0, '无注入');
  assert.strictEqual(sessionUaCalls.length, 0, 'UA 不覆写');
  assert.strictEqual(secHeadersRegistered, 0, '不注册头改写');
});

test('⑤ identityAuto 自动降级（Issue#11）→ 与显式透明同门控 + watchdog 挂载', async function () {
  accountOverride = {
    userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
    identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1700000000000 },
  };
  const lifecycle = fresh();
  const r = await lifecycle.startView('acc_id5');
  assert.strictEqual(r.ok, true);
  const args = createdViews[0]._opts.webPreferences.additionalArguments;
  assert.strictEqual(args.length, 0, '自动降级粘滞 → 无注入');
  assert.strictEqual(sessionUaCalls.length, 0, 'UA 不覆写（真实 sec-headers 判定生效）');
  assert.strictEqual(secHeadersRegistered, 0, '不注册头改写');
  assert.strictEqual(watchdogAttachCalls, 1, 'watchdog 已挂载（透明下仍探测，命中提示换节点）');
  assert.ok(logLines.info.some(function (m) { return m.indexOf('identity auto-downgrade active') !== -1; }), '粘滞态启动日志');
  assert.ok(logLines.info.some(function (m) { return m.indexOf('identity watchdog attached') !== -1; }), 'watchdog 挂载日志');
});
