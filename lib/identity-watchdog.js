'use strict';

// lib/identity-watchdog.js - reCAPTCHA 挑战被拒探测（Issue#11 身份自动适应）
// 只用主进程 webRequest 计数，不向页面注入探测 JS（透明模式下也能探测，不新增可检测注入面）。
// 拒发签名（2026-11-21 net-log 实证，Issue#7 归档）：120s 滑窗内 api2/bframe 加载 ≥4 次，
// 且 api2/payload（挑战下发）与 api2/userverify（用户完成校验）均为 0——Google 拒发挑战的
// widget 无限 reload；正常图片挑战（payload≥1）不误伤，userverify 到达即清窗重计。
// 边沿熔断：一次 attach 最多触发一次 onRefused。会话分区长存，onBeforeRequest 单槽位，
// startView 每次重新 attach 即替换旧监听（与 Sec-* 头改写注册同一模式）。

const RECAPTCHA_URL_FILTERS = ['*://www.google.com/recaptcha/api2/*', '*://www.recaptcha.net/recaptcha/api2/*'];

// URL → 'bframe' | 'payload' | 'userverify' | null（无关）
function classifyRecaptchaPath(url) {
  let u = null;
  try { u = new URL(url); } catch (e) { return null; }
  const p = u.pathname || '';
  if (p.indexOf('/recaptcha/api2/bframe') !== -1) return 'bframe';
  if (p.indexOf('/recaptcha/api2/payload') !== -1) return 'payload';
  if (p.indexOf('/recaptcha/api2/userverify') !== -1) return 'userverify';
  return null;
}

// 纯判定器（now 可注入供测试）。observe(kind) 返回 'refused'（本边沿刚命中）或 null。
function createCaptchaRefusalDetector(opts) {
  opts = opts || {};
  const windowMs = opts.windowMs || 120000;
  const minBframeReloads = opts.minBframeReloads || 4;
  const now = opts.now || function () { return Date.now(); };
  let events = [];   // { kind, at }
  let fired = false; // 边沿熔断

  function observe(kind) {
    if (fired) return null;
    const t = now();
    if (kind === 'userverify') { events = []; return null; } // 校验尝试 = 身份被接受，清窗重计
    events.push({ kind: kind, at: t });
    events = events.filter(function (e) { return t - e.at <= windowMs; });
    let bframe = 0;
    let payload = 0;
    for (let i = 0; i < events.length; i++) {
      if (events[i].kind === 'bframe') bframe += 1;
      else if (events[i].kind === 'payload') payload += 1;
    }
    // 拒发核心特征：bframe 循环但 payload=0（挑战从不下发）；答错图片挑战 payload≥1 不误伤
    if (bframe >= minBframeReloads && payload === 0) {
      fired = true;
      return 'refused';
    }
    return null;
  }

  return { observe: observe };
}

// session 接线：注册 onBeforeRequest（限 reCAPTCHA api2），命中边沿回调 onRefused 一次，
// 网络流程始终 cancel:false（只观察不干预）。
function attachToSession(sess, opts) {
  opts = opts || {};
  if (!sess || !sess.webRequest || typeof sess.webRequest.onBeforeRequest !== 'function') {
    return function detach() {};
  }
  const detector = createCaptchaRefusalDetector(opts.detector);
  let fired = false;
  try {
    sess.webRequest.onBeforeRequest({ urls: RECAPTCHA_URL_FILTERS }, function (details, callback) {
      let settled = false;
      const finish = function () {
        if (settled) return;
        settled = true;
        try { callback({ cancel: false }); } catch (e) { /* session 可能已销毁 */ }
      };
      try {
        const kind = classifyRecaptchaPath(details && details.url);
        if (!kind) return finish();
        if (!fired && detector.observe(kind) === 'refused') {
          fired = true;
          finish();
          if (typeof opts.onRefused === 'function') {
            try { opts.onRefused(); } catch (e) { /* 回调异常不阻断网络流程 */ }
          }
          return;
        }
        return finish();
      } catch (e) {
        return finish();
      }
    });
  } catch (e) {
    return function detach() {};
  }
  // detach no-op：单槽位，下次 startView 重新 attach 即替换，无需显式摘除
  return function detach() {};
}

module.exports = { createCaptchaRefusalDetector, attachToSession, classifyRecaptchaPath, RECAPTCHA_URL_FILTERS };
