#!/usr/bin/env node
/**
 * MWI Multi-Account Manager - 应用图标资源生成器
 *
 * 目的：从单一源图 resources/logo.png 生成 electron-builder 需要的
 *       build/icon.ico（Windows）、build/icon.png（Linux/通用）和
 *       build/icon.icns（macOS，darwin 下 sips+iconutil 生成，Issue#39：
 *       不再依赖手动跑 build-brand-assets.py，杜绝打包 fallback 到
 *       Electron 默认图标）。
 *
 * 设计要点：
 *   - 纯 Node 实现，零 npm 依赖（避免 sharp/png-to-ico 等 native 包）
 *   - PNG-in-ICO（Vista+ 格式）：把 1024x1024 PNG 直接作为单一 ICONDIRENTRY
 *     嵌入 ICO，width/height 字段填 0 表示"读取 PNG header 实际尺寸"。
 *     Windows 7/8/10/11 都支持，缩放交给 GDI+，任务栏 16/32/48 渲染清晰。
 *   - 幂等：build/ 已存在且比 logo.png 新则跳过（加速 dev 启动）
 *
 * 调用方式：
 *   - node scripts/build-icon-assets.mjs        （npm start 前自动跑）
 *   - npm run build:icons                       （手动触发）
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const LOGO_SRC = path.join(ROOT, 'resources', 'logo.png');
const BUILD_DIR = path.join(ROOT, 'build');
const ICO_OUT = path.join(BUILD_DIR, 'icon.ico');
// Issue（CNB tag_push 发版线首跑）：electron-builder Linux/AppImage 只认 png/icns/svg
// （默认约定 build/icon.png），不支持 .ico——云端构建因 fallback 到 icon.ico 失败
// （Unsupported input format ".ico"）。logo.png 为 1024x1024，直拷为 icon.png，
// electron-builder 自动缩放各尺寸。Windows 线不受影响（仍用 icon.ico）。
const PNG_OUT = path.join(BUILD_DIR, 'icon.png');
// Issue#39：macOS ICNS 也走本脚本自动生成。iconset 中间目录沿用 build/mwi.iconset
// （iconutil 要求目录名以 .iconset 结尾）；产物 build/icon.icns 由 package.json
// build.mac.icon 显式引用，杜绝 electron-builder fallback 到 Electron 默认图标。
const ICNS_OUT = path.join(BUILD_DIR, 'icon.icns');
const ICONSET_DIR = path.join(BUILD_DIR, 'mwi.iconset');

// Apple iconset 标准命名 → sips -z 缩放目标（@2x 为 1x 的两倍，共 10 个）
export const ICONSET_SIZES = [
  { file: 'icon_16x16.png', size: 16 },
  { file: 'icon_16x16@2x.png', size: 32 },
  { file: 'icon_32x32.png', size: 32 },
  { file: 'icon_32x32@2x.png', size: 64 },
  { file: 'icon_128x128.png', size: 128 },
  { file: 'icon_128x128@2x.png', size: 256 },
  { file: 'icon_256x256.png', size: 256 },
  { file: 'icon_256x256@2x.png', size: 512 },
  { file: 'icon_512x512.png', size: 512 },
  { file: 'icon_512x512@2x.png', size: 1024 },
];

/**
 * 解析 ICNS 字节流框架（不校验 chunk 内部 PNG 合法性）
 * 返回 { total, chunks: [{ type, size }] }；坏 magic / chunk 越界抛错。
 * 供单测与打包产物 e2e 断言复用（跨平台纯函数）。
 */
export function parseIcns(buf) {
  if (buf.length < 8 || buf.toString('ascii', 0, 4) !== 'icns') {
    throw new Error('not an ICNS: bad magic');
  }
  const total = buf.readUInt32BE(4);
  if (total < 8 || total > buf.length) {
    throw new Error('not an ICNS: bad total size');
  }
  const chunks = [];
  let off = 8;
  while (off + 8 <= total) {
    const type = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    if (size < 8 || off + size > total) {
      throw new Error('bad chunk at offset ' + off);
    }
    chunks.push({ type, size });
    off += size;
  }
  return { total, chunks };
}

/**
 * darwin 下从 logo.png 生成 build/icon.icns：
 *   清空 iconset 目录 → sips 逐尺寸缩放 → iconutil 打包为 icns
 * macOS 系统自带 sips/iconutil，零 npm 依赖；任一步失败即抛错（早炸早暴露）。
 */
function buildIcnsOnDarwin() {
  fs.rmSync(ICONSET_DIR, { recursive: true, force: true });
  fs.mkdirSync(ICONSET_DIR, { recursive: true });
  for (const { file, size } of ICONSET_SIZES) {
    execFileSync('sips', ['-z', String(size), String(size), LOGO_SRC, '--out', path.join(ICONSET_DIR, file)], { stdio: 'pipe' });
  }
  execFileSync('iconutil', ['-c', 'icns', ICONSET_DIR, '-o', ICNS_OUT], { stdio: 'pipe' });
}

/**
 * 构造 Windows ICO 字节流（PNG-in-ICO 格式，单尺寸 1024x1024）
 *
 * 结构：
 *   ICONDIR (6 bytes)
 *     uint16 reserved = 0
 *     uint16 type     = 1  (ICO)
 *     uint16 count    = 1
 *   ICONDIRENTRY (16 bytes)
 *     uint8  width    = 0  (PNG-in-ICO: 0 means "actual size from PNG header")
 *     uint8  height   = 0
 *     uint8  colors   = 0
 *     uint8  reserved = 0
 *     uint16 planes   = 1
 *     uint16 bitCount = 32
 *     uint32 bytesInRes = <png.length>
 *     uint32 imageOffset = 6 + 16 = 22
 *   <PNG bytes>
 */
function buildIcoFromPng(pngBuffer) {
  const HEADER_SIZE = 6;
  const ENTRY_SIZE = 16;
  const IMAGE_OFFSET = HEADER_SIZE + ENTRY_SIZE;

  const dir = Buffer.alloc(HEADER_SIZE);
  dir.writeUInt16LE(0, 0);                 // reserved
  dir.writeUInt16LE(1, 2);                 // type = ICO
  dir.writeUInt16LE(1, 4);                 // count = 1

  const entry = Buffer.alloc(ENTRY_SIZE);
  entry.writeUInt8(0, 0);                  // width  = 0 → actual
  entry.writeUInt8(0, 1);                  // height = 0 → actual
  entry.writeUInt8(0, 2);                  // colors = 0
  entry.writeUInt8(0, 3);                  // reserved
  entry.writeUInt16LE(1, 4);               // planes
  entry.writeUInt16LE(32, 6);              // bitCount
  entry.writeUInt32LE(pngBuffer.length, 8);// bytesInRes
  entry.writeUInt32LE(IMAGE_OFFSET, 12);    // imageOffset

  return Buffer.concat([dir, entry, pngBuffer]);
}

function ensureBuildDir() {
  if (!fs.existsSync(BUILD_DIR)) {
    fs.mkdirSync(BUILD_DIR, { recursive: true });
  }
}

function shouldRegenerate() {
  // 缺失或源图比产物新 → 重新生成（任一产物缺失/过期都重生成）
  // Issue#39：darwin 下 icon.icns 也纳入幂等判定（仅 darwin 生成，其他平台不要求存在）
  const srcMtime = fs.statSync(LOGO_SRC).mtimeMs;
  const outs = [ICO_OUT, PNG_OUT];
  if (process.platform === 'darwin') outs.push(ICNS_OUT);
  if (outs.some((f) => !fs.existsSync(f))) return true;
  return srcMtime > Math.min(...outs.map((f) => fs.statSync(f).mtimeMs));
}

async function main() {
  if (!fs.existsSync(LOGO_SRC)) {
    console.error('[build-icon-assets] FAIL: 源图不存在 ' + LOGO_SRC);
    process.exit(1);
  }

  ensureBuildDir();

  if (shouldRegenerate()) {
    const png = fs.readFileSync(LOGO_SRC);
    const ico = buildIcoFromPng(png);
    fs.writeFileSync(ICO_OUT, ico);
    fs.writeFileSync(PNG_OUT, png); // electron-builder Linux/通用图标（1024x1024 直用，自动缩放）

    console.log('[build-icon-assets] 生成 ' + path.relative(ROOT, ICO_OUT) + ' + ' + path.relative(ROOT, PNG_OUT));
    console.log('  源图:  ' + path.relative(ROOT, LOGO_SRC) + ' (' + png.length + ' bytes)');
    console.log('  产物:  icon.ico (' + ico.length + ' bytes, PNG-in-ICO Vista+) + icon.png (1024x1024)');

    if (process.platform === 'darwin') {
      buildIcnsOnDarwin();
      const icnsLen = fs.statSync(ICNS_OUT).size;
      const { chunks } = parseIcns(fs.readFileSync(ICNS_OUT));
      console.log('  +     icon.icns (' + icnsLen + ' bytes, ' + chunks.length + ' chunks, sips+iconutil)');
    }
  } else {
    console.log('[build-icon-assets] 跳过（图标产物均已存在且比 logo.png 新）');
  }

  // tokens 同步无条件执行：icon 幂等跳过不代表 tokens.css 已与 layout-metrics 一致
  await import('./layout-tokens.mjs');
}

// 测试钩子：单测 import 本模块时跳过 main() 执行（沿用 MWI_SELFTEST_* 环境变量钩子惯例）
if (process.env.MWI_ICON_ASSETS_NO_MAIN !== '1') {
  main();
}

