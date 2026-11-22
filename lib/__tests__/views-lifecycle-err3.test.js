// lib/__tests__/views-lifecycle-err3.test.js - #4 回归：主框架 ERR_ABORTED(-3) 豁免 + 错误态一键重启
// 线上现象：milkyway.life SPA 跳转打断初始加载触发 did-fail-load -3 → markError 标红；
// 错误态 entry 留在 pool → startView 命中 already_running 拦截（lifecycle.js:112），用户无法自助恢复。
// 本文件验证：①运行中/启动期 -3 豁免 ②-100 等真实失败行为不变 ③error 态 startView 自动 stop 清理后重启
// ④running 态 already_running 拦截语义不变。
// electron / 邻接 lib 模块以 Module._load 拦截 stub（沿用 ipc-subscriptions-delete.test.js 模式，不引新依赖）。
// 运行：node --test lib/__tests__/views-lifecycle-err3.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Module = require('module');
const path = require('node:path');

const LIFECYCLE_PATH = require.resolve(path.join(__dirname, '..', 'views', 'lifecycle.js'));

// ---- 测试态（每个 case 重建） ----
let createdViews = [];      // 每次 WebContentsView new 记录（倒序=最新在前）
let releasedGateways = [];
let logLines = { info: [], warn: [], error: [] };
let stateEvents = [];
let loadURLBehavior = null; // null=默认（dom-ready 正常）；可注入 (wc, url) 自定义启动期行为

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
      const keep = [];
      for (const item of list) {
        try { item.fn.apply(null, args); } catch (e) { /* 与真实 webContents 一致，监听器异常不冒泡 */ }
        if (!item.once) keep.push(item);
      }
      listeners[ch] = keep;
    },
    insertCSS: function () { return Promise.resolve(); },
    loadURL: function (url) {
      if (loadURLBehavior) { loadURLBehavior(wc, url); return Promise.resolve(); }
      // 默认：下一个 tick 报 dom-ready → 启动成功路径
      setTimeout(function () { wc.emit('dom-ready'); }, 5);
      return Promise.resolve();
    },
    setUserAgent: function () {},
    setWebRTCIPHandlingPolicy: function () { return Promise.resolve(); },
    getURL: function () { return 'https://example.com/game'; },
    executeJavaScript: function () { return Promise.resolve(); },
    destroy: function () { wc.destroyed = true; },
    session: {
      setUserAgent: function () {},
      setPermissionRequestHandler: function () {},
      webRequest: { onBeforeSendHeaders: function () {} },
    },
  };
  return wc;
}

class FakeWebContentsView {
  constructor(opts) {
    this._opts = opts;
    this.webContents = makeWebContents();
    this._bounds = null;
    createdViews.push(this);
  }
  setBounds(b) { this._bounds = b; }
}

class FakeBrowserWindow {
  constructor(opts) { this._opts = opts; }
  setMenuBarVisibility() {}
  loadURL() {}
  on() {}
  isDestroyed() { return false; }
  isMinimized() { return false; }
  focus() {}
}

const electronMock = {
  WebContentsView: FakeWebContentsView,
  BrowserWindow: FakeBrowserWindow,
};

function makeMainWindow() {
  return {
    isDestroyed: function () { return false; },
    on: function () {},
    contentView: {
      children: [],
      addChildView: function (v) { this.children.push(v); },
      removeChildView: function (v) {
        const i = this.children.indexOf(v);
        if (i >= 0) this.children.splice(i, 1);
      },
    },
  };
}

function fresh() {
  createdViews = [];
  releasedGateways = [];
  logLines = { info: [], warn: [], error: [] };
  stateEvents = [];
  loadURLBehavior = null;
  const lifecycle = require('../views/lifecycle');
  lifecycle.setMainWindow(makeMainWindow());
  lifecycle.onChange(function (ev) { if (ev.type === 'state') stateEvents.push({ accountId: ev.accountId, state: ev.state }); });
  return lifecycle;
}

const accountFixture = { id: 'acc_t', name: '账号T', url: 'https://example.com/game' };

const origLoad = Module._load;
before(function () {
  Module._load = function (request, parent) {
    if (request === 'electron') return electronMock;
    const from = ((parent && parent.filename) || '').split('\\').join('/');
    if (/\/lib\/views\/lifecycle\.js$/.test(from)) {
      if (request === '../accounts') return { getAccount: function (id) { return Object.assign({}, accountFixture, { id: id }); } };
      if (request === '../proxy') {
        return {
          bindSessionProxy: function () { return Promise.resolve({ ok: true, mode: 'subscription', gatewayId: 'gw-1', port: 7890 }); },
          releaseSessionGateway: function (acc) { releasedGateways.push(acc && acc.__gatewayId); return Promise.resolve({ ok: true }); },
        };
      }
      if (request === '../fingerprint') return { buildFingerprint: function () { return { ua: 'UA-test', permState: {} }; } };
      if (request === '../tampermonkey') return { loadTampermonkeyForSession: function () { return Promise.resolve({ ok: true, name: 'tm', version: '1.0', id: 'ext-1' }); } };
      if (request === '../sec-headers') return {
        computeSecHeaders: function () { return {}; },
        // Issue#7 一致性优先：镜像真实语义（fixture 无自定义 UA → 不改写）
        needsIdentityHeaderRewrite: function (account) { return !!(account && account.userAgent && !account.transparentMode); },
      };
      if (request === '../alert') return { showAppAlert: function () { return Promise.resolve(); } };
      if (request === '../logs') {
        return {
          info: function (id, msg) { logLines.info.push(id + ' ' + msg); },
          warn: function (id, msg) { logLines.warn.push(id + ' ' + msg); },
          error: function (id, msg) { logLines.error.push(id + ' ' + msg); },
        };
      }
      if (request === './idle') {
        return {
          armIdleTimer: function () {}, disarmIdleTimer: function () {},
          resetActivity: function () {}, broadcastCountdownIfArmed: function () {},
          disposeAllIdleTimers: function () {},
        };
      }
      if (request === './layout') {
        return {
          computeViewBounds: function () { return { x: 0, y: 0, width: 800, height: 600 }; },
          applyLayoutToPool: function () {},
        };
      }
    }
    return origLoad.apply(this, arguments);
  };
});
after(function () {
  Module._load = origLoad;
});

test('场景1: 运行中主框架 -3 ERR_ABORTED 不触发 error 态（良性跳转打断豁免）', async function () {
  const lifecycle = fresh();
  const r = await lifecycle.startView('acc_1');
  assert.strictEqual(r.ok, true);
  const entry = lifecycle.pool.get('acc_1');
  assert.strictEqual(entry.state, 'running');
  entry.view.webContents.emit('did-fail-load', null, -3, 'ERR_ABORTED', 'https://example.com/game', true);
  assert.strictEqual(entry.state, 'running', '-3 不应改写状态');
  assert.strictEqual(stateEvents.filter(function (e) { return String(e.state).indexOf('error') === 0; }).length, 0, '不应广播 error 态');
  assert.ok(logLines.info.some(function (l) { return l.indexOf('ERR_ABORTED') !== -1; }), '应落 info 说明日志');
  lifecycle.stopView('acc_1');
});

test('场景2: 运行中主框架 -100 真实失败仍 markError（行为不变）', async function () {
  const lifecycle = fresh();
  await lifecycle.startView('acc_2');
  const entry = lifecycle.pool.get('acc_2');
  entry.view.webContents.emit('did-fail-load', null, -100, 'ERR_CONNECTION_CLOSED', 'https://example.com/game', true);
  assert.strictEqual(entry.state, 'error');
  assert.ok(stateEvents.some(function (e) { return e.state === 'error:load_failed:-100'; }));
  lifecycle.stopView('acc_2');
});

test('场景3: 运行中子框架失败仍走 subresource warn（不变）', async function () {
  const lifecycle = fresh();
  await lifecycle.startView('acc_3');
  const entry = lifecycle.pool.get('acc_3');
  entry.view.webContents.emit('did-fail-load', null, -100, 'ERR_CONNECTION_CLOSED', 'https://cdn.example.com/x.js', false);
  assert.strictEqual(entry.state, 'running');
  assert.ok(logLines.warn.some(function (l) { return l.indexOf('subresource failed') !== -1; }));
  lifecycle.stopView('acc_3');
});

test('场景4: error 态账号直接 startView 自动 stop 清理后重启成功（不再 already_running）', async function () {
  const lifecycle = fresh();
  const r1 = await lifecycle.startView('acc_4');
  assert.strictEqual(r1.ok, true);
  const oldView = lifecycle.pool.get('acc_4').view;
  oldView.webContents.emit('did-fail-load', null, -100, 'ERR_CONNECTION_CLOSED', 'https://example.com/game', true);
  assert.strictEqual(lifecycle.pool.get('acc_4').state, 'error');
  // 错误态直接重启：应自动清理旧 view（销毁 + 移出窗口 + 清池）后正常走启动流程
  const r2 = await lifecycle.startView('acc_4');
  assert.strictEqual(r2.ok, true, 'error 态重启应成功，实际: ' + JSON.stringify(r2));
  assert.strictEqual(stateEvents.some(function (e) { return e.state === 'stopped'; }), true, '重启前应广播 stopped');
  assert.strictEqual(oldView.webContents.destroyed, true, '旧 view 应被销毁');
  const newEntry = lifecycle.pool.get('acc_4');
  assert.ok(newEntry, '重启后池中应有新 entry');
  assert.notStrictEqual(newEntry.view, oldView, '应为新创建的 view');
  assert.strictEqual(newEntry.state, 'running');
});

test('场景5: running 态 startView 仍报 already_running（活态拦截语义不变）', async function () {
  const lifecycle = fresh();
  await lifecycle.startView('acc_5');
  const count = createdViews.length;
  const r = await lifecycle.startView('acc_5');
  assert.deepStrictEqual(r, { ok: false, error: 'already_running' });
  assert.strictEqual(createdViews.length, count, '不应创建新 view');
  lifecycle.stopView('acc_5');
});

test('场景6: 启动期 dom-ready 前主框架 -3 不 reject 启动（60s 兜底保留）', async function () {
  const lifecycle = fresh();
  loadURLBehavior = function (wc, url) {
    setTimeout(function () {
      wc.emit('did-fail-load', null, -3, 'ERR_ABORTED', url, true);
      wc.emit('dom-ready');
    }, 5);
  };
  const r = await lifecycle.startView('acc_6');
  assert.strictEqual(r.ok, true, '启动期 -3 应被豁免，实际: ' + JSON.stringify(r));
  assert.strictEqual(lifecycle.pool.get('acc_6').state, 'running');
});

test('场景7: 启动期主框架 -100 仍判启动失败并清理池（load_url_failed 路径不变）', async function () {
  const lifecycle = fresh();
  loadURLBehavior = function (wc, url) {
    setTimeout(function () { wc.emit('did-fail-load', null, -100, 'ERR_CONNECTION_CLOSED', url, true); }, 5);
  };
  const r = await lifecycle.startView('acc_7');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(String(r.error).indexOf('load_url_failed') === 0, true);
  assert.strictEqual(lifecycle.pool.has('acc_7'), false, '失败后池应清空');
  assert.strictEqual(createdViews[0].webContents.destroyed, true, 'view 应被销毁');
});
