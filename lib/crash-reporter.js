// lib/crash-reporter.js - 崩溃捕获注册（Issue#6 从 main.js 抽离，可测）
// 设计红线（main.js 原注释 + 2026-11-21 事故）：日志设施本身绝不能成为新崩溃源。
// 事故复盘：dev 模式启动终端关闭后 stdio 管道断裂，uncaughtException 处理器内的
// console.error 写入抛 EPIPE → 再次触发 uncaughtException → 同步无限循环，
// 单日刷出 454GB 日志（main-20261121.log）。
// 防线：
// ① console 调用全部 try/catch——管道断裂不再从处理器内抛出（根因消除）；
// ② 重入守卫——若日志设施自身在上报途中抛异常（落盘失败等），本次上报静默
//    放弃，绝不递归；finally 复位，后续不同异常仍各自记录一次。
'use strict';

function registerCrashHandlers(opts) {
  const processRef = (opts && opts.processRef) || process;
  const logWriter = opts && opts.logWriter;
  const logs = opts && opts.logs;
  let reporting = false;

  function report(kind, detail) {
    if (reporting) return;  // 上一次上报途中日志设施自身抛异常 → 本次静默丢弃，绝不循环
    reporting = true;
    try {
      if (logWriter && typeof logWriter.crashLine === 'function') {
        logWriter.crashLine('crash', kind + ': ' + detail);
      }
      if (logs && typeof logs.error === 'function') {
        logs.error(null, kind + ': ' + detail);
      }
      try { console.error('[mwi crash] ' + kind, detail); } catch (_e) { /* stdio 断裂（EPIPE 等）：console 不可用即静默，文件日志已落盘 */ }
    } catch (_e) {
      // 日志设施自身异常：丢弃本次上报，绝不把崩溃处理变成新崩溃源
    } finally {
      reporting = false;
    }
  }

  processRef.on('uncaughtException', function (err) {
    try {
      report('uncaughtException', err && err.stack ? err.stack : String(err && err.message ? err.message : err));
    } catch (_e) { /* 序列化异形错误值（如 Object.create(null)）等极端场景：丢弃本次，绝不从处理器抛出（评审 P2-1） */ }
  });
  processRef.on('unhandledRejection', function (reason) {
    try {
      report('unhandledRejection', reason && reason.stack ? reason.stack : String(reason));
    } catch (_e) { /* 同上 */ }
  });
  return { report };
}

module.exports = { registerCrashHandlers };
