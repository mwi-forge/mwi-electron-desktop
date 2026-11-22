'use strict';

// lib/identity-policy.js - 身份模式策略（Issue#11 自动适应）
// 三层档位：real（默认，真实身份 + 探测面差异化）/ custom（自定义 UA 同源伪装）/
// transparent（完全真实，零注入）。identityAuto 为应用自动降级持久化状态
// （{ mode:'transparent', reason, at }）：粘滞不回弹，唯一出口是表单高级区一键复位。
// 零依赖纯函数，供 sec-headers / lifecycle / 测试共用。

// 自动降级是否生效（identityAuto 存在且档位为 transparent）
function identityAutoActive(account) {
  return !!(account && account.identityAuto && account.identityAuto.mode === 'transparent');
}

// 生效透明判定：用户显式开关 OR 应用自动降级（两者任一即透明）
function isEffectivelyTransparent(account) {
  return !!(account && account.transparentMode) || identityAutoActive(account);
}

// 生效身份档位：'transparent' | 'custom' | 'real'
// （当前仅供测试与语义对齐；生产门控走 isEffectivelyTransparent / needsIdentityHeaderRewrite）
function effectiveIdentity(account) {
  if (isEffectivelyTransparent(account)) return 'transparent';
  if (account && account.userAgent && typeof account.userAgent === 'string' && String(account.userAgent).trim()) return 'custom';
  return 'real';
}

module.exports = { identityAutoActive, isEffectivelyTransparent, effectiveIdentity };
