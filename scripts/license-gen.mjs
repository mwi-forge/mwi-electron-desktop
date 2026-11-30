#!/usr/bin/env node
// scripts/license-gen.mjs - 授权码生成器（离线 · 签发方本机运行）
// 用法：
//   node scripts/license-gen.mjs keygen [--out-dir <dir>]        生成密钥对（私钥本机保管，公钥建议粘贴 lib/license-public-key.js）
//   node scripts/license-gen.mjs issue --accounts N --days D [--count M] [--key <pemPath>]   签发授权码并落台账
//   node scripts/license-gen.mjs list [--limit N]                查看签发台账
//   node scripts/license-gen.mjs check-release-key [--key <pemPath>]       发行前核对：内置公钥 vs 签发私钥指纹比对（发行 checklist 必跑）
//
// 私钥默认路径：~/.mwi-license/private.pem（不入库、不进 CI；keygen 覆盖已有私钥前需确认）
// 台账默认路径：~/.mwi-license/issued.jsonl（JSONL 追加，防重发防丢失）

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const license = require('../lib/license.js');

const DEFAULT_DIR = path.join(os.homedir(), '.mwi-license');
const PRIVATE_KEY_PATH = path.join(DEFAULT_DIR, 'private.pem');
const LEDGER_PATH = path.join(DEFAULT_DIR, 'issued.jsonl');

function argValue(args, name, fallback) {
  const i = args.indexOf(name);
  if (i === -1 || i + 1 >= args.length) return fallback;
  return args[i + 1];
}

function parseIssueArgs(args) {
  const get = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const accounts = Number(get('--accounts'));
  const days = Number(get('--days'));
  const count = Number(get('--count') ?? '1');
  if (!Number.isInteger(accounts) || accounts < 1) {
    console.error('错误：--accounts 必须为正整数（可添加账号数量）');
    process.exit(1);
  }
  if (!Number.isFinite(days) || days <= 0) {
    console.error('错误：--days 必须为正数（授权时长，天）');
    process.exit(1);
  }
  if (!Number.isInteger(count) || count < 1) {
    console.error('错误：--count 必须为正整数（本次签发数量）');
    process.exit(1);
  }
  return { accounts, days, count };
}

function cmdKeygen(args) {
  const outDir = argValue(args, '--out-dir', DEFAULT_DIR);
  fs.mkdirSync(outDir, { recursive: true });
  const privPath = path.join(outDir, 'private.pem');
  if (fs.existsSync(privPath) && !args.includes('--force')) {
    console.error(`错误：${privPath} 已存在。重跑 keygen 会覆盖旧私钥，导致旧私钥签发的全部授权码作废！`);
    console.error('确认覆盖请加 --force。');
    process.exit(1);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPath = path.join(outDir, 'public.pem');
  fs.writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }));
  console.log(`私钥已写入：${privPath}（0600，务必本机保管，勿入库勿进 CI）`);
  console.log(`公钥已写入：${pubPath}`);
  console.log('\n—— 请将以下内容粘贴到 lib/license-public-key.js 的 publicKeyPem ——\n');
  console.log(publicKey.export({ type: 'spki', format: 'pem' }).trim());
}

function keyPathFromArgs(args) {
  const k = argValue(args, '--key', null);
  const p = k || PRIVATE_KEY_PATH;
  if (!fs.existsSync(p)) {
    console.error(`错误：签发私钥不存在（${p}）。先运行 keygen 生成并妥善保管，或用 --key 指定私钥路径。`);
    process.exit(1);
  }
  return p;
}

function fingerprintPem(pem) {
  const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

// 发行 checklist：内置公钥（客户端验签锚点）必须与当前签发私钥成对，否则全量码验不过
function cmdCheckReleaseKey(args) {
  const privPath = keyPathFromArgs(args);
  const privPem = fs.readFileSync(privPath, 'utf8');
  const require = createRequire(import.meta.url);
  const pub = require('../lib/license-public-key.js').publicKeyPem;
  const fpBuiltIn = fingerprintPem(pub);
  const fpSigning = fingerprintPem(privPem);
  console.log(`内置公钥指纹 (lib/license-public-key.js): ${fpBuiltIn}`);
  console.log(`签发私钥指纹 (${privPath}): ${fpSigning}`);
  if (fpBuiltIn === fpSigning) {
    console.log('✅ 一致：内置公钥与签发私钥成对，可发行。');
  } else {
    console.error('❌ 不一致：客户端内置公钥与签发私钥不成对——正式发行前必须替换 lib/license-public-key.js！');
    process.exit(1);
  }
}

function cmdIssue(args) {
  const { accounts, days, count } = parseIssueArgs(args);
  const privateKeyPem = fs.readFileSync(keyPathFromArgs(args), 'utf8');
  const issuedAt = Date.now();

  const records = [];
  for (let i = 0; i < count; i++) {
    const codeId = 'lic_' + crypto.randomBytes(6).toString('hex');
    const payload = { codeId, maxAccounts: accounts, durationDays: days, issuedAt };
    const code = license.encodeLicenseCode(payload, privateKeyPem);
    records.push({ codeId, maxAccounts: accounts, durationDays: days, issuedAt, code });
  }

  fs.mkdirSync(DEFAULT_DIR, { recursive: true });
  for (const r of records) {
    fs.appendFileSync(LEDGER_PATH, JSON.stringify(r) + '\n', 'utf8');
  }

  console.log(`已签发 ${records.length} 个授权码（台账：${LEDGER_PATH}）\n`);
  for (const r of records) {
    console.log(`codeId: ${r.codeId}  账号额度: ${r.maxAccounts}  时长: ${r.durationDays} 天`);
    console.log(`授权码: ${r.code}\n`);
  }
}

function cmdList(args) {
  const limit = Number(argValue(args, '--limit', '50'));
  if (!fs.existsSync(LEDGER_PATH)) {
    console.log('台账为空（尚未签发）。');
    return;
  }
  const lines = fs.readFileSync(LEDGER_PATH, 'utf8').trim().split('\n').slice(-limit);
  for (const line of lines.reverse()) {
    try {
      const r = JSON.parse(line);
      console.log(`${r.issuedAt}  ${r.codeId}  额度=${r.maxAccounts}  时长=${r.durationDays}天  ${r.code.slice(0, 20)}…`);
    } catch (e) { /* 跳过坏行 */ }
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'keygen') cmdKeygen(rest);
else if (cmd === 'issue') cmdIssue(rest);
else if (cmd === 'list') cmdList(rest);
else if (cmd === 'check-release-key') cmdCheckReleaseKey(rest);
else {
  console.error('用法：node scripts/license-gen.mjs <keygen|issue|list|check-release-key> [参数]');
  console.error('  keygen [--out-dir <dir>] [--force]           生成密钥对（覆盖需 --force）');
  console.error('  issue --accounts N --days D [--count M] [--key <pemPath>]  签发授权码（落台账）');
  console.error('  list [--limit N]                             查看签发台账');
  console.error('  check-release-key [--key <pemPath>]          发行前核对内置公钥与签发私钥指纹');
  process.exit(1);
}
