// lib/license-public-key.js - 授权码验签公钥（Ed25519，正式密钥 2026-12-01 签发）
// 由 `node scripts/license-gen.mjs keygen` 生成的密钥对中的公钥。
// 私钥永不入库：仅存签发方本机（~/.mwi-license/private.pem）。
// 发行 checklist：`node scripts/license-gen.mjs check-release-key` 比对内置公钥与签发私钥指纹。

module.exports = {
  publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEApxZ2dwWTfVM2P6B3O8LsZ0ATBiyXho53ZQQQEn3rimQ=
-----END PUBLIC KEY-----`,
};
