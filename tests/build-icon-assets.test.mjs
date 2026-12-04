// tests/build-icon-assets.test.mjs - build-icon-assets.mjs 纯函数单测（Issue#39）
// 覆盖：parseIcns 结构解析（Issue#39 新增，供打包 e2e 断言产物 icns 复用）
//       ICONSET_SIZES 尺寸表完整性（Apple iconset 命名 1x/@2x 成对）
// 纯函数跨平台可跑，不依赖 darwin 专属的 sips/iconutil。
// 跑法：node --test tests/build-icon-assets.test.mjs

import { test } from 'node:test';
import assert from 'node:assert';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MODULE_URL = pathToFileURL(path.join(__dirname, '..', 'scripts', 'build-icon-assets.mjs')).href;

// 动态 import 整个模块会执行 main()（会写 build/ 产物）——单测不需要产物，
// 用 readFile + data URL 不行（import 仍会执行）；改为把可测纯函数拆出后
// 从源码正则提取的做法脆弱。这里直接 import 并让 main() 跑在临时 ROOT 下
// 不现实（ROOT 由 import.meta 定位）。所以采用与仓库既有测试一致的轻量路：
// import 模块前用 MWI_ICON_ASSETS_NO_MAIN=1 跳过 main() 执行（模块顶部识别）。
process.env.MWI_ICON_ASSETS_NO_MAIN = '1';
const mod = await import(MODULE_URL);

function makeMinimalIcns(chunks) {
  // 构造最小合法 ICNS 字节流：header(8) + 各 chunk（type 4 + length 4 + payload）
  const parts = [];
  let total = 8;
  for (const payload of chunks) {
    total += 8 + payload.length;
  }
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(total, 4);
  parts.push(header);
  for (const [i, payload] of chunks.entries()) {
    const entry = Buffer.alloc(8);
    entry.write(['ic07', 'ic08'][i] || 'ic09', 0, 'ascii');
    entry.writeUInt32BE(8 + payload.length, 4);
    parts.push(entry, payload);
  }
  return Buffer.concat(parts);
}

test('parseIcns 解析 header 与 chunk 框架', () => {
  const buf = makeMinimalIcns([Buffer.alloc(10), Buffer.alloc(20)]);
  const { total, chunks } = mod.parseIcns(buf);
  assert.strictEqual(total, 8 + (8 + 10) + (8 + 20));
  assert.strictEqual(chunks.length, 2);
  assert.strictEqual(chunks[0].type, 'ic07');
  assert.strictEqual(chunks[0].size, 18);
  assert.strictEqual(chunks[1].type, 'ic08');
  assert.strictEqual(chunks[1].size, 28);
});

test('parseIcns 空 chunk 列表返回空数组', () => {
  const { total, chunks } = mod.parseIcns(makeMinimalIcns([]));
  assert.strictEqual(total, 8);
  assert.deepStrictEqual(chunks, []);
});

test('parseIcns 坏 magic 抛错', () => {
  const buf = makeMinimalIcns([Buffer.alloc(4)]);
  buf.write('PNG ', 0, 'ascii');
  assert.throws(() => mod.parseIcns(buf), /bad magic/);
});

test('parseIcns chunk 越界抛错', () => {
  const buf = makeMinimalIcns([Buffer.alloc(10)]);
  // 把 chunk length 改成超出 total
  buf.writeUInt32BE(9999, 8 + 4);
  assert.throws(() => mod.parseIcns(buf), /bad chunk/);
});

test('parseIcns total 越界抛错（total 守卫分支锁定）', () => {
  const buf = makeMinimalIcns([Buffer.alloc(10)]);
  buf.writeUInt32BE(buf.length + 10, 4);
  assert.throws(() => mod.parseIcns(buf), /bad total size/);
  // total < 8 同样命中该守卫
  buf.writeUInt32BE(4, 4);
  assert.throws(() => mod.parseIcns(buf), /bad total size/);
});

test('parseIcns chunk size < 8 抛错（size 下界守卫锁定）', () => {
  const buf = makeMinimalIcns([Buffer.alloc(10)]);
  buf.writeUInt32BE(4, 8 + 4);
  assert.throws(() => mod.parseIcns(buf), /bad chunk/);
});

test('ICONSET_SIZES 覆盖 Apple iconset 全部 10 个标准文件且 1x/2x 尺寸成对', () => {
  const names = new Set(mod.ICONSET_SIZES.map((s) => s.file));
  const required = [
    'icon_16x16.png', 'icon_16x16@2x.png',
    'icon_32x32.png', 'icon_32x32@2x.png',
    'icon_128x128.png', 'icon_128x128@2x.png',
    'icon_256x256.png', 'icon_256x256@2x.png',
    'icon_512x512.png', 'icon_512x512@2x.png',
  ];
  for (const f of required) {
    assert.ok(names.has(f), '缺少 iconset 文件: ' + f);
  }
  assert.strictEqual(mod.ICONSET_SIZES.length, 10);
  // @2x 条目尺寸必须是对应 1x 的两倍
  const sizeOf = (f) => mod.ICONSET_SIZES.find((s) => s.file === f).size;
  for (const base of ['16x16', '32x32', '128x128', '256x256', '512x512']) {
    assert.strictEqual(sizeOf(`icon_${base}@2x.png`), sizeOf(`icon_${base}.png`) * 2, base + ' 的 @2x 尺寸不配对');
  }
});

test('ICONSET_SIZES 绝对值锚点（防整对平移回归，iconutil 不校验实际像素）', () => {
  const sizeOf = (f) => mod.ICONSET_SIZES.find((s) => s.file === f).size;
  assert.strictEqual(sizeOf('icon_16x16.png'), 16);
  assert.strictEqual(sizeOf('icon_32x32@2x.png'), 64);
  assert.strictEqual(sizeOf('icon_128x128@2x.png'), 256);
  assert.strictEqual(sizeOf('icon_512x512.png'), 512);
  assert.strictEqual(sizeOf('icon_512x512@2x.png'), 1024);
});
