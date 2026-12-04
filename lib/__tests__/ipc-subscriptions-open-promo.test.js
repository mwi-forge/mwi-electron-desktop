// lib/__tests__/ipc-subscriptions-open-promo.test.js - subscriptions:openPromo 通道测试
// 契约：渲染端只发「打开」意图（不传 URL），主进程用 shell.openExternal 打开 subs.PROMO_URL。
// electron 以内存 stub 替代（同 ipc-subscriptions-delete.test.js 手法，不引新依赖）。
// 运行：node --test lib/__tests__/ipc-subscriptions-open-promo.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const handlers = {};
const openedUrls = [];

const electronMock = {
  ipcMain: { handle: function (ch, fn) { handlers[ch] = fn; }, on: function () {} },
  app: { getVersion: function () { return '0.0.0-test'; }, getPath: function () { return '/tmp'; } },
  shell: { openExternal: function (url) { openedUrls.push(url); return Promise.resolve(); } },
};

const subsMock = {
  PROMO_URL: 'https://promo.example.test/register?code=test',
};

// 内存版 electron-store（ipc.js 顶层 new Store 装配 license store 用；同 delete 测试手法）
class FakeStore {
  constructor(opts) {
    this.name = (opts && opts.name) || 'store';
    this._data = {};
    const schema = (opts && opts.schema) || {};
    for (const k of Object.keys(schema)) {
      if (schema[k] && Object.prototype.hasOwnProperty.call(schema[k], 'default')) {
        this._data[k] = JSON.parse(JSON.stringify(schema[k].default));
      }
    }
  }
  get path() { return '/tmp/fake-' + this.name + '.json'; }
  get(key) { return this._data[key]; }
  set(key, value) { this._data[key] = value; }
}

const noop = function () {};
const noopModule = new Proxy({}, { get: function () { return noop; } });

const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === 'electron') return electronMock;
  if (request === 'electron-store') return FakeStore;
  if (/\/lib\/ipc\.js$/.test(((parent && parent.filename) || '').split('\\').join('/'))) {
    if (request === './subscriptions') return subsMock;
    return noopModule;
  }
  return origLoad.apply(this, arguments);
};

let ipc;
before(function () {
  ipc = require('../ipc');
  ipc.register();
});
after(function () {
  Module._load = origLoad;
});

test('subscriptions:openPromo 用 shell.openExternal 打开主进程持有的 PROMO_URL', async function () {
  const res = await handlers['subscriptions:openPromo']({}, undefined);
  assert.deepStrictEqual(res, { ok: true });
  assert.strictEqual(openedUrls.length, 1);
  assert.strictEqual(openedUrls[0], subsMock.PROMO_URL, '必须打开主进程常量 URL，而非渲染端传入值');
});

test('openExternal 抛错时返回 ok:false 与错误信息', async function () {
  openedUrls.length = 0;
  const orig = electronMock.shell.openExternal;
  electronMock.shell.openExternal = function () { return Promise.reject(new Error('blocked')); };
  const res = await handlers['subscriptions:openPromo']({}, undefined);
  assert.deepStrictEqual(res, { ok: false, error: 'blocked' });
  assert.strictEqual(openedUrls.length, 0);
  electronMock.shell.openExternal = orig;
});
