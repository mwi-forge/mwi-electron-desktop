// lib/__tests__/identity-watchdog.test.js - Issue#11 reCAPTCHA 挑战被拒探测
// 覆盖：URL 分类 / 拒发签名判定（bframe 循环 + payload/userverify 缺失）/ 误报保护
//（payload 到达 = 挑战已下发；userverify 到达 = 身份被接受）/ 滑窗过期 / 边沿熔断 /
// attachToSession 接线（onBeforeRequest 注册 + 命中回调一次 + 网络流程不干预）。
// 运行：node --test lib/__tests__/identity-watchdog.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const wd = require('../identity-watchdog');

// ---- classifyRecaptchaPath ----
test('classifyRecaptchaPath：bframe/payload/userverify/无关 URL', function () {
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api2/bframe?hl=zh-CN&v=v123'), 'bframe');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api2/payload?k=abc'), 'payload');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.recaptcha.net/recaptcha/api2/userverify'), 'userverify');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api2/anchor?k=abc'), null, 'anchor 不参与签名');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api.js'), null);
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.milkywayidle.com/game'), null);
  assert.strictEqual(wd.classifyRecaptchaPath('not-a-url'), null);
});

// ---- createCaptchaRefusalDetector：拒发签名 ----
test('拒发签名：120s 内 bframe ≥4 且 payload/userverify 均为 0 → refused', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  assert.strictEqual(d.observe('bframe'), null);
  assert.strictEqual(d.observe('bframe'), null);
  assert.strictEqual(d.observe('bframe'), null);
  assert.strictEqual(d.observe('bframe'), 'refused', '第 4 次 bframe 命中');
});

test('误报保护：payload 到达（挑战内容已下发）→ 不命中', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  d.observe('bframe'); d.observe('bframe'); d.observe('bframe'); d.observe('bframe');
  t = 1000;
  d.observe('payload'); // 用户反复答错图片挑战：payload ≥1
  t = 2000;
  assert.strictEqual(d.observe('bframe'), null, 'payload 在窗内 → 挑战已下发，不算拒发');
});

test('userverify 到达清窗重计（身份被接受）', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  d.observe('bframe'); d.observe('bframe'); d.observe('bframe');
  d.observe('userverify'); // 清窗
  t = 100;
  assert.strictEqual(d.observe('bframe'), null, '清窗后重新累计');
});

test('滑动窗口：超出 windowMs 的 bframe 记录过期', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; }, windowMs: 1000 });
  d.observe('bframe'); // t=0
  t = 2000; // 第一条已过期
  d.observe('bframe'); d.observe('bframe'); // 窗内 2 条（旧记录被剪掉）
  assert.strictEqual(d.observe('bframe'), null, '窗内第 3 条，未到阈值');
  assert.strictEqual(d.observe('bframe'), 'refused', '窗内第 4 条命中（过期记录不计入）');
});

test('边沿熔断：命中后同一次 attach 不再触发（observe 恒 null）', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  assert.strictEqual(d.observe('bframe'), null, '单次 bframe 不足以命中');
  const d2 = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  d2.observe('bframe'); d2.observe('bframe'); d2.observe('bframe');
  assert.strictEqual(d2.observe('bframe'), 'refused');
  t = 50000;
  assert.strictEqual(d2.observe('bframe'), null, '熔断后不再触发');
});

// ---- attachToSession 接线 ----
function makeFakeSession() {
  const registrations = [];
  let handler = null;
  return {
    registrations: registrations,
    webRequest: {
      onBeforeRequest: function (filter, fn) {
        registrations.push({ filter: filter, fn: fn });
        handler = fn;
      },
      getHandler: function () { return handler; },
    },
  };
}

test('attachToSession：注册 filter 限 reCAPTCHA api2，命中回调 onRefused 一次，网络始终 cancel:false', function () {
  const sess = makeFakeSession();
  let refusedCalls = 0;
  const cbResults = [];
  wd.attachToSession(sess, { onRefused: function () { refusedCalls += 1; } });
  assert.strictEqual(sess.registrations.length, 1, '注册一次 onBeforeRequest');
  assert.deepStrictEqual(sess.registrations[0].filter.urls, wd.RECAPTCHA_URL_FILTERS);
  const h = sess.webRequest.getHandler();
  const bframe = 'https://www.google.com/recaptcha/api2/bframe?hl=zh-CN';
  for (let i = 0; i < 4; i++) {
    h({ url: bframe }, function (r) { cbResults.push(r); });
  }
  assert.strictEqual(refusedCalls, 1, '命中边沿回调一次');
  assert.strictEqual(cbResults.length, 4, '每次请求都回调网络层');
  for (let i = 0; i < cbResults.length; i++) {
    assert.deepStrictEqual(cbResults[i], { cancel: false }, '只观察不干预');
  }
  // 熔断后再来 4 次 bframe 不再触发
  for (let i = 0; i < 4; i++) h({ url: bframe }, function (r) { cbResults.push(r); });
  assert.strictEqual(refusedCalls, 1, '同一 attach 只触发一次');
  // 无关 URL 不喂判定器
  h({ url: 'https://www.milkywayidle.com/game' }, function (r) { cbResults.push(r); });
  assert.strictEqual(cbResults[cbResults.length - 1].cancel, false);
});

test('attachToSession：onRefused 抛异常不阻断网络流程', function () {
  const sess = makeFakeSession();
  wd.attachToSession(sess, { onRefused: function () { throw new Error('callback boom'); } });
  const h = sess.webRequest.getHandler();
  const results = [];
  for (let i = 0; i < 4; i++) {
    h({ url: 'https://www.recaptcha.net/recaptcha/api2/bframe?x=1' }, function (r) { results.push(r); });
  }
  assert.strictEqual(results.length, 4);
  assert.deepStrictEqual(results[3], { cancel: false });
});

test('attachToSession：异常/缺参防御（无 webRequest / 无效 sess）', function () {
  assert.doesNotThrow(function () { wd.attachToSession(null, {}); });
  assert.doesNotThrow(function () { wd.attachToSession({}, {}); });
  assert.doesNotThrow(function () {
    wd.attachToSession({ webRequest: {} }, { onRefused: function () {} });
  });
  const sess = makeFakeSession();
  wd.attachToSession(sess, { onRefused: function () {} });
  assert.doesNotThrow(function () {
    sess.webRequest.getHandler()({ url: undefined }, function () {});
  }, 'details.url 缺失不抛');
});

test('attachToSession：重复 attach 替换旧槽位（新判定器生效）', function () {
  const sess = makeFakeSession();
  let calls1 = 0; let calls2 = 0;
  wd.attachToSession(sess, { onRefused: function () { calls1 += 1; } });
  wd.attachToSession(sess, { onRefused: function () { calls2 += 1; } });
  assert.strictEqual(sess.registrations.length, 2, '两次注册');
  const h2 = sess.webRequest.getHandler();
  for (let i = 0; i < 4; i++) h2({ url: 'https://www.google.com/recaptcha/api2/bframe' }, function () {});
  assert.strictEqual(calls2, 1, '新监听器判定新账号状态');
});
