// lib/__tests__/assistant-overlay-toggle.test.js - 助手悬浮窗启动开关（Issue#37）
// 覆盖：模块级 isEnabled/setEnabled 读写与归一化 + ipc overlay:{get,set}-enabled handler。
// 复用 ipc-diagnostics-export.test.js 的 Module._load 拦截模式
// （electron / electron-store 内存 stub，不引新依赖）。
// 运行：node --test lib/__tests__/assistant-overlay-toggle.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

class FakeStore {
  constructor(opts) {
    this.name = (opts && opts.name) || 'store';
    this._data = {};
  }
  get(key) { return this._data[key]; }
  set(key, value) { this._data[key] = value; }
}

const electronMock = {
  ipcMain: {
    handle: function (ch, fn) { handlers[ch] = fn; },
    on: function () {},
  },
  app: { getVersion: function () { return '0.0.0-test'; }, getPath: function () { return '/tmp'; } },
  BrowserWindow: { getFocusedWindow: function () { return null; } },
  dialog: {},
};

const noop = function () {};
const noopModule = new Proxy({}, { get: function () { return noop; } });

const handlers = {};
const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === 'electron') return electronMock;
  if (request === 'electron-store') return FakeStore;
  const from = ((parent && parent.filename) || '').split('\\').join('/');
  if (/\/lib\/ipc\.js$/.test(from)) {
    // 开关模块走真实实现（与下方模块级测试共享同一实例与 store 状态）；其余依赖本测试不触碰，全部 noop
    if (request === './assistant-overlay') return origLoad.apply(this, arguments);
    return noopModule;
  }
  return origLoad.apply(this, arguments);
};

let AssistantOverlay = null;
before(function () {
  AssistantOverlay = require('../assistant-overlay');
  require('../ipc').register();
});
after(function () {
  Module._load = origLoad;
});

// ---- 模块级开关（main.js 门控的同一数据面）----

test('isEnabled：无配置默认 false（2026-12-04 拍板默认不启动）', function () {
  assert.strictEqual(AssistantOverlay.isEnabled(), false);
});

test('setEnabled(true) → isEnabled() true；setEnabled(false) → false', function () {
  AssistantOverlay.setEnabled(true);
  assert.strictEqual(AssistantOverlay.isEnabled(), true);
  AssistantOverlay.setEnabled(false);
  assert.strictEqual(AssistantOverlay.isEnabled(), false);
});

test('setEnabled 严格布尔白名单：仅 true 开启，其余（含 truthy）一律关闭', function () {
  AssistantOverlay.setEnabled(true);
  assert.strictEqual(AssistantOverlay.isEnabled(), true);
  AssistantOverlay.setEnabled(1);
  assert.strictEqual(AssistantOverlay.isEnabled(), false, 'truthy 非布尔不得误开（IPC 值不可信）');
  AssistantOverlay.setEnabled('yes');
  assert.strictEqual(AssistantOverlay.isEnabled(), false);
  AssistantOverlay.setEnabled(null);
  assert.strictEqual(AssistantOverlay.isEnabled(), false);
  AssistantOverlay.setEnabled(undefined);
  assert.strictEqual(AssistantOverlay.isEnabled(), false);
});

// ---- ipc handlers（设置页读写通道）----

test('overlay:get-enabled：返回当前开关状态', function () {
  AssistantOverlay.setEnabled(true);
  assert.strictEqual(handlers['overlay:get-enabled'](), true);
  AssistantOverlay.setEnabled(false);
  assert.strictEqual(handlers['overlay:get-enabled'](), false);
});

test('overlay:set-enabled：写状态并回读 { ok, enabled }，非布尔 true 一律关闭', async function () {
  const r1 = await handlers['overlay:set-enabled'](null, true);
  assert.deepStrictEqual(r1, { ok: true, enabled: true });
  const r2 = await handlers['overlay:set-enabled'](null, 0);
  assert.deepStrictEqual(r2, { ok: true, enabled: false });
  assert.strictEqual(AssistantOverlay.isEnabled(), false);
});
