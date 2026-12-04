// src/js/license-ui.js - 授权机制 UI（Issue#23）
// 职责：statusbar 授权徽标 / 设置页「授权管理」区块 / 锁定态全屏遮罩（到期/超限/时钟异常/吊销）
// 错误契约：主进程闸门 throw 的 message 前缀 = 错误码（E_LICENSE_LIMIT / E_CLOCK_TAMPERED / …），
// 激活链路返回 { ok:false, error }；两者统一经 errText() 映射为友好文案。
// 渲染层零框架（与仓内 settings-tab / statusbar 同风格：el() helper + 原生 DOM）。

const LOCKED_STATES = ['trial_expired', 'licensed_expired', 'revoked', 'clock_tampered'];

const ERR_TEXT = {
  E_LICENSE_FORMAT: '授权码格式不正确',
  E_LICENSE_SIGNATURE: '授权码校验失败',
  E_LICENSE_PAYLOAD: '授权码内容异常',
  E_LICENSE_INVALID: '授权码无效或已绑定其他设备',
  E_LICENSE_LIMIT: '账号数量已达授权上限',
  E_CLOCK_TAMPERED: '检测到系统时间异常，已锁定。请校正系统时间后重试',
  E_PROXY_DOWN: '代理未就绪：请先在软件内配置代理并确保节点可用，再进行激活',
  E_SERVER: '激活服务暂不可用，请稍后重试',
};

let currentState = null;
let lockEl = null;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

// IPC 错误（Error.message 前缀=错误码）或运行时返回对象 → 友好文案
// 导出供 panel/sidebar 启动链路复用（闸门拒绝的展示收敛到一处）
export function errText(errOrObj) {
  if (!errOrObj) return ERR_TEXT.E_SERVER;
  if (typeof errOrObj === 'object' && errOrObj.error && ERR_TEXT[errOrObj.error]) return ERR_TEXT[errOrObj.error];
  const msg = typeof errOrObj === 'string' ? errOrObj : (errOrObj.message || '');
  const code = String(msg).split(':')[0];
  if (ERR_TEXT[code]) return ERR_TEXT[code];
  console.warn('[license] 未映射错误透传掩蔽:', msg); // 未知码兜底通用文案，原始信息走日志不走 UI
  return '操作失败，请重试；若持续出现请查看诊断日志';
}

function stateLabel(s) {
  switch (s.state) {
    case 'licensed': return s.lifetime ? `已授权（永久） · ${s.maxAccounts} 账号` : `已授权 · ${s.maxAccounts} 账号 · 剩余 ${s.daysLeft} 天`;
    case 'trial_active': return `试用中 · 1 账号 · 剩余 ${s.daysLeft} 天`;
    case 'trial_expired': return '试用期已结束';
    case 'licensed_expired': return '授权已过期';
    case 'revoked': return '授权已被吊销';
    case 'clock_tampered': return '系统时间异常，已锁定';
    default: return s.state;
  }
}

function isLocked(s) {
  return LOCKED_STATES.indexOf(s.state) !== -1;
}

// === statusbar 授权徽标（append 到 #statusbar，独立节点不干扰既有 item）===
function renderBadge(s) {
  let badge = document.getElementById('stat-license');
  if (!badge) {
    const bar = document.getElementById('statusbar');
    if (!bar) return;
    const sep = el('span', 'statusbar__sep', '·');
    sep.id = 'stat-license-sep';
    badge = el('span', 'statusbar__item statusbar__license', '');
    badge.id = 'stat-license';
    bar.appendChild(sep);
    bar.appendChild(badge);
  }
  const locked = isLocked(s);
  badge.textContent = (locked ? '⚠ ' : '') + stateLabel(s);
  badge.title = locked ? '授权异常：请在设置中激活授权码' : '授权状态';
}

// === 锁定遮罩（到期/超限/时钟异常时全屏接管；激活成功或恢复有效态后移除）===
function showLockOverlay(s) {
  if (lockEl) return; // 已在锁定态
  lockEl = el('div', 'license-lock');
  lockEl.id = 'license-lock';

  const card = el('div', 'license-lock__card');
  card.appendChild(el('div', 'license-lock__title', 'MWI 需要授权'));
  card.appendChild(el('div', 'license-lock__reason', stateLabel(s)));

  const input = el('input', 'license-lock__input');
  input.type = 'text';
  input.placeholder = '粘贴授权码（XXXXX-XXXXX-…）';
  input.autocomplete = 'off';
  card.appendChild(input);

  const msg = el('div', 'license-lock__msg', '');
  const btn = el('button', 'license-lock__btn', '激活');
  btn.type = 'button';
  btn.addEventListener('click', async function () {
    msg.textContent = '激活中…';
    btn.disabled = true;
    try {
      const r = await window.api.license.activate(input.value);
      // 解锁双条件（评审 P1-1）：r.ok 且落盘后状态不在锁定集——时钟回拨期间激活会落盘成功
      // 但 computeState 仍判 clock_tampered，此时保留锁屏并引导校时，避免「解锁却点不动」错位
      if (r && r.ok && r.state && !isLocked(r.state)) {
        currentState = r.state;
        renderBadge(currentState);
        hideLockOverlay();
        return;
      }
      if (r && r.ok && r.state && isLocked(r.state)) {
        currentState = r.state;
        renderBadge(currentState);
        msg.textContent = currentState.state === 'clock_tampered'
          ? '授权已写入，但系统时间仍异常：请校正系统时间后重启应用'
          : '授权已写入，当前状态：' + stateLabel(currentState);
        return;
      }
      msg.textContent = errText(r);
    } catch (e) {
      msg.textContent = errText(e);
    }
    btn.disabled = false;
  });
  card.appendChild(btn);
  card.appendChild(msg);

  // 本机 deviceId（服务端一码一机绑定标识；用户报障换绑时必需，可复制）
  window.api.license.getDeviceId().then(function (id) {
    if (!id || !lockEl || lockEl.parentNode !== document.body) return;
    const devLine = el('div', 'license-lock__hint', '本机设备标识：' + id);
    devLine.style.userSelect = 'text';
    card.appendChild(devLine);
  }).catch(function () {});

  // 代理前置提示（激活失败常见原因，v1.1 激活强制走软件内代理）
  card.appendChild(el('div', 'license-lock__hint', '激活与校验将通过软件内已配置的代理出口进行，请确保代理可用。'));

  lockEl.appendChild(card);
  document.body.appendChild(lockEl);
  input.focus();
}

function hideLockOverlay() {
  if (lockEl && lockEl.parentNode) lockEl.parentNode.removeChild(lockEl);
  lockEl = null;
}

// === 启动初始化（app.js 调用）：拉状态 → 徽标 → 锁定判定 ===
export function initLicenseUI() {
  if (!window.api || !window.api.license) return Promise.resolve(null);
  return window.api.license.getState().then(function (s) {
    currentState = s;
    renderBadge(s);
    if (isLocked(s)) showLockOverlay(s);
    return s;
  }).catch(function () {
    return null; // 状态拉取失败不阻塞主流程（闸门在主进程，渲染层只是展示）
  });
}

// === 设置页「授权管理」区块（settings-tab buildForm 挂载）===
export function buildLicenseFieldset() {
  const fs = document.createElement('fieldset');
  fs.appendChild(el('legend', null, '授权管理'));

  const statusLine = el('div', 'settings-tab__hint', currentState ? stateLabel(currentState) : '读取中…');
  fs.appendChild(statusLine);

  const row = el('div', 'license-ui__row');
  const input = el('input', 'license-ui__input');
  input.type = 'text';
  input.placeholder = '授权码';
  input.autocomplete = 'off';
  const btn = el('button', 'modal__btn modal__btn--primary', '激活');
  btn.type = 'button';
  const msg = el('div', 'settings-tab__hint', '');

  btn.addEventListener('click', async function () {
    msg.textContent = '激活中…';
    btn.disabled = true;
    try {
      const r = await window.api.license.activate(input.value);
      // 解锁双条件同锁屏（评审 P1-1）：ok 且落盘态不锁定才视为激活完成
      if (r && r.ok && r.state && !isLocked(r.state)) {
        currentState = r.state;
        statusLine.textContent = stateLabel(currentState);
        renderBadge(currentState);
        msg.textContent = '激活成功';
        input.value = '';
        if (lockEl) hideLockOverlay();
      } else if (r && r.ok && r.state && isLocked(r.state)) {
        currentState = r.state;
        statusLine.textContent = stateLabel(currentState);
        renderBadge(currentState);
        msg.textContent = '授权已写入，但当前状态异常：' + stateLabel(currentState);
      } else {
        msg.textContent = errText(r);
      }
    } catch (e) {
      msg.textContent = errText(e);
    }
    btn.disabled = false;
  });

  const unbindBtn = el('button', 'modal__btn', '解绑本机');
  unbindBtn.type = 'button';
  unbindBtn.title = '解绑后可在新设备激活（一码累计限 3 次）';
  unbindBtn.addEventListener('click', async function () {
    if (!confirm('确定解绑本机？解绑后当前设备将回到未授权状态（一码累计限 3 次）。')) return;
    msg.textContent = '解绑中…';
    unbindBtn.disabled = true;
    try {
      const r = await window.api.license.deactivate();
      if (r && r.ok) {
        currentState = r.state;
        statusLine.textContent = stateLabel(currentState);
        renderBadge(currentState);
        msg.textContent = '已解绑';
      } else {
        msg.textContent = errText(r);
      }
    } catch (e) {
      msg.textContent = errText(e);
    }
    unbindBtn.disabled = false;
  });

  row.appendChild(input);
  row.appendChild(btn);
  row.appendChild(unbindBtn);
  fs.appendChild(row);
  fs.appendChild(msg);
  return fs;
}
