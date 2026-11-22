// lib/__tests__/account-form.dom.test.js - account-form.js DOM 冒烟测试
// mock DOM/API 真实验证 buildForm：proxyType 订阅选项 + 联动 + submit 组装
// 渲染层 ESM 化后改为：globalThis mock + 动态 import + initAccountForm(deps) 注入
// 运行：node --test lib/__tests__/account-form.dom.test.js
const { test } = require('node:test');
const assert = require('node:assert');

let modPromise = null;
function loadAccountForm() {
  if (!modPromise) modPromise = import('../../src/js/account-form.js');
  return modPromise;
}

// ---- Mock DOM ----
class MockEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this.hidden = false;
    this.value = '';
    this.checked = false;
    this.textContent = '';
    this.type = '';
    this.name = '';
    this.id = '';
    this.required = false;
    this.options = [];
    this.disabled = false;
    this._html = '';
  }
  appendChild(c) { if (!c) return c; c.parentNode = this; this.children.push(c); if (c.tagName === 'OPTION' && this.tagName === 'SELECT') this.options.push(c); return c; }
  addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
  emit(ev) { const args = Array.prototype.slice.call(arguments, 1); (this.listeners[ev] || []).forEach(function (fn) { fn.apply(null, args); }); }
  setAttribute(k, v) { this.attrs[k] = v; if (k === 'name') this.name = v; if (k === 'type') this.type = v; if (k === 'id') this.id = v; }
  getAttribute(k) { return this.attrs[k] !== undefined ? this.attrs[k] : null; }
  get classList() { return { add: function(){}, remove: function(){}, toggle: function(){}, contains: function(){ return false; } }; }
  _walk(match) { const out = []; const stack = [this]; while (stack.length) { const n = stack.pop(); if (n !== this && match(n)) out.push(n); const kids = n.children || []; for (let i = 0; i < kids.length; i++) stack.push(kids[i]); } return out; }
  querySelector(sel) { const r = this._walk(n => this._match(n, sel)); return r[0] || null; }
  querySelectorAll(sel) { return this._walk(n => this._match(n, sel)); }
  _match(n, sel) {
    const s = String(sel);
    if (s.indexOf('input[name=') === 0) {
      const m = s.match(/input\[name=([^\]]+)\]/);
      return n.tagName === 'INPUT' && m && n.name === m[1].replace(/^["']|["']$/g, '');
    }
    if (s.indexOf('.') === 0) return (n.className || '').split(' ').indexOf(s.slice(1)) >= 0;
    if (s.indexOf('#') === 0) return n.id === s.slice(1);
    return n.tagName === s.toUpperCase();
  }
}

function makeSelect() {
  const el = new MockEl('select');
  Object.defineProperty(el, 'value', {
    get() { if (this._forcedValue !== undefined) return this._forcedValue; const sel = this.options.find(function (o) { return o.selected; }); return (sel || this.options[0] || { value: '' }).value; },
    set(v) { this._forcedValue = v; },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html; },
    set(v) { this._html = v; this.children = []; this.options = []; },
  });
  return el;
}

// 每轮 test 全新 globalThis mock：open() 每次重新 getElementById，mock mount 随轮切换
function initCase(opts) {
  const api = opts.api || {};
  const mount = new MockEl('div');
  mount.id = 'canvas-form-mount';
  const customSelectCalls = [];
  globalThis.document = {
    createElement(tag) { return tag === 'select' ? makeSelect() : new MockEl(tag); },
    createTextNode(t) { return { textContent: String(t) }; },
    getElementById(id) { return id === 'canvas-form-mount' ? mount : null; },
    querySelector() { return null; },
  };
  globalThis.window = { api: api };
  return {
    ready: loadAccountForm().then(function (m) {
      m.initAccountForm({
        i18n: { t: function (k) { return k; }, onChange: function () {} },
        alert: { alert: function () {} },
        // 模拟 custom-select：给原生 select 创建同名 hidden input（存 value）
        customSelect: { replace: function (el) {
          customSelectCalls.push(el.name);
          const hidden = new MockEl('input');
          hidden.type = 'hidden';
          hidden.name = el.name;
          const parent = el.parentNode;
          if (parent) parent.appendChild(hidden);
        } },
      });
      return { mod: m, mount: mount, customSelectCalls: customSelectCalls };
    }),
  };
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

test('buildForm 渲染 4 个 proxyType 选项（含从订阅选节点）', async function () {
  const ctx = await initCase({ api: { groups: { list: async () => [{ id: 'g1', name: '默认分组' }] }, fingerprint: { listPresets: async () => [{ id: 'preset_01', label: '标准随机' }] }, subscriptions: { list: async () => [], listNodes: async () => [] } } }).ready;
  await ctx.mod.accountForm.open({ isEdit: false, account: null }, {});
  const all = ctx.mount._walk(function (n) { return true; });
  const proxyTypeSel = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxyType'; });
  assert.ok(proxyTypeSel, 'proxyType select 存在');
  const vals = proxyTypeSel.options.map(function (o) { return o.value; });
  assert.deepStrictEqual(vals, ['', 'socks5', 'http', 'subscription']);
  const subsWrap = all.find(function (n) { return n.tagName === 'DIV' && n.className.indexOf('account-form-card__subs') >= 0; });
  assert.ok(subsWrap, 'subs 区块存在');
  assert.strictEqual(subsWrap.hidden, true, '初始隐藏（proxyType=不使用）');
  const manualEls = all.filter(function (n) { return (n.className || '').indexOf('account-form-card__manual-proxy') >= 0; });
  assert.strictEqual(manualEls.length, 4, '4 个 manual 字段');
  assert.strictEqual(manualEls[0].hidden, false);
});

test('选 subscription 显示订阅/节点下拉并加载数据', async function () {
  let listCalls = 0; let nodeCalls = 0;
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    subscriptions: {
      list: async function () { listCalls++; return [{ id: 'sub-1', name: 'CokeCloud' }]; },
      listNodes: async function () { nodeCalls++; return [{ id: 'n1', name: 'DG-HK-13(vless)' }, { id: 'n2', name: 'TG-HK-13(hysteria)' }]; },
    },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: false, account: null }, {});
  const all = ctx.mount._walk(function (n) { return true; });
  const proxyTypeSel = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxyType'; });
  const subsWrap = all.find(function (n) { return n.tagName === 'DIV' && n.className.indexOf('account-form-card__subs') >= 0; });
  proxyTypeSel.value = 'subscription';
  proxyTypeSel.emit('change');
  await sleep(30);
  assert.strictEqual(subsWrap.hidden, false, '选 subscription 后 subs 区块显示');
  const manualEls = all.filter(function (n) { return (n.className || '').indexOf('account-form-card__manual-proxy') >= 0; });
  assert.strictEqual(manualEls[0].hidden, true, 'manual 字段隐藏');
  assert.strictEqual(listCalls, 1, 'subscriptions.list 被调用');
  const subsSelect = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxySubId'; });
  const nodeSelect = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxyNodeId'; });
  assert.ok(subsSelect && nodeSelect, '订阅/节点 select 存在');
  assert.strictEqual(nodeCalls, 1, 'listNodes 被调用');
  await sleep(30);
  assert.strictEqual(nodeSelect.options.length, 2, '节点列表加载 2 个');
});

test('submit 时 proxy = {source:subscription, subscriptionId, nodeId, exclusive}', async function () {
  let createdData = null;
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    subscriptions: {
      list: async function () { return [{ id: 'sub-1', name: 'CokeCloud' }]; },
      listNodes: async function () { return [{ id: 'n1', name: 'DG-HK-13(vless)' }]; },
    },
    accounts: { create: async function (data) { createdData = data; return { ok: true }; } },
  } }).ready;
  let onCloseArg = null;
  await ctx.mod.accountForm.open({ isEdit: false, account: null }, { onClose: function (a) { onCloseArg = a; } });
  const all = ctx.mount._walk(function (n) { return true; });
  const proxyTypeSel = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxyType'; });
  const form = all.find(function (n) { return n.tagName === 'FORM'; });
  const nameInput = form.querySelector('input[name=name]');
  const urlInput = form.querySelector('input[name=url]');
  nameInput.value = '测试号'; urlInput.value = 'https://www.milkywayidle.com/game';
  proxyTypeSel.value = 'subscription';
  proxyTypeSel.emit('change');
  // 真实 custom-select selectValue 会同步同名 hidden input（mock 里手动补）
  const ptHidden = form.querySelector('input[name=proxyType]');
  if (ptHidden) ptHidden.value = 'subscription';
  await sleep(40);
  const excl = all.find(function (n) { return n.tagName === 'INPUT' && n.name === 'proxyExclusive'; });
  excl.checked = true;
  // 模拟 HTMLFormElement named access：f.name / f.url / f.userAgent / f.proxyHost...
  form.name = nameInput;
  form.url = urlInput;
  const uaInput = form.querySelector('input[name=userAgent]');
  if (uaInput) { uaInput.value = ''; form.userAgent = uaInput; }
  const ph = form.querySelector('input[name=proxyHost]');
  if (ph) { ph.value = ''; form.proxyHost = ph; }
  const pp = form.querySelector('input[name=proxyPort]');
  if (pp) { pp.value = ''; form.proxyPort = pp; }
  const pu = form.querySelector('input[name=proxyUsername]');
  if (pu) { pu.value = ''; form.proxyUsername = pu; }
  const ppw = form.querySelector('input[name=proxyPassword]');
  if (ppw) { ppw.value = ''; form.proxyPassword = ppw; }
  const ev = { preventDefault: function(){}, target: form };
  form.emit('submit', ev);
  await sleep(40);
  assert.ok(createdData, 'accounts.create 被调用');
  assert.strictEqual(createdData.proxy.source, 'subscription');
  assert.strictEqual(createdData.proxy.subscriptionId, 'sub-1');
  assert.strictEqual(createdData.proxy.nodeId, 'n1');
  assert.strictEqual(createdData.proxy.exclusive, true);
  assert.strictEqual(createdData.name, '测试号');
  assert.ok(onCloseArg && onCloseArg.ok, 'onClose ok 回调');
});

test('编辑模式预填 subscription 形态', async function () {
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    subscriptions: {
      list: async function () { return [{ id: 'sub-9', name: '旧订阅' }]; },
      listNodes: async function () { return [{ id: 'n9', name: '节点9' }, { id: 'n1', name: '节点1' }]; },
    },
  } }).ready;
  const account = { name: 'A', url: 'https://x', proxy: { source: 'subscription', subscriptionId: 'sub-9', nodeId: 'n9', exclusive: false } };
  await ctx.mod.accountForm.open({ isEdit: true, account: account }, {});
  await sleep(60);
  const all = ctx.mount._walk(function (n) { return true; });
  const proxyTypeSel = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxyType'; });
  assert.strictEqual(proxyTypeSel.value, 'subscription', 'proxyType 预选 subscription');
  const subsWrap = all.find(function (n) { return n.tagName === 'DIV' && n.className.indexOf('account-form-card__subs') >= 0; });
  assert.strictEqual(subsWrap.hidden, false, '编辑 subscription 账号 subs 区块显示');
  const subsSelect = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxySubId'; });
  const nodeSelect = all.find(function (n) { return n.tagName === 'SELECT' && n.name === 'proxyNodeId'; });
  await sleep(30);
  assert.strictEqual(subsSelect.value, 'sub-9', '订阅预选 sub-9');
  assert.strictEqual(nodeSelect.value, 'n9', '节点预选 n9');
});

// ===== Issue#7 透明模式 checkbox =====
test('透明模式：编辑模式回填 checked，submit 传 transparentMode=true', async function () {
  let updatedData = null;
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    accounts: { update: async function (id, data) { updatedData = data; return { ok: true }; } },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: true, account: { id: 'a1', name: 'n', url: 'https://www.milkywayidle.com/game', transparentMode: true } }, { onClose: function () {} });
  const all = ctx.mount._walk(function (n) { return true; });
  const chk = all.find(function (n) { return n.tagName === 'INPUT' && n.name === 'transparentMode'; });
  assert.ok(chk, 'checkbox 渲染');
  assert.strictEqual(chk.checked, true, '编辑回填 checked');
  const form = all.find(function (n) { return n.tagName === 'FORM'; });
  const nameInput = form.querySelector('input[name=name]');
  const urlInput = form.querySelector('input[name=url]');
  nameInput.value = 'n'; urlInput.value = 'https://www.milkywayidle.com/game';
  form.name = nameInput; form.url = urlInput;
  const uaInput = form.querySelector('input[name=userAgent]');
  if (uaInput) { uaInput.value = ''; form.userAgent = uaInput; }
  const fh = form.querySelector('input[name=proxyHost]'); if (fh) { fh.value = ''; form.proxyHost = fh; }
  const fp = form.querySelector('input[name=proxyPort]'); if (fp) { fp.value = ''; form.proxyPort = fp; }
  const fu = form.querySelector('input[name=proxyUsername]'); if (fu) { fu.value = ''; form.proxyUsername = fu; }
  const fw = form.querySelector('input[name=proxyPassword]'); if (fw) { fw.value = ''; form.proxyPassword = fw; }
  form.emit('submit', { preventDefault: function () {}, target: form });
  await sleep(40);
  assert.ok(updatedData, 'accounts.update 被调用');
  assert.strictEqual(updatedData.transparentMode, true, 'submit 携带 transparentMode=true');
});

test('透明模式：新建默认不勾选，submit 传 transparentMode=false', async function () {
  let createdData = null;
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    accounts: { create: async function (data) { createdData = data; return { ok: true }; } },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: false, account: null }, { onClose: function () {} });
  const all = ctx.mount._walk(function (n) { return true; });
  const chk = all.find(function (n) { return n.tagName === 'INPUT' && n.name === 'transparentMode'; });
  assert.ok(chk, 'checkbox 渲染');
  assert.strictEqual(chk.checked, false, '新建默认不勾选');
  const form = all.find(function (n) { return n.tagName === 'FORM'; });
  const nameInput = form.querySelector('input[name=name]');
  const urlInput = form.querySelector('input[name=url]');
  nameInput.value = 'n'; urlInput.value = 'https://www.milkywayidle.com/game';
  form.name = nameInput; form.url = urlInput;
  const uaInput = form.querySelector('input[name=userAgent]');
  if (uaInput) { uaInput.value = ''; form.userAgent = uaInput; }
  const fh = form.querySelector('input[name=proxyHost]'); if (fh) { fh.value = ''; form.proxyHost = fh; }
  const fp = form.querySelector('input[name=proxyPort]'); if (fp) { fp.value = ''; form.proxyPort = fp; }
  const fu = form.querySelector('input[name=proxyUsername]'); if (fu) { fu.value = ''; form.proxyUsername = fu; }
  const fw = form.querySelector('input[name=proxyPassword]'); if (fw) { fw.value = ''; form.proxyPassword = fw; }
  form.emit('submit', { preventDefault: function () {}, target: form });
  await sleep(40);
  assert.ok(createdData, 'accounts.create 被调用');
  assert.strictEqual(createdData.transparentMode, false, 'submit 携带 transparentMode=false');
});

// ===== Issue#7 评审 P1：编辑态清空自定义 UA 需显式置 null（否则无法回到 identity=real） =====
test('编辑态清空 UA → submit 传 userAgent=null（可回到 identity=real）', async function () {
  let updatedData = null;
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    accounts: { update: async function (id, data) { updatedData = data; return { ok: true }; } },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: true, account: { id: 'a1', name: 'n', url: 'https://www.milkywayidle.com/game', userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' } }, { onClose: function () {} });
  const all = ctx.mount._walk(function (n) { return true; });
  const form = all.find(function (n) { return n.tagName === 'FORM'; });
  const nameInput = form.querySelector('input[name=name]');
  const urlInput = form.querySelector('input[name=url]');
  nameInput.value = 'n'; urlInput.value = 'https://www.milkywayidle.com/game';
  form.name = nameInput; form.url = urlInput;
  const uaInput = form.querySelector('input[name=userAgent]');
  uaInput.value = '';            // 用户清空
  form.userAgent = uaInput;
  const fh = form.querySelector('input[name=proxyHost]'); if (fh) { fh.value = ''; form.proxyHost = fh; }
  const fp = form.querySelector('input[name=proxyPort]'); if (fp) { fp.value = ''; form.proxyPort = fp; }
  const fu = form.querySelector('input[name=proxyUsername]'); if (fu) { fu.value = ''; form.proxyUsername = fu; }
  const fw = form.querySelector('input[name=proxyPassword]'); if (fw) { fw.value = ''; form.proxyPassword = fw; }
  form.emit('submit', { preventDefault: function () {}, target: form });
  await sleep(40);
  assert.ok(updatedData, 'accounts.update 被调用');
  assert.strictEqual(updatedData.userAgent, null, '清空后显式置 null（patch 合并可覆盖旧值）');
});

// ===== Issue#11 高级 / 诊断折叠区 + 自动降级状态 =====
test('高级折叠区：UA 与透明模式收进 details，默认字段仍在 form 查找范围内', async function () {
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: false, account: null }, {});
  const all = ctx.mount._walk(function (n) { return true; });
  const adv = all.find(function (n) { return n.tagName === 'DETAILS' && (n.className || '').indexOf('account-form-card__advanced') >= 0; });
  assert.ok(adv, 'details 高级折叠区存在');
  const summary = all.find(function (n) { return n.tagName === 'SUMMARY'; });
  assert.ok(summary && summary.textContent === 'account.form.advanced.summary', 'summary 文案 key');
  const uaInput = adv._walk(function (n) { return n.tagName === 'INPUT' && n.name === 'userAgent'; });
  const tmChk = adv._walk(function (n) { return n.tagName === 'INPUT' && n.name === 'transparentMode'; });
  assert.strictEqual(uaInput.length, 1, 'UA input 在折叠区内');
  assert.strictEqual(tmChk.length, 1, '透明模式 checkbox 在折叠区内');
  const form = all.find(function (n) { return n.tagName === 'FORM'; });
  assert.ok(form.querySelector('input[name=userAgent]'), '折叠不改变 form.querySelector 可达性（submit 兼容）');
});

test('新建模式不渲染自动降级状态卡', async function () {
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: false, account: { id: 'a1', identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1700000000000 } } }, {});
  const all = ctx.mount._walk(function (n) { return true; });
  const badge = all.find(function (n) { return (n.className || '').indexOf('account-form-card__identity-auto') >= 0; });
  assert.strictEqual(badge, undefined, '非编辑态无自动降级卡');
});

test('编辑 identityAuto 账号 → 状态卡 + 复位按钮（点击清除 identityAuto）', async function () {
  let resetPatch = null;
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    accounts: { update: async function (id, data) { resetPatch = data; return { ok: true }; } },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: true, account: { id: 'a1', name: 'n', url: 'https://www.milkywayidle.com/game', identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1700000000000 } } }, {});
  const all = ctx.mount._walk(function (n) { return true; });
  const autoInfo = all.find(function (n) { return (n.className || '').indexOf('account-form-card__identity-auto') >= 0; });
  assert.ok(autoInfo, '自动降级状态卡渲染');
  const badge = all.find(function (n) { return (n.className || '').indexOf('account-form-card__identity-auto-badge') >= 0; });
  assert.ok(badge && badge.textContent.indexOf('account.form.identity_auto.badge') === 0, '状态文案走 i18n key');
  const resetBtn = all.find(function (n) { return n.id === 'account-form-identity-reset'; });
  assert.ok(resetBtn, '复位按钮存在');
  resetBtn.listeners.click[0]();  // 触发异步 handler
  await sleep(40);
  assert.ok(resetPatch && resetPatch.identityAuto === null, '复位 patch = { identityAuto: null }');
  assert.strictEqual(autoInfo.textContent, 'account.form.identity_auto.reset_done', '复位后状态文案切换');
});

test('复位失败 → 状态卡显示失败文案，按钮恢复可点', async function () {
  const ctx = await initCase({ api: {
    groups: { list: async () => [] },
    fingerprint: { listPresets: async () => [] },
    accounts: { update: async function () { throw new Error('boom'); } },
  } }).ready;
  await ctx.mod.accountForm.open({ isEdit: true, account: { id: 'a1', name: 'n', url: 'https://www.milkywayidle.com/game', identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1700000000000 } } }, {});
  const all = ctx.mount._walk(function (n) { return true; });
  const badge = all.find(function (n) { return (n.className || '').indexOf('account-form-card__identity-auto-badge') >= 0; });
  const resetBtn = all.find(function (n) { return n.id === 'account-form-identity-reset'; });
  resetBtn.listeners.click[0]();
  await sleep(40);
  assert.ok(badge.textContent.indexOf('account.form.identity_auto.reset_failed') === 0, '失败文案落在 badge');
  assert.strictEqual(resetBtn.disabled, false, '按钮恢复可点');
});
