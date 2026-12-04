// lib/__tests__/subscriptions-useragent.test.js - 订阅拉取 UA 默认值与存量迁移单测（Issue#30）
// 背景：机场对 flag=meta 端点按 UA 白名单下发配置，旧默认 UA ClashForWindows/0.20.0 被判
// 非白名单客户端 → 下发占位假节点。本测覆盖：新默认 UA、create 透传、加载期迁移与幂等。
// electron-store 以内存 FakeStore 替代（同 ipc-subscriptions-delete.test.js 模式，不引新依赖）。
// 运行：node --test lib/__tests__/subscriptions-useragent.test.js
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

let preseed = null; // require 前预置的存量数据：数组 = subscriptions 列表；对象 = 完整 store 数据（含 legacyUaMigrated）

// 内存版 electron-store：应用 schema default，get/set 走内存。
// get 返回深拷贝（对齐真实 electron-store 语义：改返回值不落盘），钉住迁移的 saveAll 持久化行为。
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
    if (Array.isArray(preseed)) this._data.subscriptions = JSON.parse(JSON.stringify(preseed));
    else if (preseed) this._data = JSON.parse(JSON.stringify(preseed));
    FakeStore.lastInstance = this;
  }
  get path() { return '/tmp/fake-' + this.name + '.json'; }
  get(key) { return key in this._data ? JSON.parse(JSON.stringify(this._data[key])) : null; }
  set(key, value) { this._data[key] = JSON.parse(JSON.stringify(value)); }
}

const safeStorageMock = {
  isAvailable: function () { return false; },
  encrypt: function () { throw new Error('safeStorage unavailable in test'); },
  decrypt: function () { throw new Error('safeStorage unavailable in test'); },
};

const clashMock = new Proxy({}, { get: function () { return function () {}; } });

let origLoad = null;
beforeEach(function () {
  preseed = null;
  delete FakeStore.lastInstance;
  delete require.cache[require.resolve('../subscriptions')]; // 每例全新加载，加载期迁移每例都会执行
  origLoad = Module._load;
  Module._load = function (request, parent) {
    if (request === 'electron-store') return FakeStore;
    if (request === './safe-storage') return safeStorageMock;
    if (request === './clash') return clashMock;
    return origLoad.apply(this, arguments);
  };
});
afterEach(function () {
  Module._load = origLoad; // 断言失败也复位，防止拦截链套娃
});

function requireSubs() { return require('../subscriptions'); }

test('DEFAULT_UA 为 mihomo 系（机场 UA 白名单兼容，Issue#30 实测）', function () {
  const subs = requireSubs();
  assert.equal(subs.DEFAULT_UA, 'mihomo/v1.19.0');
  assert.equal(subs.LEGACY_DEFAULT_UA, 'ClashForWindows/0.20.0');
  assert.notEqual(subs.DEFAULT_UA, subs.LEGACY_DEFAULT_UA);
});

test('createSubscription 缺省走新默认 UA，显式传入则透传', function () {
  preseed = [];
  const subs = requireSubs();
  const a = subs.createSubscription({ name: 'a', url: 'https://example.com/a' });
  assert.equal(a.userAgent, 'mihomo/v1.19.0');
  const b = subs.createSubscription({ name: 'b', url: 'https://example.com/b', userAgent: 'Stash/2.0 (Android)' });
  assert.equal(b.userAgent, 'Stash/2.0 (Android)');
});

test('模块加载期自动迁移：旧默认 CFW → 新默认，自定义 UA 保留，置一次性标记', function () {
  preseed = [
    { id: 'sub-1', name: 'legacy', url: 'https://e.com/1', userAgent: 'ClashForWindows/0.20.0' },
    { id: 'sub-2', name: 'custom', url: 'https://e.com/2', userAgent: 'clash-verge/v2.0.0' },
    { id: 'sub-3', name: 'fresh', url: 'https://e.com/3', userAgent: 'mihomo/v1.19.0' },
  ];
  requireSubs(); // 加载即迁移
  const list = FakeStore.lastInstance.get('subscriptions');
  assert.equal(list[0].userAgent, 'mihomo/v1.19.0');
  assert.equal(list[1].userAgent, 'clash-verge/v2.0.0'); // 自定义不动
  assert.equal(list[2].userAgent, 'mihomo/v1.19.0');
  assert.equal(FakeStore.lastInstance.get('legacyUaMigrated'), true, '一次性标记已置位');
  assert.equal(requireSubs().migrateLegacyUserAgents(), 0); // 无残留可迁
});

test('模块加载期已执行迁移（require 后 store 数据即已升级）', function () {
  preseed = [{ id: 'sub-x', name: 'x', url: 'https://e.com/x', userAgent: 'ClashForWindows/0.20.0' }];
  requireSubs();
  const list = FakeStore.lastInstance.get('subscriptions');
  assert.equal(list[0].userAgent, 'mihomo/v1.19.0');
});

test('迁移幂等：数据已是新默认时再次调用返回 0 且数据不变', function () {
  preseed = [{ id: 'sub-1', name: 'legacy', url: 'https://e.com/1', userAgent: 'ClashForWindows/0.20.0' }];
  const subs = requireSubs(); // 加载期迁移 1 条
  assert.equal(subs.migrateLegacyUserAgents(), 0); // 幂等
  assert.equal(FakeStore.lastInstance.get('subscriptions')[0].userAgent, 'mihomo/v1.19.0');
});

test('一次性迁移（评审 P0）：标记置位后重启，用户显式选 CFW 不被回滚', function () {
  // 模拟「迁移已发生 + 用户此后显式选 CFW」的重启后状态：flag=true 且存在 CFW 订阅
  preseed = {
    subscriptions: [{ id: 'sub-1', name: 'a', url: 'https://e.com/1', userAgent: 'ClashForWindows/0.20.0' }],
    legacyUaMigrated: true,
  };
  const subs = requireSubs();
  assert.equal(subs.migrateLegacyUserAgents(), 0, '标记置位后不再按值迁移');
  assert.equal(FakeStore.lastInstance.get('subscriptions')[0].userAgent, 'ClashForWindows/0.20.0', '显式 CFW 保留');
});

test('updateSubscription 可更新 userAgent（编辑入口链路）', function () {
  preseed = [{ id: 'sub-1', name: 'a', url: 'https://e.com/1', userAgent: 'mihomo/v1.19.0' }];
  const subs = requireSubs();
  const updated = subs.updateSubscription('sub-1', { userAgent: 'ClashForWindows/0.20.0', name: 'a2' });
  assert.equal(updated.userAgent, 'ClashForWindows/0.20.0');
  assert.equal(updated.name, 'a2');
});

test('updateSubscription 空 url 抛 url_required（评审 P1，IPC 边界兜底）', function () {
  preseed = [{ id: 'sub-1', name: 'a', url: 'https://e.com/1', userAgent: 'mihomo/v1.19.0' }];
  const subs = requireSubs();
  assert.throws(function () { subs.updateSubscription('sub-1', { url: '   ' }); }, /url_required/);
  assert.throws(function () { subs.updateSubscription('sub-1', { url: '' }); }, /url_required/);
  // 非 url 字段不受影响
  assert.equal(subs.updateSubscription('sub-1', { name: 'ok' }).name, 'ok');
});
