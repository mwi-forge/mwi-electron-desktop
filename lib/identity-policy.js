'use strict';

// lib/identity-policy.js - 身份模式策略（Issue#11 自动适应）
// 三层身份档位：
//   real        默认。真实 Electron 身份（头/JS/UA-CH 天然一致）+ 探测面 per-account 差异化。
//   custom      用户显式自定义 UA。头/JS/UA-CH 同源伪装（一致性优先，Issue#7）。
//   transparent 完全真实指纹，零注入（逃生门，Issue#7 引入）。
// identityAuto 是应用自动降级的持久化状态（{ mode: 'transparent', reason, at }）：
//   - 写入方：lib/views/lifecycle.js handleCaptchaRefusal()（watchdog 判定挑战被拒后）
//   - 粘滞不回弹：一旦降级保持 transparent，避免「过验证 → 回弹 → 再失败」死循环
//   - 唯一出口：账号表单「高级 / 诊断」区一键复位（renderer 发 patch { identityAuto: null }）
// 本模块保持零依赖纯函数，供 sec-headers / lifecycle / 测试共用。

// 自动降级是否生效（identityAuto 存在且档位为 transparent）
function identityAutoActive(account) {
  return !!(account && account.identityAuto && account.identityAuto.mode === 'transparent');
}

// 生效透明判定：用户显式开关 OR 应用自动降级（两者任一即透明）
function isEffectivelyTransparent(account) {
  return !!(account && account.transparentMode) || identityAutoActive(account);
}

// 生效身份档位：'transparent' | 'custom' | 'real'
// custom 要求 UA 非空字符串（与 sec-headers.needsIdentityHeaderRewrite 的 UA 判定同源）
function effectiveIdentity(account) {
  if (isEffectivelyTransparent(account)) return 'transparent';
  if (account && account.userAgent && typeof account.userAgent === 'string' && String(account.userAgent).trim()) return 'custom';
  return 'real';
}

module.exports = {
  identityAutoActive: identityAutoActive,
  isEffectivelyTransparent: isEffectivelyTransparent,
  effectiveIdentity: effectiveIdentity,
};
