// src/js/subscription-tab.js - Clash 订阅管理 tab (Clash Verge integration)
// 依赖: window.api.subscriptions.* (preload)
// 导出 subscriptionsTab.open() / close() / refreshList() / showNodes()
import { i18n as defaultI18n } from './i18n.js';
import { mwiAlert as defaultAlert } from './modal.js';

let i18n = null;
let mwiAlert = null;

var mountId = 'canvas-subs-mount';
var opened = false;

// UA 预设（Issue#30）：机场按 UA 白名单下发配置，value 为订阅拉取请求的 User-Agent。
// 默认 mihomo 系（与主进程 lib/user-agent.js DEFAULT_UA 一致，两处互指防漂移），
// Clash for Windows 保留作老机场兼容项（存量迁移为一次性标记，显式选 CFW 不会被启动期回滚）。
var UA_PRESETS = [
  { value: 'mihomo/v1.19.0', label: 'mihomo (Clash Meta)' },
  { value: 'clash-verge/v2.0.0', label: 'Clash Verge' },
  { value: 'ClashForWindows/0.20.0', label: 'Clash for Windows' },
  { value: 'Stash/2.0 (Android)', label: 'Stash' },
];
var DEFAULT_UA = UA_PRESETS[0].value;
var lastList = []; // 最近一次渲染的订阅数据（编辑器预填用）

// i18n helper
function t(key, vars) {
  return (i18n && i18n.t) ? i18n.t(key, vars) : key;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function latencyLabel(lat) {
  if (!lat) return "<span class='subs__latency subs__latency--na'>—</span>";
  if (lat.status === 'timeout') return "<span class='subs__latency subs__latency--timeout'>" + t('subscription.tab.alert.timeout') + "</span>";
  if (lat.status === 'refused') return "<span class='subs__latency subs__latency--refused'>" + t('subscription.tab.alert.refused') + "</span>";
  if (lat.rtt === null) return "<span class='subs__latency subs__latency--na'>—</span>";
  var cls = lat.rtt < 200 ? 'ok' : (lat.rtt < 500 ? 'mid' : 'slow');
  return "<span class='subs__latency subs__latency--" + cls + "'>" + lat.rtt + 'ms</span>';
}

function buildUaOptions(currentUa) {
  var ua = currentUa || DEFAULT_UA;
  var known = UA_PRESETS.some(function (p) { return p.value === ua; });
  var opts = UA_PRESETS.map(function (p) {
    return "<option value='" + p.value + "'>" + esc(p.label) + '</option>';
  });
  // 订阅存了预设外的自定义 UA 时，补一个当前值项避免显示丢失
  if (!known) opts.unshift("<option value='" + esc(ua) + "'>" + esc(ua) + '</option>');
  return opts.join('');
}

function renderList(subs) {
  var host = document.getElementById('subs-list');
  if (!host) return;
  lastList = subs || [];
  if (!subs || subs.length === 0) {
    // 空状态：引导注册机场（推广链接点击走 subscriptions:openPromo，系统浏览器打开）
    host.innerHTML = "<div class='subs__empty'>" +
      t('subscription.tab.empty.no_subs_prefix') +
      "<a href='#' data-action='promo-link'>" + t('subscription.tab.empty.no_subs_link') + "</a>" +
      t('subscription.tab.empty.no_subs_suffix') + "</div>";
    return;
  }
  var html = subs.map(function (s) {
    var st = s.status || 'idle';
    var stLabel = st === 'ok' ? t('subscription.tab.status.ok') : (st === 'error' ? t('subscription.tab.status.error') : (st === 'fetching' ? t('subscription.tab.status.fetching') : t('subscription.tab.status.idle')));
    var lastFetched = s.lastFetchedAt ? new Date(s.lastFetchedAt).toLocaleString() : '—';
    return [
      "<div class='subs__card' data-sub-id='" + s.id + "'>",
        "<div class='subs__card-head'><span class='subs__card-title'>" + esc(s.name) + "</span><span class='subs__card-status subs__card-status--" + st + "'>" + stLabel + '</span></div>',
        "<div class='subs__card-meta'>" + esc(s.url) + '</div>',
        "<div class='subs__card-meta'>" + t('subscription.tab.card.last_fetched_prefix', { time: lastFetched, n: (s.nodeCount || 0) }) + '</div>',
        "<div class='subs__card-actions'>",
          "<button data-action='refresh' data-id='" + s.id + "'>" + t('subscription.tab.btn.refresh') + "</button>",
          "<button data-action='edit' data-id='" + s.id + "'>" + t('subscription.tab.btn.edit') + "</button>",
          "<button data-action='measure' data-id='" + s.id + "'>" + t('subscription.tab.btn.measure_all') + "</button>",
          "<button data-action='view-nodes' data-id='" + s.id + "'>" + t('subscription.tab.btn.view_nodes') + "</button>",
          "<button data-action='delete' data-id='" + s.id + "' class='subs__danger'>" + t('subscription.tab.btn.delete') + "</button>",
        '</div>',
        "<div class='subs__nodes' id='subs-nodes-" + s.id + "'></div>",
        "<div class='subs__edit' id='subs-edit-" + s.id + "'></div>",
      '</div>',
    ].join('');
  }).join('');
  host.innerHTML = html;
}

async function refreshList() {
  try {
    var list = await window.api.subscriptions.list();
    var withCount = [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      var nodes = await window.api.subscriptions.listNodes(s.id);
      withCount.push(Object.assign({}, s, { nodeCount: (nodes || []).length }));
    }
    renderList(withCount);
    bindActions();
  } catch (e) { console.error('[subs-tab] refreshList failed', e); }
}

async function showNodes(subId) {
  var host = document.getElementById('subs-nodes-' + subId);
  if (!host) return;
  var nodes = await window.api.subscriptions.listNodes(subId);
  if (!nodes || nodes.length === 0) {
    host.innerHTML = "<div class='subs__empty'>" + t('subscription.tab.empty.no_nodes') + "</div>";
    return;
  }
  var html = nodes.map(function (n) {
    return [
      "<div class='subs__node'>",
        "<span class='subs__node-name'>" + esc(n.name) + '</span>',
        "<span class='subs__node-type'>" + esc(n.type || '?') + '</span>',
        "<span class='subs__node-server'>" + esc(n.server + ':' + n.port) + '</span>',
        latencyLabel(n.latency),
        "<button data-action='measure-one' data-sub-id='" + subId + "' data-node-id='" + esc(n.id) + "'>" + t('subscription.tab.btn.measure_one') + "</button>",
      '</div>',
    ].join('');
  }).join('');
  host.innerHTML = html;
  // 新渲染的节点行不经过 refreshList 的 bindActions（fix #42：此前 measure-one 按钮从未绑定）；
  // 只补绑 measure-one，避免对已绑定的卡片按钮叠加监听器
  var root = document.getElementById('subs-root');
  if (root) root.querySelectorAll("[data-action='measure-one']").forEach(bindMeasureOneBtn);
}

function bindActions() {
  var root = document.getElementById('subs-root');
  if (!root) return;
  var q = function (sel, fn) { root.querySelectorAll(sel).forEach(fn); };

  // 空状态推广链接：系统浏览器打开注册页（URL 在主进程，渲染端只发意图）
  q("[data-action='promo-link']", function (btn) {
    btn.addEventListener('click', async function (e) {
      e.preventDefault();
      try {
        var r = await window.api.subscriptions.openPromoLink();
        if (r && !r.ok) console.error('[subs-tab] openPromo failed', r.error);
      } catch (err) { console.error('[subs-tab] openPromo failed', err); }
    });
  });

  q("[data-action='add']", function (btn) {
    btn.addEventListener('click', async function () {
      var name = document.getElementById('subs-name').value.trim();
      var url = document.getElementById('subs-url').value.trim();
      if (!url) { mwiAlert.alert({ type: 'warn', message: t('subscription.tab.alert.url_required') }); return; }
      var uaSel = document.getElementById('subs-ua');
      var userAgent = (uaSel && uaSel.value) || DEFAULT_UA;
      btn.disabled = true; btn.textContent = t('subscription.tab.btn.importing');
      try {
        var r = await window.api.subscriptions.add({ name: name, url: url, userAgent: userAgent });
        if (!r.ok) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.import_fail', { error: r.error }) }); return; }
        document.getElementById('subs-url').value = '';
        await refreshList();
      } catch (e) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.import_err', { message: e.message }) }); }
      finally { btn.disabled = false; btn.textContent = t('subscription.tab.btn.import'); }
    });
  });

  q("[data-action='edit']", function (btn) {
    btn.addEventListener('click', function () { openEditor(btn.dataset.id); });
  });

  q("[data-action='refresh']", function (btn) {
    btn.addEventListener('click', async function () {
      var id = btn.dataset.id;
      btn.disabled = true; btn.textContent = t('subscription.tab.btn.refreshing');
      try { await window.api.subscriptions.refresh(id); await refreshList(); }
      catch (e) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.refresh_fail', { message: e.message }) }); }
      finally { btn.disabled = false; btn.textContent = t('subscription.tab.btn.refresh'); }
    });
  });

  q("[data-action='measure']", function (btn) {
    btn.addEventListener('click', async function () {
      var id = btn.dataset.id;
      btn.disabled = true; btn.textContent = t('subscription.tab.btn.measuring_all');
      try { await window.api.subscriptions.measureNodes(id); await showNodes(id); }
      catch (e) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.measure_fail', { message: e.message }) }); }
      finally { btn.disabled = false; btn.textContent = t('subscription.tab.btn.measure_all'); }
    });
  });

  q("[data-action='view-nodes']", function (btn) {
    btn.addEventListener('click', function () { showNodes(btn.dataset.id); });
  });

  q("[data-action='delete']", function (btn) {
    btn.addEventListener('click', async function () {
      var id = btn.dataset.id;
      if (!await mwiAlert.confirm({ message: t('subscription.tab.confirm.delete', { id: id }) })) return;
      try { await window.api.subscriptions.delete(id); await refreshList(); }
      catch (e) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.delete_fail', { message: e.message }) }); }
    });
  });

  q("[data-action='measure-one']", bindMeasureOneBtn);
}

// 编辑器（Issue#30）：卡片内展开式表单，可改 name / url / UA。
// save/cancel 按钮在 openEditor 渲染后局部补绑（同 showNodes measure-one 的 #42 先例，
// refreshList 的 bindActions 绑定时编辑区尚未渲染）。
function openEditor(id) {
  var sub = null;
  for (var i = 0; i < lastList.length; i++) { if (lastList[i].id === id) { sub = lastList[i]; break; } }
  if (!sub) return;
  var host = document.getElementById('subs-edit-' + id);
  if (!host) return;
  host.innerHTML = [
    "<div class='subs__edit-row'>",
      "<input id='edit-name-" + id + "' value='" + esc(sub.name) + "' placeholder='" + t('subscription.tab.placeholder.name') + "' />",
      "<input id='edit-url-" + id + "' value='" + esc(sub.url) + "' placeholder='" + t('subscription.tab.placeholder.url') + "' />",
      "<select id='edit-ua-" + id + "' class='subs__ua-select' title='" + t('subscription.tab.ua_label') + "'>" + buildUaOptions(sub.userAgent) + '</select>',
      "<button data-action='save' data-id='" + id + "'>" + t('subscription.tab.btn.save') + '</button>',
      "<button data-action='cancel-edit' data-id='" + id + "'>" + t('subscription.tab.btn.cancel') + '</button>',
    '</div>',
  ].join('');
  var uaSel = document.getElementById('edit-ua-' + id);
  if (uaSel) uaSel.value = sub.userAgent || DEFAULT_UA;
  // 模板 value 属性之外显式回填（各环境 DOM 实现差异下保证预填生效）
  var nameInp = document.getElementById('edit-name-' + id);
  if (nameInp) nameInp.value = sub.name || '';
  var urlInp = document.getElementById('edit-url-' + id);
  if (urlInp) urlInp.value = sub.url || '';
  host.querySelectorAll("[data-action='save']").forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var url = document.getElementById('edit-url-' + id).value.trim();
      if (!url) { mwiAlert.alert({ type: 'warn', message: t('subscription.tab.alert.url_required') }); return; }
      var patch = {
        name: document.getElementById('edit-name-' + id).value.trim() || t('subscription.tab.default_name'),
        url: url,
        userAgent: (document.getElementById('edit-ua-' + id) || {}).value || DEFAULT_UA,
      };
      btn.disabled = true;
      try {
        var r = await window.api.subscriptions.update(id, patch);
        if (!r.ok) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.update_fail', { message: r.error || '' }) }); return; }
        closeEditor(id);
        await refreshList();
      } catch (e) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.update_fail', { message: e.message }) }); }
      finally { btn.disabled = false; }
    });
  });
  host.querySelectorAll("[data-action='cancel-edit']").forEach(function (btn) {
    btn.addEventListener('click', function () { closeEditor(id); });
  });
}

function closeEditor(id) {
  var host = document.getElementById('subs-edit-' + id);
  if (host) host.innerHTML = '';
}

// 节点行「测速」按钮绑定体：refreshList 后的 bindActions 与 showNodes 渲染后补绑共用（#42）
function bindMeasureOneBtn(btn) {
  btn.addEventListener('click', async function () {
    var subId = btn.dataset.subId, nodeId = btn.dataset.nodeId;
    btn.disabled = true; btn.textContent = t('subscription.tab.btn.measuring_one');
    try {
      var r = await window.api.subscriptions.measureNode(subId, nodeId);
      if (r.ok) await showNodes(subId);
    } catch (e) { mwiAlert.alert({ type: 'error', message: t('subscription.tab.alert.measure_one_fail', { message: e.message }) }); }
    finally { btn.disabled = false; btn.textContent = t('subscription.tab.btn.measure_one'); }
  });
}

async function open() {
  opened = true;
  var mount = ensureMount();
  mount.hidden = false;
  mount.innerHTML = [
    "<div class='subs-root' id='subs-root'>",
      "<div class='subs__header'>" + t('subscription.tab.title') + "</div>",
      "<div class='subs__form'><input id='subs-name' placeholder='" + t('subscription.tab.placeholder.name') + "' /><input id='subs-url' placeholder='" + t('subscription.tab.placeholder.url') + "' /><select id='subs-ua' class='subs__ua-select' title='" + t('subscription.tab.ua_label') + "'>" + buildUaOptions(DEFAULT_UA) + "</select><button data-action='add'>" + t('subscription.tab.btn.import') + "</button></div>",
      "<div id='subs-list'></div>",
    '</div>',
  ].join('');
  var uaSel = document.getElementById('subs-ua');
  if (uaSel) uaSel.value = DEFAULT_UA;
  await refreshList();
}

function ensureMount() {
  var el = document.getElementById(mountId);
  if (el) return el;
  el = document.createElement('div');
  el.id = mountId;
  el.className = 'canvas__form-mount';
  (document.querySelector('.canvas') || document.body).appendChild(el);
  return el;
}

async function close() {
  if (!opened) return;
  opened = false;
  var m = document.getElementById(mountId);
  if (m) { m.hidden = true; m.innerHTML = ''; }
}

export const subscriptionsTab = { open: open, close: close, refreshList: refreshList, showNodes: showNodes };

export function initSubscriptionsTab(deps) {
  deps = deps || {};
  i18n = deps.i18n || defaultI18n;
  mwiAlert = deps.alert || defaultAlert;

  // 语言切换时如果订阅 tab 正开着，重建一次以应用新 locale
  if (i18n && i18n.onChange) {
    i18n.onChange(function () {
      if (opened) { open(); }
    });
  }
}
