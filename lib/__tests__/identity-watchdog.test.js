// lib/__tests__/identity-watchdog.test.js - Issue#11 reCAPTCHA 挑战被拒探测
// 覆盖：URL 分类 / 拒发签名 / 误报保护（payload 抑制、userverify 清窗）/ 滑窗过期 /
// 边沿熔断 / attachToSession 接线。运行：node --test lib/__tests__/identity-watchdog.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const wd = require('../identity-watchdog');

test('classifyRecaptchaPath：bframe/payload/userverify/无关 URL', function () {
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api2/bframe?hl=zh-CN'), 'bframe');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api2/payload?k=abc'), 'payload');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.recaptcha.net/recaptcha/api2/userverify'), 'userverify');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api2/anchor?k=abc'), null, 'anchor 不参与签名');
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.google.com/recaptcha/api.js'), null);
  assert.strictEqual(wd.classifyRecaptchaPath('https://www.milkywayidle.com/game'), null);
  assert.strictEqual(wd.classifyRecaptchaPath('not-a-url'), null);
});

test('拒发签名：120s 内 bframe ≥4 且 payload/userverify 均为 0 → refused', function () {
  const d = wd.createCaptchaRefusalDetector({ now: function () { return 0; } });
  assert.strictEqual(d.observe('bframe'), null);
  assert.strictEqual(d.observe('bframe'), null);
  assert.strictEqual(d.observe('bframe'), null);
  assert.strictEqual(d.observe('bframe'), 'refused', '第 4 次 bframe 命中');
});

test('误报保护：payload 到达（挑战内容已下发）→ 不命中；userverify 到达清窗重计', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  d.observe('bframe'); d.observe('bframe'); d.observe('bframe');
  d.observe('userverify'); // 身份被接受 → 清窗
  t = 100;
  assert.strictEqual(d.observe('bframe'), null, '清窗后重新累计');
  d.observe('bframe'); d.observe('bframe'); d.observe('bframe'); // 窗内 4 条 bframe
  t = 200;
  d.observe('payload'); // 用户反复答错图片挑战：payload ≥1
  t = 300;
  assert.strictEqual(d.observe('bframe'), null, 'payload 在窗内 → 挑战已下发，不算拒发');
});

test('滑动窗口：超出 windowMs 的记录过期不计入', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; }, windowMs: 1000 });
  d.observe('bframe'); // t=0，t=2000 时已过期
  t = 2000;
  d.observe('bframe'); d.observe('bframe');
  assert.strictEqual(d.observe('bframe'), null, '窗内第 3 条，未到阈值');
  assert.strictEqual(d.observe('bframe'), 'refused', '窗内第 4 条命中（过期记录不计入）');
});

test('边沿熔断：命中后同一判定器不再触发', function () {
  let t = 0;
  const d = wd.createCaptchaRefusalDetector({ now: function () { return t; } });
  d.observe('bframe'); d.observe('bframe'); d.observe('bframe');
  assert.strictEqual(d.observe('bframe'), 'refused');
  t = 50000;
  assert.strictEqual(d.observe('bframe'), null, '熔断后恒 null');
});

// ---- attachToSession 接线 ----
function makeFakeSession() {
  const registrations = [];
  let handler = null;
  return {
    registrations: registrations,
    webRequest: {
      onBeforeRequest: function (filter, fn) { registrations.push({ filter: filter, fn: fn }); handler = fn; },
      getHandler: function () { return handler; },
    },
  };
}

test('attachToSession：filter 限 reCAPTCHA api2，命中回调一次，网络始终 cancel:false，同 attach 不复触发', function () {
  const sess = makeFakeSession();
  let refusedCalls = 0;
  const results = [];
  wd.attachToSession(sess, { onRefused: function () { refusedCalls += 1; } });
  assert.strictEqual(sess.registrations.length, 1, '注册一次 onBeforeRequest');
  assert.deepStrictEqual(sess.registrations[0].filter.urls, wd.RECAPTCHA_URL_FILTERS);
  const h = sess.webRequest.getHandler();
  for (let i = 0; i < 4; i++) h({ url: 'https://www.google.com/recaptcha/api2/bframe?hl=zh-CN' }, function (r) { results.push(r); });
  assert.strictEqual(refusedCalls, 1, '命中边沿回调一次');
  assert.strictEqual(results.length, 4);
  for (const r of results) assert.deepStrictEqual(r, { cancel: false }, '只观察不干预');
  for (let i = 0; i < 4; i++) h({ url: 'https://www.google.com/recaptcha/api2/bframe' }, function (r) { results.push(r); });
  assert.strictEqual(refusedCalls, 1, '熔断后不再回调');
  h({ url: 'https://www.milkywayidle.com/game' }, function (r) { results.push(r); });
  assert.deepStrictEqual(results[results.length - 1], { cancel: false }, '无关 URL 直接放行');
});

test('attachToSession：onRefused 抛异常不阻断网络流程', function () {
  const sess = makeFakeSession();
  wd.attachToSession(sess, { onRefused: function () { throw new Error('callback boom'); } });
  const h = sess.webRequest.getHandler();
  const results = [];
  for (let i = 0; i < 4; i++) h({ url: 'https://www.recaptcha.net/recaptcha/api2/bframe?x=1' }, function (r) { results.push(r); });
  assert.strictEqual(results.length, 4);
  assert.deepStrictEqual(results[3], { cancel: false });
});

test('attachToSession：异常/缺参防御 + details.url 缺失不抛', function () {
  assert.doesNotThrow(function () { wd.attachToSession(null, {}); });
  assert.doesNotThrow(function () { wd.attachToSession({}, {}); });
  assert.doesNotThrow(function () { wd.attachToSession({ webRequest: {} }, { onRefused: function () {} }); });
  const sess = makeFakeSession();
  wd.attachToSession(sess, { onRefused: function () {} });
  assert.doesNotThrow(function () { sess.webRequest.getHandler()({ url: undefined }, function () {}); });
});

test('attachToSession：重复 attach 替换旧槽位（新判定器生效）', function () {
  const sess = makeFakeSession();
  let calls1 = 0; let calls2 = 0;
  wd.attachToSession(sess, { onRefused: function () { calls1 += 1; } });
  wd.attachToSession(sess, { onRefused: function () { calls2 += 1; } });
  assert.strictEqual(sess.registrations.length, 2, '两次注册');
  for (let i = 0; i < 4; i++) sess.webRequest.getHandler()({ url: 'https://www.google.com/recaptcha/api2/bframe' }, function () {});
  assert.strictEqual(calls1, 0, '旧监听被替换');
  assert.strictEqual(calls2, 1);
});
