// lib/__tests__/identity-policy.test.js - Issue#11 身份策略：生效档位判定
// 覆盖：identityAutoActive / isEffectivelyTransparent（显式开关 OR 自动降级粘滞）/
// effectiveIdentity 三档分流 / sec-headers.needsIdentityHeaderRewrite 联动（identityAuto
// 自动降级后即使有自定义 UA 也不再改写头——与 lifecycle 的 UA/注入门控同源）。
// 运行：node --test lib/__tests__/identity-policy.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const policy = require('../identity-policy');
const sec = require('../sec-headers');

test('identityAutoActive：仅 mode=transparent 的 identityAuto 算生效', function () {
  assert.strictEqual(policy.identityAutoActive(null), false);
  assert.strictEqual(policy.identityAutoActive({}), false);
  assert.strictEqual(policy.identityAutoActive({ identityAuto: null }), false);
  assert.strictEqual(policy.identityAutoActive({ identityAuto: { mode: 'transparent' } }), true, '自动降级生效');
  assert.strictEqual(policy.identityAutoActive({ identityAuto: { mode: 'custom' } }), false, '未知档位不生效');
});

test('isEffectivelyTransparent：显式开关 OR 自动降级任一即透明', function () {
  assert.strictEqual(policy.isEffectivelyTransparent({}), false);
  assert.strictEqual(policy.isEffectivelyTransparent({ transparentMode: true }), true, '显式透明');
  assert.strictEqual(policy.isEffectivelyTransparent({ identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1 } }), true, '自动降级粘滞');
  assert.strictEqual(policy.isEffectivelyTransparent({ transparentMode: false, identityAuto: { mode: 'transparent' } }), true, '自动降级即使显式关闭仍透明');
  assert.strictEqual(policy.isEffectivelyTransparent({ transparentMode: true, identityAuto: null }), true);
});

test('effectiveIdentity 三档分流', function () {
  assert.strictEqual(policy.effectiveIdentity({}), 'real', '默认 real');
  assert.strictEqual(policy.effectiveIdentity({ userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' }), 'custom', '自定义 UA = custom');
  assert.strictEqual(policy.effectiveIdentity({ userAgent: '   ' }), 'real', '纯空白 UA 视为未设置');
  assert.strictEqual(policy.effectiveIdentity({ transparentMode: true, userAgent: 'Mozilla/5.0' }), 'transparent', '透明优先于 custom');
  assert.strictEqual(policy.effectiveIdentity({ identityAuto: { mode: 'transparent' } }), 'transparent', '自动降级优先于 real');
});

test('联动：identityAuto 生效时即使有自定义 UA 也不改写 Sec-* 头（sec-headers）', function () {
  const ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0.0.0';
  assert.strictEqual(sec.needsIdentityHeaderRewrite({ userAgent: ua }), true, 'custom 且非透明 → 改写');
  assert.strictEqual(sec.needsIdentityHeaderRewrite({ userAgent: ua, transparentMode: true }), false, '显式透明 → 不改写');
  assert.strictEqual(
    sec.needsIdentityHeaderRewrite({ userAgent: ua, identityAuto: { mode: 'transparent', reason: 'captcha_refused', at: 1 } }),
    false,
    '自动降级粘滞 → 不改写（头/JS 保持原生一致）'
  );
  assert.strictEqual(sec.needsIdentityHeaderRewrite({}), false);
  assert.strictEqual(sec.needsIdentityHeaderRewrite(null), false);
});
