// tests/verify-assistant-overlay-toggle-gui.js - GUI 端到端验证助手悬浮窗启动开关（Issue#37）
// 流程：临时 userData（MWI_USER_DATA_DIR 隔离，不触碰真实账号数据）→ spawn electron + CDP 9222
//   场景 A：默认态（无配置）启动 → targets 无 assistant-overlay.html（默认不启动）+ 设置页开关未勾选
//   场景 B：window.api.overlay.setEnabled(true) → 重启 → targets 出现 assistant-overlay.html（开关生效）
//   场景 C：setEnabled(false) → 重启 → targets 再次无 assistant-overlay.html
// 截图存 tests/screenshots/issue-37/（.gitignore 已排除），供 issue/PR 双侧留痕上传。
// 运行：node tests/verify-assistant-overlay-toggle-gui.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const puppeteer = require('puppeteer-core');

const CWD = process.cwd();
const ELECTRON_BIN = path.join(CWD, 'node_modules', '.bin', 'electron');
const SHOT_DIR = path.join(CWD, 'tests', 'screenshots', 'issue-37');
const CDP_PORT = 9222;

fs.mkdirSync(SHOT_DIR, { recursive: true });

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mwi-overlay-verify-'));
fs.mkdirSync(path.join(userDataDir, 'logs'), { recursive: true });

let electronProc = null;
function startElectron() {
  return new Promise(function (resolve, reject) {
    electronProc = spawn(
      ELECTRON_BIN,
      ['--remote-debugging-port=' + CDP_PORT, '--remote-debugging-address=127.0.0.1', '.'],
      {
        cwd: CWD,
        env: Object.assign({}, process.env, {
          MWI_USER_DATA_DIR: userDataDir,
          ELECTRON_ENABLE_REMOTE_DEBUGGING: '1',
        }),
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    const tryConnect = function (n) {
      if (n > 60) return reject(new Error('electron CDP start timeout'));
      const req = http.get('http://127.0.0.1:' + CDP_PORT + '/json/version', function (res) {
        res.resume();
        resolve();
      });
      req.on('error', function () { setTimeout(function () { tryConnect(n + 1); }, 500); });
      req.setTimeout(2000, function () { req.destroy(); setTimeout(function () { tryConnect(n + 1); }, 500); });
    };
    setTimeout(function () { tryConnect(1); }, 1000);
  });
}

function stopElectron() {
  return new Promise(function (resolve) {
    if (!electronProc) return resolve();
    try { electronProc.kill('SIGTERM'); } catch (e) {}
    setTimeout(function () {
      try { electronProc.kill('SIGKILL'); } catch (e) {}
      setTimeout(resolve, 1500);
    }, 1500);
  });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function connectPage() {
  const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:' + CDP_PORT, defaultViewport: null });
  const pages = await browser.pages();
  const page = pages.find(function (p) { return p.url().includes('index.html'); }) || pages[0];
  return { browser: browser, page: page };
}

// 轮询 CDP targets：assistant-overlay.html 是否出现（悬浮窗是否启动的硬判据）
async function waitForOverlay(expect, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  while (Date.now() < deadline) {
    const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:' + CDP_PORT, defaultViewport: null });
    const found = browser.targets().some(function (t) { return t.url().indexOf('assistant-overlay.html') >= 0; });
    browser.disconnect();
    if (found === expect) return true;
    await sleep(500);
  }
  return false;
}

async function screenshot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  console.log('   [shot] ' + file);
}

function check(label, ok) {
  console.log((ok ? '   PASS: ' : '   FAIL: ') + label);
  if (!ok) process.exitCode = 1;
  return ok;
}

(async function () {
  try {
    // === 场景 A：默认态（无配置）启动 → 不出现悬浮窗 ===
    console.log('场景 A：默认态（无配置）启动');
    await startElectron();
    await sleep(2500);
    const a = await connectPage();
    if (!check('A1 默认启动 targets 无 assistant-overlay.html（不启动）', await waitForOverlay(false, 5000))) {
      await screenshot(a.page, 'a1-fail-main.png');
      await a.browser.disconnect();
      await stopElectron();
      process.exitCode = 1;
      return;  // 正常返回走 finally：清理临时 userData（评审 P2：不得硬 exit 绕过清理）
    }
    const enabledDefault = await a.page.evaluate(function () { return window.api.overlay.getEnabled(); });
    check('A2 window.api.overlay.getEnabled() = false（IPC 白名单链路）', enabledDefault === false);
    await a.page.click('#btn-settings');
    await sleep(800);
    const cbChecked = await a.page.evaluate(function () {
      var el = document.getElementById('settings-assistant-enabled');
      return el ? el.checked : null;
    });
    check('A3 设置页开关渲染且未勾选', cbChecked === false);
    await screenshot(a.page, 'a3-settings-default-off.png');
    await a.browser.disconnect();
    await stopElectron();

    // === 场景 B：打开开关 → 重启 → 悬浮窗出现 ===
    console.log('场景 B：setEnabled(true) → 重启生效');
    await startElectron();
    await sleep(2500);
    const b = await connectPage();
    const setR = await b.page.evaluate(function () { return window.api.overlay.setEnabled(true); });
    check('B1 setEnabled(true) 回读 { ok:true, enabled:true }', !!(setR && setR.ok === true && setR.enabled === true));
    await b.browser.disconnect();
    await stopElectron();

    await startElectron();
    await sleep(2500);
    const b2 = await connectPage();
    check('B2 重启后 targets 出现 assistant-overlay.html（悬浮窗启动）', await waitForOverlay(true, 10000));
    // 悬浮窗独立页面截图（透明窗，反映右下角悬浮块形态）
    const bpages = await b2.browser.pages();
    const overlayPage = bpages.find(function (p) { return p.url().indexOf('assistant-overlay.html') >= 0; });
    if (overlayPage) await screenshot(overlayPage, 'b2-overlay-window.png');
    await b2.page.click('#btn-settings');
    await sleep(800);
    const cbCheckedOn = await b2.page.evaluate(function () {
      var el = document.getElementById('settings-assistant-enabled');
      return el ? el.checked : null;
    });
    check('B3 设置页开关回显勾选（持久化）', cbCheckedOn === true);
    await screenshot(b2.page, 'b3-settings-on.png');

    // === 场景 C：关闭开关 → 重启 → 悬浮窗消失 ===
    console.log('场景 C：setEnabled(false) → 重启生效');
    await b2.page.evaluate(function () { return window.api.overlay.setEnabled(false); });
    await b2.browser.disconnect();
    await stopElectron();

    await startElectron();
    await sleep(2500);
    const c = await connectPage();
    check('C1 重启后 targets 无 assistant-overlay.html（关闭生效）', await waitForOverlay(false, 5000));
    await screenshot(c.page, 'c1-main-overlay-off.png');
    await c.browser.disconnect();
    await stopElectron();

    console.log(process.exitCode ? '结果：存在失败项' : '结果：全部通过');
  } catch (e) {
    console.log('FAIL: ' + (e && e.message));
    process.exitCode = 1;
    await stopElectron();
  } finally {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (e) {}
  }
})();
