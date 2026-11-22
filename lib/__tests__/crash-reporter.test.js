// lib/__tests__/crash-reporter.test.js - Issue#6 崩溃处理器防重入/防 EPIPE 循环单测
// 事故复盘：2026-11-21 dev 模式 stdio 管道断裂 → 处理器内 console.error 抛 EPIPE →
// 再次触发 uncaughtException → 同步无限循环，单日刷出 454GB 日志。
// 本文件验证：①正常路径三路记录 ②console 抛 EPIPE 不再引发循环（根因消除）
// ③日志设施自身抛异常时静默丢弃且可恢复 ④unhandledRejection 同治
// 运行：node --test lib/__tests__/crash-reporter.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { registerCrashHandlers } = require('../crash-reporter.js');

// 可注入的 process 假体：捕获监听器 + 手动 emit
function makeProcessRef() {
  const listeners = { uncaughtException: [], unhandledRejection: [] };
  return {
    listeners,
    on: function (ev, fn) { listeners[ev].push(fn); return this; },
    emit: function (ev, arg) { for (const fn of listeners[ev].slice()) fn(arg); },
  };
}

function makeDeps(overrides) {
  const calls = { crashLines: [], logErrors: [], consoleErrors: [] };
  const deps = {
    logWriter: { crashLine: function (level, msg) { calls.crashLines.push(msg); } },
    logs: { error: function (id, msg) { calls.logErrors.push(msg); } },
    consoleImpl: { error: function () { calls.consoleErrors.push(Array.from(arguments).join(' ')); } },
  };
  Object.assign(deps, overrides || {});
  // console.error 由模块内直接引用 console —— 测试期间临时替换
  const origError = console.error;
  console.error = deps.consoleImpl.error;
  return {
    calls,
    restore: function () { console.error = origError; },
  };
}

const boom = Object.assign(new Error('boom'), { stack: 'Error: boom\n    at fake-stack' });

function deps_logWriter(t) { return { crashLine: function (level, msg) { t.calls.crashLines.push(msg); } }; }
function deps_logs(t) { return { error: function (id, msg) { t.calls.logErrors.push(msg); } }; }

test('C1 正常路径：uncaughtException 三路记录（crashLine/logs/console）', function () {
  const t = makeDeps();
  try {
    const proc = makeProcessRef();
    registerCrashHandlers({ processRef: proc, logWriter: deps_logWriter(t), logs: deps_logs(t) });
    proc.emit('uncaughtException', boom);
    assert.strictEqual(t.calls.crashLines.length, 1);
    assert.match(t.calls.crashLines[0], /^uncaughtException: Error: boom/);
    assert.strictEqual(t.calls.logErrors.length, 1);
    assert.strictEqual(t.calls.consoleErrors.length, 1);
  } finally { t.restore(); }
});

test('C2 EPIPE 循环根因消除：console 抛异常时处理器不抛、不循环，逐次各记一次', function () {
  const t = makeDeps({
    consoleImpl: { error: function () { const e = new Error('write EPIPE'); throw e; } },
  });
  try {
    const proc = makeProcessRef();
    registerCrashHandlers({ processRef: proc, logWriter: deps_logWriter(t), logs: deps_logs(t) });
    // 模拟事故场景：stdio 断裂，同一来源反复触发异常（这里连发 5 次，每次都是新事件）
    for (let i = 0; i < 5; i++) {
      proc.emit('uncaughtException', boom);   // 若处理器内 console.error 未被隔离，此处同步抛出
    }
    assert.strictEqual(t.calls.crashLines.length, 5, '五次事件各记录一次（文件日志不受 console 断裂影响）');
    assert.strictEqual(t.calls.consoleErrors.length, 0, 'console 失败静默');
    assert.strictEqual(proc.listeners.uncaughtException.length, 1, '监听器不增殖（无递归注册）');
  } finally { t.restore(); }
});

test('C3 日志设施自身抛异常：静默丢弃且可恢复（不永久哑火）', function () {
  let failNext = true;
  const t = makeDeps();
  try {
    const flaky = { crashLine: function (level, msg) {
      if (failNext) { failNext = false; throw new Error('logfile broken'); }
      t.calls.crashLines.push(msg);
    } };
    const proc = makeProcessRef();
    registerCrashHandlers({ processRef: proc, logWriter: flaky, logs: deps_logs(t) });
    assert.doesNotThrow(function () { proc.emit('uncaughtException', boom); }, '第一次：日志设施抛异常被吞掉');
    assert.strictEqual(t.calls.crashLines.length, 0, '故障轮不记');
    proc.emit('uncaughtException', boom);
    assert.strictEqual(t.calls.crashLines.length, 1, '重入守卫复位：后续异常恢复记录');
  } finally { t.restore(); }
});

test('C4 unhandledRejection 同治：三路记录 + 非对象 reason 兜底', function () {
  const t = makeDeps();
  try {
    const proc = makeProcessRef();
    registerCrashHandlers({ processRef: proc, logWriter: deps_logWriter(t), logs: deps_logs(t) });
    proc.emit('unhandledRejection', 'plain-string-reason');
    assert.strictEqual(t.calls.crashLines.length, 1);
    assert.match(t.calls.crashLines[0], /^unhandledRejection: plain-string-reason$/);
  } finally { t.restore(); }
});

test('C5 评审 P2-1：异形错误值序列化抛出也不从处理器逃逸', function () {
  const t = makeDeps();
  try {
    const proc = makeProcessRef();
    registerCrashHandlers({ processRef: proc, logWriter: deps_logWriter(t), logs: deps_logs(t) });
    const alien = Object.create(null);   // String(alien) 抛 "Cannot convert object to primitive value"
    assert.doesNotThrow(function () { proc.emit('unhandledRejection', alien); }, '序列化抛出被处理器兜住');
    assert.doesNotThrow(function () { proc.emit('uncaughtException', alien); }, 'uncaughtException 同样兜住');
  } finally { t.restore(); }
});
