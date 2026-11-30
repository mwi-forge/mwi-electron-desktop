// lib/license-public-key.js - 授权码验签公钥（Ed25519）
// 由 `node scripts/license-gen.mjs keygen` 生成的密钥对中的公钥粘贴于此。
// 私钥永不入库：仅存签发方本机（默认 ~/.mwi-license/private.pem）。
// ⚠️ 正式发行前必须用正式密钥对替换开发占位公钥，并妥善保管签发私钥。

module.exports = {
  publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAGb9EDWk3CwqHuDmVoWs2zYA1dQcLh6k2dUEkFH1JpvU=
-----END PUBLIC KEY-----
`,
};
