# MWI Multi-Account Manager · 品牌资产

本目录存放应用图标、品牌 LOGO 及生成脚本。应用图标产物由 `scripts/build-icon-assets.mjs` 从 `resources/logo.png` 自动生成（Issue#39 起，挂 npm script 链幂等执行）；品牌 LOGO 仍由 `scripts/build-brand-assets.py`（legacy，需手动跑）生成。

## 源图

- `resources/logo.png`（1024x1024 PNG RGBA，应用图标单一源图）

## 应用图标

`build/` 目录由 `scripts/build-icon-assets.mjs` 写入：

| 文件 | 生成方式 | 平台 |
|------|------|------|
| `build/icon.icns` | darwin 下 sips 十尺寸缩放 + iconutil 打包 | macOS / electron-builder mac target（`build.mac.icon` 显式引用） |
| `build/icon.ico` | PNG-in-ICO（1024 直嵌） | Windows / electron-builder win target |
| `build/icon.png` | logo.png 直拷（electron-builder 自动缩放） | Linux / 通用 |
| `build/mwi.iconset/` | icns 中间产物（10 个 PNG，不进 asar） | 重新生成 `icon.icns` |

`package.json` 的 `build.directories.buildResources` 指向 `build/`，`build.mac.icon` 显式指向 `build/icon.icns`（缺失时 electron-builder 会静默 fallback 到 Electron 默认图标——脚本链保证先生成）。

## 品牌 LOGO

-| `logo-horizontal-240.png` | 横排 LOGO（紧凑） | 小尺寸场景 |
-| `logo-horizontal-512.png` | 横排 LOGO（标准） | 官网/文档/卡片 |
-| `logo-horizontal-1024.png` | 横排 LOGO（高分辨率） | 高分屏/印刷 |
-| `logo-stacked-256.png` | 竖排 LOGO（紧凑） | favicon/移动端 |
-| `logo-stacked-512.png` | 竖排 LOGO（标准） | 应用 About 面板/启动屏 |
-| `logo-stacked-1024.png` | 竖排 LOGO（高分辨率） | 高分屏/印刷 |

配色（与 `src/css/tokens.css` 对齐）：

- 背景 `--mwi-bg-base` #141417
- 强调 `--mwi-accent` #7B9EFF（主蓝光晕）
- 文字 `--mwi-text-primary` #F1F2F6 / `--mwi-text-secondary` #A7A8B3
- 字体：英文 HelveticaNeue，中文 Hiragino Sans GB（macOS 系统字体）

## 重新生成

```bash
# 应用图标（ico/png/icns）：npm script 链前置自动跑，也可手动触发（幂等）
npm run build:icons

# 品牌 LOGO（brand/ 下横排/竖排）：legacy 手动流程，仅 LOGO 需要更新时使用
# 1. 把新源图放到 .tmp-cow-face-source.png（任意 512x512+ PNG）
cp /path/to/new-source.png .tmp-cow-face-source.png
# 2. 跑生成脚本
python3 scripts/build-brand-assets.py
```

`build-icon-assets.mjs` 会写入（Issue#39 起）：

- `build/mwi.iconset/`（10 个 PNG，sips 缩放）
- `build/icon.icns`（iconutil 打包，10 个尺寸 16/32/64/128/256/512/1024 及 @2x）
- `build/icon.ico`（PNG-in-ICO，1024 直嵌）
- `build/icon.png`（logo.png 直拷）

legacy 的 `build-brand-assets.py` 额外写 `brand/logo-*` 系列；其 `build/icons/`（Linux 多尺寸）已不再产出，Linux 由 electron-builder 按 `build/icon.png` 自动缩放。

## 注意

- macOS Big Sur+ 自动给 PNG 应用图标加圆角；脚本输出保留透明背景，不预加圆角
- Windows ICO 用 PNG-in-ICO 格式（Vista+ 全支持），不是 BMP
- Linux 不需要 `.ico` / `.icns`，electron-builder 按 `build/icon.png` 自动缩放
- 配色严格遵循 `src/css/tokens.css`；改主题色需同步改 `build-brand-assets.py` 的 `COLOR_*` 常量