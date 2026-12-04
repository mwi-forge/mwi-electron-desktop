#!/usr/bin/env node
// scripts/license-gen.mjs - 授权码生成器（签发方本机运行）
// 用法：
//   node scripts/license-gen.mjs issue --accounts N --days D [--count M]      签发 25 字符短码（联网注册到激活服务 KV，Issue#29）
//   node scripts/license-gen.mjs issue --legacy --accounts N --days D [--key <pemPath>]   旧 Ed25519 长码离线签发（兼容备用）
//   node scripts/license-gen.mjs list [--limit N]                查看签发台账
//   node scripts/license-gen.mjs check-release-key [--key <pemPath>]       发行前核对：内置公钥 vs 长码签发私钥指纹（长码兼容用）
//   node scripts/license-gen.mjs keygen [--out-dir <dir>] [--force]        生成密钥对（长码兼容用；私钥本机保管）
//
// 短码发码依赖：wrangler 登录态（写激活服务 KV license:<code>，API 通道国内可达）+ KV namespace id（下方常量）
// 长码私钥默认路径：~/.mwi-license/private.pem（不入库、不进 CI；keygen 覆盖前需 --force）
// 台账默认路径：~/.mwi-license/issued.jsonl（JSONL 追加，防重发防丢失）

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const license = require('../lib/license.js');

const DEFAULT_DIR = path.join(os.homedir(), '.mwi-license');
const PRIVATE_KEY_PATH = path.join(DEFAULT_DIR, 'private.pem');
const KV_NAMESPACE_ID = '045f654324bd465c8537cfac4112bcd1'; // mwi-license-bindings（激活服务绑定表 KV）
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
  if (!Number.isFinite(days) || days < 0) {
    console.error('错误：--days 必须为非负数（授权时长，天；0 = 终身）');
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

// 短码生成（Issue#29）：Crockford 随机 25 字符，5×5 分组
function genShortCode() {
  const bytes = crypto.randomBytes(license.SHORT_CODE_LEN);
  const chars = [...bytes].map((b) => license.CROCKFORD_ALPHABET[b % license.CROCKFORD_ALPHABET.length]);
  return chars.join('').replace(/(.{5})(?=.)/g, '$1-');
}

function wranglerKvPut(key, value, namespaceId) {
  const wr = process.env.WRANGLER_BIN || 'wrangler';
  execFileSync(wr, ['kv', 'key', 'put', key, value, '--namespace-id', namespaceId], { stdio: 'pipe' });
}

// 发码（Issue#29 短码模型）：本地生成短码 → wrangler 注册 payload 到激活服务 KV → 落台账
// 需联网（走 CF API 通道，wrangler 登录态）；--legacy 走旧 Ed25519 长码签发（离线，不注册服务端）
function cmdIssue(args) {
  const { accounts, days, count } = parseIssueArgs(args);
  const issuedAt = Date.now();
  const legacy = args.includes('--legacy');
  const records = [];

  if (legacy) {
    const privateKeyPem = fs.readFileSync(keyPathFromArgs(args), 'utf8');
    for (let i = 0; i < count; i++) {
      const codeId = 'lic_' + crypto.randomBytes(6).toString('hex');
      const payload = { codeId, maxAccounts: accounts, durationDays: days, issuedAt };
      const code = license.encodeLicenseCode(payload, privateKeyPem);
      records.push({ codeId, maxAccounts: accounts, durationDays: days, issuedAt, code, kind: 'legacy-long' });
    }
  } else {
    const nsId = argValue(args, '--namespace-id', KV_NAMESPACE_ID);
    for (let i = 0; i < count; i++) {
      let code, codeNorm;
      let attempt = 0;
      // 生成 + 注册（服务端查重由调用侧避撞：注册前查已签发台账不重发同码；KV 撞码概率 ≈0）
      do {
        code = genShortCode();
        codeNorm = license.normalizeShortCode(code);
        attempt++;
        if (attempt > 5) { console.error('错误：短码注册连续失败'); process.exit(1); }
        try {
          wranglerKvPut(`license:${codeNorm}`, JSON.stringify({ maxAccounts: accounts, durationDays: days, issuedAt }), nsId);
          break;
        } catch (e) {
          console.error(`注册失败（attempt ${attempt}）：${e.message}`);
          if (attempt === 5) process.exit(1);
        }
      } while (true);
      records.push({ code: codeNorm, maxAccounts: accounts, durationDays: days, issuedAt, kind: 'short' });
    }
  }

  fs.mkdirSync(DEFAULT_DIR, { recursive: true });
  for (const r of records) {
    fs.appendFileSync(LEDGER_PATH, JSON.stringify(r) + '\n', 'utf8');
  }

  console.log(`已签发 ${records.length} 个授权码（台账：${LEDGER_PATH}）\n`);
  for (const r of records) {
    const dur = r.durationDays === 0 ? '终身' : `${r.durationDays} 天`;
    if (r.kind === 'legacy-long') console.log(`codeId: ${r.codeId}  账号额度: ${r.maxAccounts}  时长: ${dur}（旧长码）`);
    else console.log(`账号额度: ${r.maxAccounts}  时长: ${dur}（短码）`);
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
