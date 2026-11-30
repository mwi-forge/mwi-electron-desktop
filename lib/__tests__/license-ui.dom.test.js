// lib/__tests__/license-ui.dom.test.js - 授权 UI DOM 冒烟（badge 渲染 / 锁定遮罩 / 设置区块）
// 运行：node --test lib/__tests__/license-ui.dom.test.js
// mock DOM + mock window.api，走 src/js/license-ui.js（ESM 动态 import），不触真实 electron。
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

// ---- 精简 DOM mock ----
class MockEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.className = '';
    this.textContent = '';
    this.id = '';
    this.type = '';
    this.placeholder = '';
    this.title = '';
    this.value = '';
    this.disabled = false;
    this.parentNode = null;
    this.listeners = {};
  }
  set className(v) { this._cls = v; }
  get className() { return this._cls; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  insertBefore(n, ref) {
    const i = this.children.indexOf(ref);
    if (i === -1) this.children.push(n); else this.children.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  querySelector() { return null; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  focus() {}
  setAttribute() {}
}

const elements = {};
let allElements = [];
function mkEl(tag, id) {
  const e = new MockEl(tag);
  if (id) { e.id = id; elements[id] = e; }
  allElements.push(e);
  return e;
}

let licenseState = null;
let activateResult = null;
const windowApi = {
  license: {
    getState: async () => JSON.parse(JSON.stringify(licenseState)),
    activate: async (code) => (activateResult || { ok: false, error: 'E_LICENSE_FORMAT' }),
    getDeviceId: async () => 'mock-device-id-001',
    deactivate: async () => ({ ok: true }),
    probeProxy: async () => ({ ok: true }),
  },
};

const documentMock = {
  _body: mkEl('body'),
  body: null,
  createElement: (tag) => mkEl(tag), // 创建的元素进 allElements，供 getElementById 按 id 查找
  getElementById: (id) => elements[id] || allElements.find((e) => e.id === id) || null,
};
documentMock.body = documentMock._body;

beforeEach(() => {
  // 重置 mock 状态（license-ui 的模块级 currentState/lockEl 经 query cache-bust 隔离）
  licenseState = null;
  activateResult = null;
  for (const k of Object.keys(elements)) delete elements[k];
  allElements = [];
  elements['statusbar'] = mkEl('div', 'statusbar');
  documentMock.body = documentMock._body = mkEl('body');
  globalThis.document = documentMock;
  globalThis.window = { api: windowApi };
  globalThis.confirm = () => true;
});

// query cache-bust：每次取全新模块实例，隔离模块级 currentState/lockEl
let modSeq = 0;
async function freshModule() {
  return import('../../src/js/license-ui.js?inst=' + (++modSeq));
}

test('initLicenseUI：trial_active → badge 渲染、无锁屏', async () => {
  licenseState = { state: 'trial_active', maxAccounts: 1, daysLeft: 5 };
  const m = await freshModule();
  await m.initLicenseUI();
  const badge = documentMock.getElementById('stat-license'); // badge 走 createElement 路径，按 id 从 allElements 查
  assert.ok(badge, 'badge 节点已挂载');
  assert.match(badge.textContent, /试用中/);
  assert.equal(documentMock.body.children.some((c) => c.className === 'license-lock'), false, '无锁屏');
});

test('initLicenseUI：trial_expired → 锁屏出现且原因可见', async () => {
  licenseState = { state: 'trial_expired', maxAccounts: 0, daysLeft: 0 };
  const m = await freshModule();
  await m.initLicenseUI();
  const lock = documentMock.getElementById('license-lock');
  assert.ok(lock, '锁屏已挂载到 body');
  assert.ok(documentMock.body.children.includes(lock));
  const reason = lock.children[0].children.find((c) => c.className === 'license-lock__reason');
  assert.match(reason.textContent, /试用期已结束/);
});

test('锁屏内激活成功 → 遮罩移除 + 徽标更新为 licensed', async () => {
  licenseState = { state: 'licensed_expired', maxAccounts: 0, daysLeft: 0 };
  const m = await freshModule();
  await m.initLicenseUI();
  const lock = documentMock.getElementById('license-lock');
  const card = lock.children[0];
  const input = card.children.find((c) => c.tagName === 'INPUT');
  const btn = card.children.find((c) => c.tagName === 'BUTTON');
  assert.ok(input && btn, '锁屏含输入框与激活按钮');
  activateResult = { ok: true, state: { state: 'licensed', maxAccounts: 5, daysLeft: 100 } };
  input.value = 'AAAAA-BBBBB';
  btn.listeners.click[0](); // 触发激活
  await new Promise((r) => setImmediate(r));
  assert.equal(documentMock.body.children.includes(lock), false, '激活成功遮罩移除');
  assert.match(documentMock.getElementById('stat-license').textContent, /已授权/);
});

test('buildLicenseFieldset：状态行 + 激活/解绑按钮', async () => {
  licenseState = { state: 'licensed', maxAccounts: 3, daysLeft: 200 };
  const m = await freshModule();
  await m.initLicenseUI(); // 先拉状态，currentState 就绪后再构建区块
  const fs = m.buildLicenseFieldset();
  const text = JSON.stringify(collectText(fs));
  assert.match(text, /已授权/);
  assert.match(text, /激活/);
  assert.match(text, /解绑本机/);
});

function collectText(node, acc = []) {
  if (node.textContent) acc.push(node.textContent);
  (node.children || []).forEach((c) => collectText(c, acc));
  return acc;
}

// ---------- 评审 P1-1 回归：激活落盘成功但状态仍锁定 → 锁屏不移除 ----------
test('锁屏激活：r.ok 但 state=clock_tampered → 锁屏保留并提示校时', async () => {
  licenseState = { state: 'clock_tampered', maxAccounts: 0, daysLeft: 0 };
  const m = await freshModule();
  await m.initLicenseUI();
  const lock = documentMock.getElementById('license-lock');
  const card = lock.children[0];
  const input = card.children.find((c) => c.tagName === 'INPUT');
  const btn = card.children.find((c) => c.tagName === 'BUTTON');
  activateResult = { ok: true, state: { state: 'clock_tampered', maxAccounts: 0, daysLeft: 0 } };
  input.value = 'AAAAA-BBBBB';
  btn.listeners.click[0]();
  await new Promise((r) => setImmediate(r));
  assert.equal(documentMock.body.children.includes(lock), true, '锁定态激活不得解除锁屏');
  const msg = card.children.find((c) => c.className === 'license-lock__msg');
  assert.match(msg.textContent, /校正系统时间/);
});

// ---------- 评审 errText 矩阵 ----------
test('errText：对象 error 命中 / message 前缀命中 / 未知兜底 / 空值兜底', async () => {
  const m = await freshModule();
  assert.equal(m.errText({ error: 'E_PROXY_DOWN' }), '代理未就绪：请先在软件内配置代理并确保节点可用，再进行激活');
  assert.equal(m.errText(new Error('E_LICENSE_LIMIT: trial limit')), '账号数量已达授权上限');
  assert.equal(m.errText(new Error('status=500 some internal')), '操作失败，请重试；若持续出现请查看诊断日志');
  assert.equal(m.errText(null), '激活服务暂不可用，请稍后重试'); // null 输入按服务问题文案
  assert.equal(m.errText({ ok: false }), '操作失败，请重试；若持续出现请查看诊断日志');
});

// ---------- 评审缺口：锁定态徽标 ⚠ 前缀 ----------
test('initLicenseUI：licensed_expired 徽标带 ⚠ 与过期文案', async () => {
  licenseState = { state: 'licensed_expired', maxAccounts: 0, daysLeft: 0 };
  const m = await freshModule();
  await m.initLicenseUI();
  const badge = documentMock.getElementById('stat-license');
  assert.match(badge.textContent, /^⚠/);
  assert.match(badge.textContent, /授权已过期/);
});

// ---------- 评审缺口：未 init 直接构建 → 「读取中…」降级 ----------
test('buildLicenseFieldset：未 init 时降级「读取中…」', async () => {
  const m = await freshModule();
  const fs = m.buildLicenseFieldset();
  const text = collectText(fs).join('');
  assert.match(text, /读取中/);
});
