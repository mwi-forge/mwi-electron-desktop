// scripts/apply-fuses.mjs - electron-builder afterPack 钩子：翻转 Electron Fuses（Issue#23 防破解五层之第②层）
// 效果（打包产物级，与源码无关）：
//   RunAsNode=false            防 ELECTRON_RUN_AS_NODE 绕过 asar 完整性
//   EnableNodeCliInspectArguments=false  防 --inspect 调试主进程
//   EnableNodeOptionsEnvironmentVariable=false 防 NODE_OPTIONS 注入
//   OnlyLoadAppFromAsar=true   只允许从 asar 加载应用（防解包目录替换）
//   EnableEmbeddedAsarIntegrityValidation=true  asar 完整性校验（macOS/Windows，篡改即拒绝启动）
//   EnableCookieEncryption=true 持久化 cookie 加密
// 依赖：@electron/fuses（devDependency）；本地验证：node scripts/apply-fuses.mjs --check <二进制路径>
import { flipFuses, FuseV1Options, FuseVersion, isFuseV1Enabled } from '@electron/fuses';
import path from 'node:path';

const FUSE_CONFIG = {
  version: FuseVersion.v1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
};

function electronBinaryPath(appOutDir, platform, productFilename) {
  if (platform === 'win32') return path.join(appOutDir, `${productFilename}.exe`);
  if (platform === 'darwin') return path.join(appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', productFilename);
  return path.join(appOutDir, productFilename);
}

// electron-builder afterPack 钩子入口
export default async function afterPack(context) {
  const bin = electronBinaryPath(context.appOutDir, context.electronPlatformName, context.packager.appInfo.productFilename);
  await flipFuses(bin, FUSE_CONFIG);
  console.log(`[fuses] applied to ${bin}`);
}

// CLI 自检：node scripts/apply-fuses.mjs --check <二进制路径>
if (process.argv[2] === '--check' && process.argv[3]) {
  const res = await isFuseV1Enabled(process.argv[3], {
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.all ? 0 : 1);
}
