// lib/user-agent.js - 订阅拉取 UA 常量（Issue#30，主进程共享单一事实源）
// 渲染层 src/js/subscription-tab.js 有独立副本（渲染进程 ESM 无 bundler 不跨目录 require 主进程模块），
// 两处值必须一致，改动时同步注释互指。
// 背景：机场对 flag=meta 端点按 UA 白名单下发配置；CFW 已停更且被主流机场拉黑
// （返回「不支持此客户端使用」占位假节点），默认换 mihomo 系（同 token 六组 curl 实测兼容面最广）。
const DEFAULT_UA = "mihomo/v1.19.0";
const LEGACY_DEFAULT_UA = "ClashForWindows/0.20.0";

module.exports = { DEFAULT_UA, LEGACY_DEFAULT_UA };
