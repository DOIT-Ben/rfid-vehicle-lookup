// 管理页面：用账号和密码登录。超级管理员能看到全部车牌、转交归属、管理回收站、改名称、管所有账号；管理员只能增删改查自己录的车牌。
// 每辆车可以取二维码、快速打开核验页，也可以做成高清贴纸（支持底色、尺寸微调、方角出血与 A4 多联拼版打印）
import { normalizePlate, plateError } from './plate.js';
import { STICKER, STICKER_COLORS, drawSticker } from './sticker.js';

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 20;
const state = {
  vehicles: [],
  accounts: [],
  deleted: [],
  selected: new Set(),
  page: 1,
  creatorFilter: '',
  statusFilter: 'all',
  session: null,
  isSuper: false,
  editing: null,
  qr: null,
  sticker: null,
  confirmAction: null,
  settingsTab: 'accounts',
};
const ROLE_NAMES = { superadmin: '超级管理员', admin: '管理员' };
// 贴纸图分两档：保存和打印用高清的（每英寸 STICKER_DPI 像素，PNG 不损画质）；弹窗里预览用一半清晰的，拖动取色器重画时不卡
const STICKER_DPI = 1200;
const STICKER_PREVIEW_DPI = 600;
const STICKER_RATIO = STICKER.width / STICKER.height;
// 新建账号时服务器回的提示按 username / password / role 给，对应到各自的输入框下面
const ACCOUNT_FIELDS = { username: 'accountUsername', password: 'accountPassword', role: 'accountRole' };

// 列表小二维码 SVG 缓存：按 URL 复用，避免搜索和翻页反复 DOMParser
const qrSvgCache = new Map();

class ApiError extends Error {
  constructor(status, data) {
    super(data?.message || '');
    this.status = status;
    this.data = data;
  }
}

async function request(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // 服务重启或会话过期后，带着旧 cookie 的请求一律 401，直接退回登录
    if (res.status === 401 && path !== '/api/admin/login') showLogin('登录已失效，请重新登录', 'warning');
    throw new ApiError(res.status, data);
  }
  return data;
}

// 把接口错误翻成给管理员看的一句话
function messageFor(err, fallback) {
  if (err instanceof ApiError) {
    if (err.message) return err.message;
    if (err.status === 429) return '操作太频繁，请一分钟后再试';
  }
  return fallback;
}

function setText(id, text) {
  const el = $(id);
  el.textContent = text;
  el.hidden = !text;
}

const noticeTimers = new Map();
function flashIn(id, text, isError = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', isError);
  el.hidden = !text;
  clearTimeout(noticeTimers.get(id));
  if (text) {
    noticeTimers.set(id, setTimeout(() => { el.hidden = true; }, isError ? 6000 : 3500));
  }
}

const flash = (text, isError = false) => flashIn('notice', text, isError);
const flashSettings = (text, isError = false) => flashIn('settings-notice', text, isError);
const flashDeleted = (text, isError = false) => flashIn('deleted-notice', text, isError);

function showFieldErrors(errors = {}) {
  for (const span of document.querySelectorAll('.field-error')) {
    span.textContent = errors[span.dataset.field] || '';
    span.hidden = !span.textContent;
  }
}

const pad2 = (n) => String(n).padStart(2, '0');
function localNowInputValue(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

// 页面上现在显示的单位名称和系统名称，先用服务器填进页面的值，改过设置后再跟着换
const names = { siteName: $('brand-name').textContent, orgName: $('tenant-name').textContent };

// 顶上居中的提示条，3 秒后自己消失；sticky 的（连不上服务器、没设管理账号）留着不消失。三个图标取自对方页面用的图标库
const TOAST_ICONS = {
  error: 'M512 64a448 448 0 1 1 0 896 448 448 0 0 1 0-896zm0 393.664L407.936 353.6a38.4 38.4 0 1 0-54.336 54.336L457.664 512 353.6 616.064a38.4 38.4 0 1 0 54.336 54.336L512 566.336 616.064 670.4a38.4 38.4 0 1 0 54.336-54.336L566.336 512 670.4 407.936a38.4 38.4 0 1 0-54.336-54.336L512 457.664z',
  success: 'M512 64a448 448 0 1 1 0 896 448 448 0 0 1 0-896zm-55.808 536.384-99.52-99.584a38.4 38.4 0 1 0-54.336 54.336l126.72 126.72a38.272 38.272 0 0 0 54.336 0l262.4-262.464a38.4 38.4 0 1 0-54.272-54.336L456.192 600.384z',
  warning: 'M512 64a448 448 0 1 1 0 896 448 448 0 0 1 0-896zm0 192a58.432 58.432 0 0 0-58.24 63.744l23.36 256.384a35.072 35.072 0 0 0 69.76 0l23.296-256.384A58.432 58.432 0 0 0 512 256zm0 512a51.2 51.2 0 1 0 0-102.4 51.2 51.2 0 0 0 0 102.4z',
};
let toastTimer = 0;

function toast(text, kind = 'error', { sticky = false } = {}) {
  clearTimeout(toastTimer);
  const el = $('toast');
  el.hidden = !text;
  if (!text) return;
  el.className = `toast is-${kind}`;
  el.querySelector('.toast-mark').setAttribute('d', TOAST_ICONS[kind]);
  $('toast-text').textContent = text;
  if (!sticky) toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

// 登录框下面那行红字（没填就点了登录时出现）
function setLoginFieldError(id, problem) {
  const item = $(id).closest('.form-item');
  item.classList.toggle('is-error', Boolean(problem));
  const error = item.querySelector('.form-item-error');
  error.textContent = problem ?? '';
  error.hidden = !problem;
}

// 没登录时只显示登录页，顶栏和列表都藏着
function showLogin(message, kind = 'error', options) {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  document.querySelector('.topbar').hidden = true;
  // 列表那一块的留白也占高度，不藏起来手机上登录页能往下拖
  document.querySelector('.wrap').hidden = true;
  $('panel').hidden = true;
  $('login').hidden = false;
  toast(message, kind, options);
  setLoginFieldError('username', '');
  setLoginFieldError('password', '');
  $('password').value = '';
  setPasswordShown(false);
  $('tenant-menu').hidden = true;
  $('tenant-button').setAttribute('aria-expanded', 'false');
  document.title = '登录 - 车管系统';
}

function selectSettingsTab(tab) {
  state.settingsTab = state.isSuper ? tab : 'credentials';
  for (const btn of $('settings-tabs').querySelectorAll('[data-tab]')) {
    const active = btn.dataset.tab === state.settingsTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  for (const pane of $('settings-dialog').querySelectorAll('[data-pane]')) {
    pane.hidden = pane.dataset.pane !== state.settingsTab;
  }
}

// 按权限显示或藏起只有超级管理员才有的东西：顶栏上写明是谁、什么权限
function applyRole() {
  state.isSuper = state.session?.role === 'superadmin';
  $('whoami').textContent = state.session ? `${state.session.username} · ${ROLE_NAMES[state.session.role] ?? state.session.role}` : '';
  $('settings-tabs').hidden = !state.isSuper;
  $('recycle-open').hidden = !state.isSuper;
  $('creator-filter').hidden = !state.isSuper;
  // 管理员不能改自己的账号名
  $('admin-username').disabled = !state.isSuper;
  // 车牌列表里的「录入人」一栏：超级管理员看全部车牌时才有用
  $('creator-head').hidden = !state.isSuper;
  for (const cell of document.querySelectorAll('.creator-cell')) cell.hidden = !state.isSuper;
  selectSettingsTab(state.isSuper ? state.settingsTab : 'credentials');
}

function showPanel() {
  $('login').hidden = true;
  $('toast').hidden = true;
  document.querySelector('.topbar').hidden = false;
  document.querySelector('.wrap').hidden = false;
  $('panel').hidden = false;
  setText('notice', '');
  applyRole();
  document.title = `车辆管理 - ${names.siteName}`;
}

function makeQr(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr;
}

function svgFor(text, margin) {
  const key = `${margin}:${text}`;
  let cached = qrSvgCache.get(key);
  if (!cached) {
    const svg = makeQr(text).createSvgTag({ cellSize: 1, margin, scalable: true });
    cached = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    if (qrSvgCache.size > 500) qrSvgCache.clear();
    qrSvgCache.set(key, cached);
  }
  return cached.cloneNode(true);
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

// 贴纸专用二维码：利用外层白块 0.6mm 边作为部分静区，将内部 margin 从 4 收到 2（总静区仍约 3.6 模块），有效放大点阵且 1:1 像素对齐不发虚
const qrImage = (text, size) => loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(makeQr(text).createSvgTag({ cellSize: 1, margin: 2, scalable: true }).replace('<svg ', `<svg width="${size}" height="${size}" `))}`);
// 二维码在贴纸上的边长（像素）
const qrSize = (dpi) => Math.round(STICKER.qr.size * dpi / 25.4);
// 徽标是矢量文件（public/logo.svg），做法和二维码一样：按它在贴纸上的边长生成图片，画上去 1 比 1。文件内容只取一次
const logoSize = (dpi) => Math.round(STICKER.logo.size * dpi / 25.4);
let logoSvg = null;
async function logoImage(size) {
  logoSvg ??= fetch('/logo.svg').then((response) => {
    if (!response.ok) throw new Error('徽标文件加载失败');
    return response.text();
  });
  return loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent((await logoSvg).replace('<svg ', `<svg width="${size}" height="${size}" `))}`);
}

function cell(...children) {
  const td = document.createElement('td');
  td.append(...children);
  return td;
}

function actionButton(text, onClick, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = extraClass ? `btn small ${extraClass}` : 'btn small';
  button.textContent = text;
  button.addEventListener('click', onClick);
  return button;
}

function statusBadge(disabled, extraClass = '') {
  const span = document.createElement('span');
  span.className = `status-badge ${disabled ? 'is-disabled' : 'is-active'}${extraClass ? ` ${extraClass}` : ''}`;
  span.textContent = disabled ? '已禁用' : '正常';
  return span;
}

function updateCreatorFilterOptions() {
  if (!state.isSuper) return;
  const select = $('creator-filter');
  const current = state.creatorFilter;
  const namesSet = new Set();
  let hasUnowned = false;
  for (const v of state.vehicles) {
    if (v.createdBy) namesSet.add(v.createdBy);
    else hasUnowned = true;
  }
  const options = [new Option('全部录入人', '')];
  if (hasUnowned) options.push(new Option('未认领（—）', '__unowned__'));
  for (const name of [...namesSet].sort()) options.push(new Option(name, name));
  select.replaceChildren(...options);
  select.value = [...select.options].some((opt) => opt.value === current) ? current : '';
  state.creatorFilter = select.value;
}

function baseFilteredVehicles() {
  const keyword = $('search').value.trim().toLowerCase();
  const creator = state.isSuper ? state.creatorFilter : '';
  return state.vehicles.filter((vehicle) => {
    if (creator === '__unowned__' && vehicle.createdBy !== null) return false;
    if (creator && creator !== '__unowned__' && vehicle.createdBy !== creator) return false;
    if (!keyword) return true;
    return [vehicle.plate, vehicle.owner, vehicle.registeredAt, vehicle.token, vehicle.createdBy, vehicle.disabled ? '已禁用' : '正常']
      .some((field) => String(field ?? '').toLowerCase().includes(keyword));
  });
}

function filteredVehicles() {
  const list = baseFilteredVehicles();
  if (state.statusFilter === 'active') return list.filter((v) => !v.disabled);
  if (state.statusFilter === 'disabled') return list.filter((v) => v.disabled);
  return list;
}

function updateStatusCounts(baseList) {
  let disabledCount = 0;
  for (const v of baseList) if (v.disabled) disabledCount += 1;
  const activeCount = baseList.length - disabledCount;
  const counts = { all: baseList.length, active: activeCount, disabled: disabledCount };
  for (const btn of $('status-filter').querySelectorAll('[data-status]')) {
    const key = btn.dataset.status;
    const selected = key === state.statusFilter;
    btn.classList.toggle('is-active', selected);
    btn.setAttribute('aria-selected', String(selected));
    const badge = btn.querySelector('[data-count]');
    if (badge) badge.textContent = String(counts[key] ?? 0);
  }
}

async function toggleVehicleStatus(vehicle, button) {
  const nextDisabled = !vehicle.disabled;
  if (button) button.disabled = true;
  try {
    const updated = await request('PUT', `/api/admin/vehicles/${vehicle.token}/status`, { disabled: nextDisabled });
    flash(updated.disabled
      ? `已禁用 ${updated.plate}（扫码将查不到该车）`
      : `已启用 ${updated.plate}（已恢复扫码查询）`);
    await refresh();
    if ($('qr').open && state.qr?.token === updated.token) {
      const fresh = state.vehicles.find((v) => v.token === updated.token) ?? updated;
      openQr(fresh);
    }
  } catch (err) {
    flash(messageFor(err, '切换状态失败，请稍后重试'), true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function batchSetDisabled(disabled) {
  const tokens = state.vehicles.filter((v) => state.selected.has(v.token)).map((v) => v.token);
  if (!tokens.length) return;
  const disBtn = $('batch-disable');
  const enBtn = $('batch-enable');
  disBtn.disabled = true;
  enBtn.disabled = true;
  try {
    const res = await request('POST', '/api/admin/vehicles/batch-status', { tokens, disabled });
    flash(disabled
      ? `已批量禁用 ${res.updated.length} 辆车（禁用后扫码查不到）`
      : `已批量启用 ${res.updated.length} 辆车（已恢复扫码查询）`);
    await refresh();
  } catch (err) {
    flash(messageFor(err, '批量切换状态失败，请稍后重试'), true);
  } finally {
    disBtn.disabled = false;
    enBtn.disabled = false;
  }
}

function updateBatchBar() {
  const count = state.selected.size;
  $('batch-bar').hidden = count === 0;
  if (count > 0) $('batch-count').textContent = `已选 ${count} 辆车`;
}

function rowFor(vehicle) {
  const tr = document.createElement('tr');
  tr.classList.toggle('is-disabled', Boolean(vehicle.disabled));
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = state.selected.has(vehicle.token);
  check.setAttribute('aria-label', `选择${vehicle.plate}`);
  check.addEventListener('change', () => {
    if (check.checked) state.selected.add(vehicle.token);
    else state.selected.delete(vehicle.token);
    updateBatchBar();
    syncSelectAll();
  });
  const selCell = cell(check);
  selCell.className = 'select-cell';

  const code = document.createElement('button');
  code.type = 'button';
  code.className = 'qr-button';
  code.setAttribute('aria-label', `查看${vehicle.plate}的二维码`);
  code.append(svgFor(vehicle.url, 2));
  code.addEventListener('click', () => openQr(vehicle));
  const qrCell = cell(code);
  qrCell.className = 'qr-cell';

  const plateMain = document.createElement('div');
  plateMain.className = 'plate-main';
  const plateText = document.createElement('span');
  plateText.className = 'plate-text';
  plateText.textContent = vehicle.plate;
  plateMain.append(plateText, statusBadge(vehicle.disabled, 'plate-mobile-badge'));
  const mobileMeta = document.createElement('div');
  mobileMeta.className = 'mobile-meta';
  mobileMeta.textContent = state.isSuper ? `编号 ${vehicle.token} · 录入 ${vehicle.createdBy ?? '—'}` : `编号 ${vehicle.token}`;
  const plateCell = cell(plateMain, mobileMeta);
  plateCell.className = 'plate-cell';

  const statusCell = cell(statusBadge(vehicle.disabled));
  statusCell.className = 'status-cell';

  const ownerCell = cell(vehicle.owner);
  ownerCell.className = 'owner-cell';
  const timeCell = cell(vehicle.registeredAt);
  timeCell.className = 'time-cell';
  const tokenCell = cell(vehicle.token);
  tokenCell.className = 'token-cell';

  const creator = cell(vehicle.createdBy ?? '—');
  creator.className = 'creator-cell';
  creator.hidden = !state.isSuper;

  const toggleBtn = actionButton(
    vehicle.disabled ? '启用' : '禁用',
    (event) => toggleVehicleStatus(vehicle, event.currentTarget),
    vehicle.disabled ? 'success' : 'warn',
  );
  const actions = cell(
    toggleBtn,
    actionButton('贴纸', () => openSticker(vehicle)),
    actionButton('编辑', () => openEditor(vehicle)),
    actionButton('删除', () => askDelete(vehicle)),
  );
  actions.className = 'actions';

  tr.append(selCell, qrCell, plateCell, statusCell, ownerCell, timeCell, tokenCell, creator, actions);
  return tr;
}

let currentPageTokens = [];
function syncSelectAll() {
  const selectAll = $('select-all');
  if (!currentPageTokens.length) {
    selectAll.checked = false;
    selectAll.indeterminate = false;
    return;
  }
  const picked = currentPageTokens.filter((token) => state.selected.has(token)).length;
  selectAll.checked = picked === currentPageTokens.length;
  selectAll.indeterminate = picked > 0 && picked < currentPageTokens.length;
}

function render() {
  const baseMatches = baseFilteredVehicles();
  updateStatusCounts(baseMatches);
  const matches = filteredVehicles();
  const totalPages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  const start = (state.page - 1) * PAGE_SIZE;
  const pageItems = matches.slice(start, start + PAGE_SIZE);
  currentPageTokens = pageItems.map((v) => v.token);

  $('rows').replaceChildren(...pageItems.map(rowFor));
  const keyword = $('search').value.trim();
  const filtered = Boolean(keyword || state.creatorFilter || state.statusFilter !== 'all');
  $('list-summary').textContent = filtered
    ? `当前显示 ${matches.length} / ${state.vehicles.length} 辆`
    : `共 ${state.vehicles.length} 辆`;
  $('pagination').hidden = totalPages <= 1;
  $('page-info').textContent = `${state.page} / ${totalPages}`;
  $('page-prev').disabled = state.page <= 1;
  $('page-next').disabled = state.page >= totalPages;

  const empty = state.vehicles.length
    ? (matches.length ? '' : (state.statusFilter === 'disabled' ? '当前没有已禁用的车辆' : '没有匹配的车辆'))
    : state.isSuper ? '还没有车辆' : '你还没有录入车辆，点「新增车辆」开始';
  setText('empty', empty);
  updateBatchBar();
  syncSelectAll();
}

async function refreshDeletedBadge() {
  if (!state.isSuper) return;
  try {
    state.deleted = await request('GET', '/api/admin/deleted');
    $('recycle-open').textContent = state.deleted.length ? `回收站 (${state.deleted.length})` : '回收站';
  } catch {
    // 徽标加载失败不影响主列表
  }
}

async function refresh() {
  try {
    state.vehicles = await request('GET', '/api/admin/vehicles');
    const alive = new Set(state.vehicles.map((v) => v.token));
    for (const token of state.selected) if (!alive.has(token)) state.selected.delete(token);
    updateCreatorFilterOptions();
    render();
    if (state.isSuper) refreshDeletedBadge();
  } catch (err) {
    flash(messageFor(err, '列表加载失败，请刷新页面'), true);
  }
}

function checkDuplicatePlate() {
  const normalized = normalizePlate($('plate').value);
  const hint = $('plate-dup-hint');
  if (!normalized) {
    hint.textContent = '';
    hint.hidden = true;
    return;
  }
  const hit = state.vehicles.find((v) => v.plate === normalized && v.token !== state.editing?.token);
  if (hit) {
    hint.textContent = `提示：当前列表已有车牌「${hit.plate}」（编号 ${hit.token}），确认不是重复录入可继续保存。`;
    hint.hidden = false;
  } else {
    hint.textContent = '';
    hint.hidden = true;
  }
}

async function populateOwnerAdminSelect(vehicle) {
  const field = $('owner-admin-field');
  if (!state.isSuper || !vehicle) {
    field.hidden = true;
    return;
  }
  if (!state.accounts.length) {
    try {
      state.accounts = await request('GET', '/api/admin/accounts');
    } catch {
      field.hidden = true;
      return;
    }
  }
  const select = $('owner-admin');
  const options = [new Option('未认领（—）', '')];
  for (const account of state.accounts) {
    options.push(new Option(`${account.username}（${ROLE_NAMES[account.role] ?? account.role}）`, String(account.id)));
  }
  select.replaceChildren(...options);
  const matched = state.accounts.find((a) => a.username === vehicle.createdBy);
  select.value = matched ? String(matched.id) : '';
  field.hidden = false;
}

async function openEditor(vehicle) {
  state.editing = vehicle ?? null;
  $('editor-title').textContent = vehicle ? '编辑车辆' : '新增车辆';
  $('plate').value = vehicle?.plate ?? '';
  $('owner').value = vehicle?.owner ?? '';
  // 新增车辆默认填入当前本地时间（到秒），省去每次手选日期时间
  $('registeredAt').value = vehicle ? vehicle.registeredAt.replace(' ', 'T') : localNowInputValue();
  $('token').value = '';
  // 标识就是二维码里编的那串字符、贴纸上二维码下面的编号，印出去以后改不了，所以编辑时不给改
  $('token-field').hidden = Boolean(vehicle);
  $('vehicle-disabled').checked = Boolean(vehicle?.disabled);
  showFieldErrors();
  setText('editor-error', '');
  checkDuplicatePlate();
  await populateOwnerAdminSelect(vehicle);
  $('editor').showModal();
  $('plate').focus();
}

function openQr(vehicle) {
  state.qr = vehicle;
  $('qr-title').textContent = vehicle.plate;
  $('qr-disabled-banner').hidden = !vehicle.disabled;
  $('qr-code').replaceChildren(svgFor(vehicle.url, 4));
  $('qr-url').textContent = vehicle.url;
  $('qr-open').href = vehicle.url;
  $('qr-copy').textContent = '复制链接';
  if (!$('qr').open) $('qr').showModal();
}

// 确认框：标题、要强调的名字、后面的说明，以及点了确认之后要做的事
function askConfirm(title, name, note, action) {
  state.confirmAction = action;
  $('confirm-title').textContent = title;
  const strong = document.createElement('strong');
  strong.textContent = name;
  $('confirm-text').replaceChildren(document.createTextNode(`确定${title} `), strong, document.createTextNode(` 吗？${note}`));
  $('confirm').showModal();
}

function askDelete(vehicle) {
  askConfirm('删除车辆', vehicle.plate, '删除后，这张卡片扫码将查不到车辆（30 天内可在回收站恢复）。', async () => {
    await request('DELETE', `/api/admin/vehicles/${vehicle.token}`);
    state.selected.delete(vehicle.token);
    flash('已删除（可在回收站恢复）');
    await refresh();
  });
}

// 把一张 PNG/CSV 的地址存成文件
function download(url, filename) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// 把二维码画到画布上再存成 PNG
async function downloadPng(vehicle) {
  const size = 1024;
  const svg = makeQr(vehicle.url).createSvgTag({ cellSize: 1, margin: 4, scalable: true }).replace('<svg ', `<svg width="${size}" height="${size}" `);
  const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  canvas.getContext('2d').drawImage(image, 0, 0, size, size);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  download(URL.createObjectURL(blob), `${vehicle.plate}.png`);
}

// 贴纸图片：按 sticker.js 里的毫米尺寸画，每英寸 dpi 像素，返回 PNG 的地址（PNG 不损画质）
function stickerImage(vehicle, qr, logo, background, dpi = STICKER_DPI, bleed = false) {
  const scale = dpi / 25.4;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(STICKER.width * scale);
  canvas.height = Math.round(STICKER.height * scale);
  drawSticker(canvas.getContext('2d'), { token: vehicle.token, qr, logo, background, bleed }, scale);
  return canvas.toDataURL('image/png');
}

function stickerPrintSize() {
  const w = Math.min(200, Math.max(40, Number($('sticker-width').value) || STICKER.width));
  const h = Math.min(100, Math.max(15, Number($('sticker-height').value) || STICKER.height));
  return { width: w, height: h };
}

const stickerHint = (vehicle) => {
  const { width, height } = stickerPrintSize();
  return `按 ${width}×${height} 毫米输出，编号 ${vehicle.token}。保存为每英寸 ${STICKER_DPI} 像素无损 PNG；打印时缩放选 100%、去掉页眉页脚。`;
};

// 底色那一行：颜色圆点按 sticker.js 里的清单生成，选中的那个标出来；自定义取色器在选了清单以外的颜色时，圆环中间显示这个颜色
function renderStickerColors(background) {
  const swatches = STICKER_COLORS.map((color) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sticker-swatch';
    button.style.setProperty('--swatch', color.value);
    button.dataset.color = color.value;
    button.setAttribute('aria-label', color.name);
    button.setAttribute('aria-pressed', String(color.value === background));
    return button;
  });
  $('sticker-swatches').replaceChildren(...swatches);
  const preset = STICKER_COLORS.some((color) => color.value === background);
  $('sticker-color').value = background;
  $('sticker-color').parentElement.style.setProperty('--custom', preset ? '#fff' : background);
}

// 按现在选的底色与出血模式重画，更新预览图和底色圆点
function paintSticker() {
  if (!state.sticker) return;
  const { vehicle, qr, logo, background, bleed } = state.sticker;
  state.sticker.url = stickerImage(vehicle, qr, logo, background, STICKER_PREVIEW_DPI, bleed);
  $('sticker-image').src = state.sticker.url;
  renderStickerColors(background);
  $('sticker-hint').textContent = stickerHint(vehicle);
}

let paintFrame = 0;
function schedulePaintSticker() {
  if (paintFrame) return;
  paintFrame = requestAnimationFrame(() => {
    paintFrame = 0;
    paintSticker();
  });
}

// 每次打开算一次新请求：关掉后马上打开另一辆时，前一辆的图片晚到也不覆盖现在这辆
let stickerRequest = 0;

async function openSticker(vehicle) {
  const requestId = ++stickerRequest;
  $('sticker-title').textContent = `贴纸 · ${vehicle.plate}`;
  $('sticker-image').removeAttribute('src');
  $('sticker-hint').textContent = '正在生成…';
  $('sticker-width').value = String(STICKER.width);
  $('sticker-height').value = String(STICKER.height);
  $('sticker-lock-ratio').checked = true;
  $('sticker-copies').value = '1';
  $('sticker-bleed').checked = false;
  $('sticker-crop-marks').checked = true;
  renderStickerColors(STICKER.background);
  if ($('qr').open) $('qr').close();
  state.sticker = null;
  $('sticker').showModal();
  try {
    // 二维码和徽标的图片只取一次，之后换底色只是重画。两个都准备两种尺寸（预览用的、高清图用的），各按它在贴纸上的边长生成
    const [qr, qrFull, logo, logoFull] = await Promise.all([
      qrImage(vehicle.url, qrSize(STICKER_PREVIEW_DPI)), qrImage(vehicle.url, qrSize(STICKER_DPI)),
      logoImage(logoSize(STICKER_PREVIEW_DPI)), logoImage(logoSize(STICKER_DPI)),
    ]);
    if (requestId !== stickerRequest) return;
    state.sticker = { vehicle, qr, qrFull, logo, logoFull, background: STICKER.background, bleed: false, url: '' };
    paintSticker();
  } catch {
    if (requestId !== stickerRequest) return;
    $('sticker-hint').textContent = '贴纸生成失败，请关掉再试一次';
  }
}

function setStickerBackground(background) {
  if (!state.sticker || background === state.sticker.background) return;
  state.sticker.background = background;
  schedulePaintSticker();
}

function triggerPrintUrls(urls, { width, height, cropMarks }) {
  const paper = $('sticker-paper');
  paper.style.setProperty('--sticker-print-w', `${width}mm`);
  paper.style.setProperty('--sticker-print-h', `${height}mm`);
  const isSheet = urls.length > 1;
  paper.classList.toggle('is-sheet', isSheet);
  paper.classList.toggle('with-crops', isSheet && cropMarks);
  const imgs = urls.map((src, i) => {
    const img = document.createElement('img');
    if (i === 0) img.id = 'sticker-paper-image';
    img.src = src;
    img.alt = '贴纸';
    return img;
  });
  paper.replaceChildren(...imgs);
  requestAnimationFrame(() => requestAnimationFrame(() => window.print()));
}

// 批量拼版打印已选多辆车的贴纸
async function printSelectedStickers() {
  const targets = state.vehicles.filter((v) => state.selected.has(v.token));
  if (!targets.length) return;
  flash(`正在生成 ${targets.length} 张高清贴纸用于拼版打印…`);
  try {
    const logoFull = await logoImage(logoSize(STICKER_DPI));
    const urls = [];
    for (const vehicle of targets) {
      const qrFull = await qrImage(vehicle.url, qrSize(STICKER_DPI));
      urls.push(stickerImage(vehicle, qrFull, logoFull, STICKER.background, STICKER_DPI, false));
    }
    triggerPrintUrls(urls, { width: STICKER.width, height: STICKER.height, cropMarks: true });
  } catch {
    flash('批量生成贴纸失败，请重试', true);
  }
}

// 导出 CSV（UTF-8 BOM，Excel 双击打开不乱码）
function exportCsv(list) {
  const escapeCsv = (val) => {
    const s = String(val ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const header = state.isSuper
    ? ['车牌号', '状态', '车主姓名', '入网时间', '标识', '录入人', '查询链接']
    : ['车牌号', '状态', '车主姓名', '入网时间', '标识', '查询链接'];
  const rows = list.map((v) => (state.isSuper
    ? [v.plate, v.disabled ? '已禁用' : '正常', v.owner, v.registeredAt, v.token, v.createdBy ?? '', v.url]
    : [v.plate, v.disabled ? '已禁用' : '正常', v.owner, v.registeredAt, v.token, v.url]));
  const csv = '\uFEFF' + [header, ...rows].map((cols) => cols.map(escapeCsv).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const stamp = localNowInputValue().replace(/[:T]/g, '-').slice(0, 16);
  download(URL.createObjectURL(blob), `车辆台账-${stamp}.csv`);
}

// 解析单行 CSV（支持双引号转义）
function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuote = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuote = true;
    } else if (ch === ',' || ch === '\t') {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parseImportText(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const first = parseCsvLine(lines[0]);
  const hasHeader = first[0] === '车牌号' || first[0].toLowerCase() === 'plate';
  const dataLines = hasHeader ? lines.slice(1) : lines;
  const fallbackNow = localNowInputValue().replace('T', ' ');
  return dataLines.map((line) => {
    const [plate = '', owner = '', registeredAt = '', token = ''] = parseCsvLine(line);
    return { plate, owner, registeredAt: registeredAt || fallbackNow, token };
  });
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  // 没填的框下面先标红提示，不发请求
  const usernameTrouble = $('username').value.trim() ? '' : '请输入用户名';
  const passwordTrouble = $('password').value ? '' : '请输入密码';
  setLoginFieldError('username', usernameTrouble);
  setLoginFieldError('password', passwordTrouble);
  if (usernameTrouble || passwordTrouble) {
    (usernameTrouble ? $('username') : $('password')).focus();
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  toast('');
  try {
    state.session = await request('POST', '/api/admin/login', { username: $('username').value.trim(), password: $('password').value });
    showPanel();
    await refresh();
  } catch (err) {
    toast(messageFor(err, '登录失败，请稍后重试'));
    // 密码不对就把密码框清空，光标放回去重输
    $('password').value = '';
    setPasswordShown(false);
    $('password').focus();
  } finally {
    button.disabled = false;
  }
});

// 按下登录按钮时铺开的那层水波纹：一个 20 像素的小圆放大到能盖住整个按钮，450 毫秒后开始淡出，淡完删掉
const loginButton = $('login-form').querySelector('.login-content-submit');
loginButton.addEventListener('mousedown', (event) => {
  const ripple = document.createElement('div');
  ripple.className = 'waves-ripple';
  loginButton.appendChild(ripple);
  const left = `${event.layerX}px`;
  const top = `${event.layerY}px`;
  const scale = `scale(${loginButton.clientWidth / 100 * 10})`;
  const style = (extra) => Object.entries(extra).map(([name, value]) => `${name}:${value};`).join('');
  ripple.setAttribute('style', style({ left, top, opacity: 1, transform: scale, 'transition-duration': '750ms', 'transition-timing-function': 'cubic-bezier(0.250, 0.460, 0.450, 0.940)' }));
  setTimeout(() => {
    ripple.setAttribute('style', style({ opacity: 0, transform: scale, left, top }));
    setTimeout(() => ripple.remove(), 750);
  }, 450);
});

// 往框里打字，就把这个框下面那行红提示收掉
for (const id of ['username', 'password']) {
  $(id).addEventListener('input', () => { if ($(id).value.trim()) setLoginFieldError(id, ''); });
}

// 密码框右边的眼睛：切换明文和圆点
function setPasswordShown(show) {
  $('password').type = show ? 'text' : 'password';
  $('toggle-password').setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  $('eye-open').hidden = show;
  $('eye-closed').hidden = !show;
}
$('toggle-password').addEventListener('click', () => setPasswordShown($('password').type === 'password'));

// 右上角的单位按钮：点开列出单位（现在只有一个），再点一下、点别处或按 Esc 收起
const tenantButton = $('tenant-button');
const tenantMenu = $('tenant-menu');

function closeTenantMenu() {
  tenantMenu.hidden = true;
  tenantButton.setAttribute('aria-expanded', 'false');
}

tenantButton.addEventListener('click', () => {
  const open = tenantMenu.hidden;
  tenantMenu.hidden = !open;
  tenantButton.setAttribute('aria-expanded', String(open));
});
$('tenant-item').addEventListener('click', closeTenantMenu);
document.addEventListener('click', (event) => {
  if (!event.target.closest('.tenant')) closeTenantMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeTenantMenu();
});

// 第一次打开时的引导：整页压暗，右上角选单位的按钮亮着，左边一个气泡。只出一次，出过就记在本机浏览器里。
const TENANT_GUIDE_KEY = 'tenant-guide';
const tenantGuide = $('tenant-guide');
const tenantGuideOverlay = $('tenant-guide-overlay');
const tenantGuideStage = $('tenant-guide-stage');

function placeTenantGuide() {
  const rect = tenantButton.getBoundingClientRect();
  tenantGuideStage.style.left = `${rect.left - 10}px`;
  tenantGuideStage.style.top = `${rect.top - 10}px`;
  tenantGuideStage.style.width = `${rect.width + 20}px`;
  tenantGuideStage.style.height = `${rect.height + 20}px`;
  tenantGuide.style.left = `${rect.left - 20 - tenantGuide.offsetWidth}px`;
  tenantGuide.style.top = `${rect.top - 10}px`;
}

function closeTenantGuide() {
  if (tenantGuide.hidden) return;
  tenantGuide.hidden = true;
  tenantGuideStage.hidden = true;
  document.body.classList.remove('tenant-guide-on');
  window.removeEventListener('resize', placeTenantGuide);
  document.removeEventListener('keydown', onTenantGuideKey);
  tenantGuideOverlay.style.opacity = '0';
  setTimeout(() => {
    tenantGuideOverlay.hidden = true;
    tenantGuideOverlay.style.opacity = '';
  }, 300);
}

function onTenantGuideKey(event) {
  if (event.key === 'Escape') closeTenantGuide();
}

function showTenantGuide() {
  let seen;
  try {
    seen = localStorage.getItem(TENANT_GUIDE_KEY) === 'shown';
    if (!seen) localStorage.setItem(TENANT_GUIDE_KEY, 'shown');
  } catch {
    return;
  }
  if (seen) return;
  tenantGuide.hidden = false;
  tenantGuideStage.hidden = false;
  placeTenantGuide();
  tenantGuideOverlay.hidden = false;
  tenantGuideOverlay.style.opacity = '0';
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!tenantGuideOverlay.hidden) tenantGuideOverlay.style.opacity = '';
  }));
  document.body.classList.add('tenant-guide-on');
  window.addEventListener('resize', placeTenantGuide);
  document.addEventListener('keydown', onTenantGuideKey);
}

$('tenant-guide-close').addEventListener('click', closeTenantGuide);

$('logout').addEventListener('click', async () => {
  await request('POST', '/api/admin/logout').catch(() => {});
  state.session = null;
  state.selected.clear();
  showLogin('');
});

// 设置里几段表单共用的收尾：逐项提示显示到对应输入框下面，其余错误显示在弹窗顶部提示条
function showSettingsError(err) {
  const fieldErrors = err.data?.errors ?? null;
  showFieldErrors(fieldErrors);
  if (err.status !== 401) {
    const fallback = fieldErrors ? '' : messageFor(err, '操作失败，请稍后重试');
    setText('settings-error', fallback);
    if (fallback) flashSettings(fallback, true);
  }
}

// 名称和密码的门槛由服务端给（打开弹窗时取回），页面上的输入框上限和提示文字跟着它走
const rules = {};

// 单位名称上登录页标题，系统名称上顶栏
function applyNames(settings) {
  Object.assign(names, settings);
  $('brand-name').textContent = names.siteName;
  $('login-title').textContent = `${names.orgName}（车管系统）`;
  $('tenant-name').textContent = names.orgName;
  document.title = $('login').hidden ? `车辆管理 - ${names.siteName}` : '登录 - 车管系统';
}

// 账号列表里的操作出错时，服务器把提示放在 errors 里（比如「至少要留一个超级管理员」），取第一条作提示语
function withErrorText(err) {
  const first = err instanceof ApiError ? Object.values(err.data?.errors ?? {})[0] : '';
  return first ? new ApiError(err.status, { ...err.data, message: first }) : err;
}

// 管理员账号列表（只有超级管理员看得到）：支持编辑账号名/权限、重置密码、删除；所有提示直接在设置弹窗内展示
function accountRow(account) {
  const mine = state.session?.username === account.username;
  const row = document.createElement('div');
  row.className = 'account-row';
  const info = document.createElement('div');
  info.className = 'account-info';
  const name = document.createElement('strong');
  name.textContent = account.username + (mine ? '（我）' : '');
  const role = document.createElement('span');
  role.className = 'account-role';
  role.textContent = ROLE_NAMES[account.role] ?? account.role;
  const meta = document.createElement('span');
  meta.className = 'account-meta';
  meta.textContent = `车牌 ${account.vehicles} 条 · ${account.createdAt.slice(0, 10)} 创建`;
  info.append(name, role, meta);
  const actions = document.createElement('div');
  actions.className = 'account-actions';

  // 行内编辑：修改账号名或角色权限（对应后端已有的 PUT /api/admin/accounts/:id）
  const editForm = document.createElement('form');
  editForm.className = 'account-inline-form';
  editForm.hidden = true;
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.value = account.username;
  nameInput.maxLength = rules.usernameLength ?? 32;
  nameInput.placeholder = '账号名';
  nameInput.required = true;
  const roleSelect = document.createElement('select');
  roleSelect.append(new Option('管理员', 'admin'), new Option('超级管理员', 'superadmin'));
  roleSelect.value = account.role;
  const editSave = document.createElement('button');
  editSave.type = 'submit';
  editSave.className = 'btn small primary';
  editSave.textContent = '保存';
  editForm.append(nameInput, roleSelect, editSave);
  editForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const patch = {};
    const nextName = nameInput.value.trim();
    if (nextName && nextName !== account.username) patch.username = nextName;
    if (roleSelect.value !== account.role) patch.role = roleSelect.value;
    if (!Object.keys(patch).length) {
      flashSettings('账号名和权限都没有改动', true);
      return;
    }
    editSave.disabled = true;
    try {
      await request('PUT', `/api/admin/accounts/${account.id}`, patch).catch((err) => { throw withErrorText(err); });
      editForm.hidden = true;
      // 改了自己的权限或账号名：改权限会让登录失效，改账号名同步顶部显示
      if (mine && patch.role) return showLogin('你的权限已变更，请重新登录', 'success');
      if (mine && patch.username) {
        state.session = { ...state.session, username: patch.username };
        $('admin-username').value = patch.username;
        applyRole();
      }
      flashSettings(`已更新账号 ${nextName || account.username}`);
      await Promise.all([loadAccounts(), refresh()]);
    } catch (err) {
      flashSettings(messageFor(err, '更新账号失败，请稍后重试'), true);
    } finally {
      editSave.disabled = false;
    }
  });

  // 重置密码：点一下在这一行下面展开一个输入框
  const reset = document.createElement('form');
  reset.className = 'account-reset';
  reset.hidden = true;
  const input = document.createElement('input');
  input.type = 'password';
  input.autocomplete = 'new-password';
  input.placeholder = `新密码，至少 ${rules.passwordMinLength} 位`;
  input.required = true;
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'btn small primary';
  save.textContent = '保存';
  reset.append(input, save);
  reset.addEventListener('submit', async (event) => {
    event.preventDefault();
    if ([...input.value].length < (rules.passwordMinLength ?? 8)) {
      flashSettings(`密码至少 ${rules.passwordMinLength ?? 8} 位`, true);
      input.focus();
      return;
    }
    save.disabled = true;
    try {
      await request('PUT', `/api/admin/accounts/${account.id}`, { password: input.value }).catch((err) => { throw withErrorText(err); });
      input.value = '';
      reset.hidden = true;
      if (mine) return showLogin('密码已修改，请重新登录', 'success');
      flashSettings(`已给 ${account.username} 重置密码`);
      await loadAccounts();
    } catch (err) {
      flashSettings(messageFor(err, '重置失败，请稍后重试'), true);
    } finally {
      save.disabled = false;
    }
  });

  actions.append(
    actionButton('编辑', () => {
      reset.hidden = true;
      editForm.hidden = !editForm.hidden;
      if (!editForm.hidden) nameInput.focus();
    }),
    actionButton('重置密码', () => {
      editForm.hidden = true;
      reset.hidden = !reset.hidden;
      if (!reset.hidden) input.focus();
    }),
    actionButton('删除', () => askConfirm('删除账号', account.username, '删除后这个人就不能登录了，他录的车牌留着。', async () => {
      try {
        await request('DELETE', `/api/admin/accounts/${account.id}`).catch((err) => { throw withErrorText(err); });
        if (mine) return showLogin('这个账号已经删除', 'success');
        flashSettings('账号已删除');
        await Promise.all([loadAccounts(), refresh()]);
      } catch (err) {
        flashSettings(messageFor(err, '删除账号失败'), true);
      }
    })),
  );
  row.append(info, actions, editForm, reset);
  return row;
}

async function loadAccounts() {
  state.accounts = await request('GET', '/api/admin/accounts');
  $('account-list').replaceChildren(...state.accounts.map(accountRow));
}

async function openSettings() {
  showFieldErrors();
  setText('settings-error', '');
  flashSettings('');
  for (const id of ['current-password', 'new-password', 'new-password-2', 'account-username', 'account-password']) $(id).value = '';
  const { siteName, orgName, username, limits } = await request('GET', '/api/admin/settings');
  Object.assign(rules, limits);
  // 属性名是 maxLength（大写 L）；写成小写只是加了个没用的自定义属性，长度上限不会生效
  $('site-name').maxLength = rules.siteNameLength;
  $('org-name').maxLength = rules.orgNameLength;
  $('account-username').maxLength = rules.usernameLength;
  $('admin-username').maxLength = rules.usernameLength;
  document.querySelector('[data-field-hint="password"]').textContent = `至少 ${rules.passwordMinLength} 位，留空表示不改密码。改了密码后要重新登录。`;
  // 别的窗口里可能改过名称或账号，以服务器上的为准
  state.session = { username, role: state.session.role };
  applyRole();
  selectSettingsTab(state.isSuper ? 'accounts' : 'credentials');
  applyNames({ siteName, orgName });
  $('site-name').value = siteName;
  $('org-name').value = orgName;
  $('admin-username').value = username;
  $('account-role').value = 'admin';
  $('settings-dialog').showModal();
  if (state.isSuper) await loadAccounts().catch((err) => flashSettings(messageFor(err, '账号列表加载失败'), true));
}

$('settings-tabs').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-tab]');
  if (!btn) return;
  showFieldErrors();
  setText('settings-error', '');
  selectSettingsTab(btn.dataset.tab);
});

$('settings').addEventListener('click', () => openSettings().catch((err) => {
  if (err.status !== 401) flash(messageFor(err, '设置加载失败，请刷新页面'), true);
}));

$('name-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  showFieldErrors();
  setText('settings-error', '');
  try {
    applyNames(await request('PUT', '/api/admin/settings', { siteName: $('site-name').value.trim(), orgName: $('org-name').value.trim() }));
    flashSettings('名称已保存');
    flash('名称已保存');
  } catch (err) {
    showSettingsError(err);
  } finally {
    button.disabled = false;
  }
});

// 新建账号出错：各项的提示显示到各自的输入框下面，整条账号的错误显示在弹窗内
function showAccountFormError(err) {
  const errors = err.data?.errors ?? null;
  if (!errors) return flashSettings(messageFor(err, '新建失败，请稍后重试'), true);
  const { account, ...fields } = errors;
  showFieldErrors(Object.fromEntries(Object.entries(fields).map(([key, text]) => [ACCOUNT_FIELDS[key] ?? key, text])));
  if (account) flashSettings(account, true);
}

$('account-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  showFieldErrors();
  setText('settings-error', '');
  try {
    const username = $('account-username').value.trim();
    await request('POST', '/api/admin/accounts', { username, password: $('account-password').value, role: $('account-role').value });
    $('account-username').value = '';
    $('account-password').value = '';
    flashSettings(`已新建账号 ${username}`);
    await loadAccounts();
  } catch (err) {
    showAccountFormError(err);
  } finally {
    button.disabled = false;
  }
});

$('credentials-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  showFieldErrors();
  setText('settings-error', '');
  const newPassword = $('new-password').value;
  try {
    // 先在页面里查一遍，不用等到服务器才发现
    if (newPassword && [...newPassword].length < rules.passwordMinLength) throw new ApiError(400, { errors: { newPassword: `新密码至少 ${rules.passwordMinLength} 位` } });
    if (newPassword && newPassword !== $('new-password-2').value) throw new ApiError(400, { errors: { newPassword2: '两次输入的新密码不一样' } });
    // 管理员不能改账号名，就不传账号这一项
    const body = { currentPassword: $('current-password').value, newPassword };
    if (state.isSuper) body.username = $('admin-username').value.trim();
    await request('POST', '/api/admin/credentials', body);
    for (const id of ['current-password', 'new-password', 'new-password-2']) $(id).value = '';
    state.session = null;
    showLogin('账号或密码已修改，请重新登录', 'success');
  } catch (err) {
    showSettingsError(err);
  } finally {
    button.disabled = false;
  }
});

// 回收站（超级管理员）：查看 30 天内误删的车辆、一键恢复或彻底删除
function renderDeleted() {
  const list = $('deleted-list');
  const rows = state.deleted.map((item) => {
    const row = document.createElement('div');
    row.className = 'deleted-row';
    const info = document.createElement('div');
    info.className = 'deleted-info';
    const title = document.createElement('div');
    title.className = 'deleted-title';
    title.textContent = `${item.plate} · ${item.owner}`;
    const meta = document.createElement('div');
    meta.className = 'deleted-meta';
    meta.textContent = `编号 ${item.token} · 入网 ${item.registeredAt} · 删除于 ${item.deletedAt}`;
    info.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'deleted-actions';
    actions.append(
      actionButton('恢复', async () => {
        try {
          await request('POST', `/api/admin/deleted/${item.id}/restore`);
          flashDeleted(`已恢复车辆 ${item.plate}（编号 ${item.token}）`);
          await Promise.all([loadDeleted(), refresh()]);
        } catch (err) {
          flashDeleted(messageFor(err, '恢复失败，请稍后重试'), true);
        }
      }),
      actionButton('彻底删除', () => askConfirm('彻底删除留底', `${item.plate}（${item.token}）`, '彻底删除后无法再恢复。', async () => {
        try {
          await request('DELETE', `/api/admin/deleted/${item.id}`);
          flashDeleted('已从回收站彻底删除');
          await loadDeleted();
        } catch (err) {
          flashDeleted(messageFor(err, '彻底删除失败'), true);
        }
      })),
    );
    row.append(info, actions);
    return row;
  });
  list.replaceChildren(...rows);
  $('deleted-empty').hidden = rows.length > 0;
  $('recycle-open').textContent = state.deleted.length ? `回收站 (${state.deleted.length})` : '回收站';
}

async function loadDeleted() {
  state.deleted = await request('GET', '/api/admin/deleted');
  renderDeleted();
}

$('recycle-open').addEventListener('click', async () => {
  flashDeleted('');
  $('deleted-dialog').showModal();
  try {
    await loadDeleted();
  } catch (err) {
    flashDeleted(messageFor(err, '回收站加载失败'), true);
  }
});

// 搜索防抖 + 筛选 + 分页 + 批量操作
let searchTimer = 0;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.page = 1;
    render();
  }, 120);
});
$('creator-filter').addEventListener('change', (event) => {
  state.creatorFilter = event.target.value;
  state.page = 1;
  render();
});
$('status-filter').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-status]');
  if (!btn) return;
  state.statusFilter = btn.dataset.status;
  state.page = 1;
  render();
});
$('batch-disable').addEventListener('click', () => batchSetDisabled(true));
$('batch-enable').addEventListener('click', () => batchSetDisabled(false));
$('qr-enable-now').addEventListener('click', (event) => {
  if (state.qr) toggleVehicleStatus(state.qr, event.currentTarget);
});
$('page-prev').addEventListener('click', () => {
  if (state.page > 1) { state.page -= 1; render(); }
});
$('page-next').addEventListener('click', () => {
  state.page += 1;
  render();
});
$('select-all').addEventListener('change', (event) => {
  for (const token of currentPageTokens) {
    if (event.target.checked) state.selected.add(token);
    else state.selected.delete(token);
  }
  render();
});
$('batch-clear').addEventListener('click', () => {
  state.selected.clear();
  render();
});
$('batch-export').addEventListener('click', () => {
  const picked = state.vehicles.filter((v) => state.selected.has(v.token));
  if (picked.length) exportCsv(picked);
});
$('batch-print').addEventListener('click', printSelectedStickers);
$('export-csv').addEventListener('click', () => {
  const matches = filteredVehicles();
  if (!matches.length) return flash('当前没有可导出的车辆', true);
  exportCsv(matches);
});

// 批量导入弹窗
function updateImportSummary() {
  const parsed = parseImportText($('import-text').value);
  $('import-summary').textContent = parsed.length ? `已识别 ${parsed.length} 条记录（入网时间留空将自动填当前时间）` : '请输入或选择 CSV 文件';
}
$('import-open').addEventListener('click', () => {
  $('import-file').value = '';
  $('import-text').value = '';
  $('import-result').hidden = true;
  $('import-result').replaceChildren();
  updateImportSummary();
  $('import-dialog').showModal();
});
$('import-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  $('import-text').value = await file.text();
  updateImportSummary();
});
$('import-text').addEventListener('input', updateImportSummary);
$('import-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const vehicles = parseImportText($('import-text').value);
  if (!vehicles.length) return;
  const btn = $('import-submit');
  btn.disabled = true;
  try {
    const res = await request('POST', '/api/admin/vehicles/batch', { vehicles });
    const box = $('import-result');
    box.replaceChildren();
    const okLine = document.createElement('div');
    okLine.className = 'is-ok';
    okLine.textContent = `成功导入 ${res.created.length} 条${res.failed.length ? `，失败 ${res.failed.length} 条` : ''}`;
    box.append(okLine);
    for (const item of res.failed) {
      const line = document.createElement('div');
      line.className = 'is-fail';
      const detail = Object.values(item.errors ?? {}).join('；');
      line.textContent = `第 ${item.index} 行（${item.plate || '空车牌'}）：${detail}`;
      box.append(line);
    }
    box.hidden = false;
    if (res.created.length) {
      flash(`已批量导入 ${res.created.length} 辆车`);
      await refresh();
    }
  } catch (err) {
    const box = $('import-result');
    box.replaceChildren();
    const failLine = document.createElement('div');
    failLine.className = 'is-fail';
    failLine.textContent = messageFor(err, '导入失败，请检查格式后重试');
    box.append(failLine);
    box.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

$('add').addEventListener('click', () => openEditor(null));
$('plate').addEventListener('input', checkDuplicatePlate);
$('fill-now').addEventListener('click', () => { $('registeredAt').value = localNowInputValue(); });

$('editor-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  showFieldErrors();
  setText('editor-error', '');
  const body = { plate: normalizePlate($('plate').value), owner: $('owner').value, registeredAt: $('registeredAt').value, disabled: $('vehicle-disabled').checked };
  try {
    // 车牌号先在页面里查一遍（空、超长、带控制字符），不用等服务器回应
    const plateProblem = plateError(body.plate);
    if (plateProblem) throw new ApiError(400, { errors: { plate: plateProblem } });
    if (state.editing) {
      if (state.isSuper && !$('owner-admin-field').hidden) {
        const chosen = $('owner-admin').value;
        body.adminId = chosen ? Number(chosen) : null;
      }
      await request('PUT', `/api/admin/vehicles/${state.editing.token}`, body);
    } else {
      body.token = $('token').value.trim();
      await request('POST', '/api/admin/vehicles', body);
    }
    $('editor').close();
    flash('已保存');
    await refresh();
  } catch (err) {
    // 400（字段不合法）和 409（标识重复）都带逐项提示，显示到对应输入框下面
    const fieldErrors = err.data?.errors ?? null;
    showFieldErrors(fieldErrors);
    setText('editor-error', fieldErrors ? '' : messageFor(err, '保存失败，请稍后重试'));
  } finally {
    button.disabled = false;
  }
});

$('qr-copy').addEventListener('click', async () => {
  if (!state.qr) return;
  try {
    await navigator.clipboard.writeText(state.qr.url);
    $('qr-copy').textContent = '已复制';
    setTimeout(() => { $('qr-copy').textContent = '复制链接'; }, 1800);
  } catch {
    flash('复制失败，请手动选中链接复制', true);
  }
});
$('qr-download').addEventListener('click', () => downloadPng(state.qr).catch(() => flash('图片生成失败，请重试', true)));
$('qr-sticker').addEventListener('click', () => openSticker(state.qr));

// 贴纸底色、出血与尺寸联动
$('sticker-swatches').addEventListener('click', (event) => {
  const button = event.target.closest('.sticker-swatch');
  if (button) setStickerBackground(button.dataset.color);
});
$('sticker-color').addEventListener('input', (event) => setStickerBackground(event.target.value));
$('sticker-bleed').addEventListener('change', (event) => {
  if (!state.sticker) return;
  state.sticker.bleed = event.target.checked;
  paintSticker();
});
$('sticker-width').addEventListener('input', () => {
  if ($('sticker-lock-ratio').checked) {
    const w = Number($('sticker-width').value);
    if (w > 0) $('sticker-height').value = String(Math.round((w / STICKER_RATIO) * 10) / 10);
  }
  if (state.sticker) $('sticker-hint').textContent = stickerHint(state.sticker.vehicle);
});
$('sticker-height').addEventListener('input', () => {
  if ($('sticker-lock-ratio').checked) {
    const h = Number($('sticker-height').value);
    if (h > 0) $('sticker-width').value = String(Math.round((h * STICKER_RATIO) * 10) / 10);
  }
  if (state.sticker) $('sticker-hint').textContent = stickerHint(state.sticker.vehicle);
});

// 保存和打印要的是高清图：点的时候才现画。先把提示换掉、等它显示出来再画；期间关掉弹窗或换了车，就不动现在的提示
async function stickerFileUrl() {
  const { vehicle, qrFull, logoFull, background, bleed } = state.sticker;
  const reqId = stickerRequest;
  $('sticker-hint').textContent = '正在生成高清图…';
  await new Promise((resolve) => setTimeout(resolve, 30));
  const url = stickerImage(vehicle, qrFull, logoFull, background, STICKER_DPI, bleed);
  if (reqId === stickerRequest) $('sticker-hint').textContent = stickerHint(vehicle);
  return url;
}

$('sticker-download').addEventListener('click', async () => {
  if (!state.sticker) return;
  const { vehicle, background, bleed } = state.sticker;
  const url = await stickerFileUrl();
  // 用的不是默认的红时，文件名里带上颜色
  const preset = STICKER_COLORS.find((color) => color.value === background);
  const colorSuffix = background === STICKER.background ? '' : `-${preset ? preset.name : background.slice(1)}`;
  const bleedSuffix = bleed ? '-方角' : '';
  download(url, `${vehicle.plate}-贴纸${colorSuffix}${bleedSuffix}.png`);
});
// 打印：支持单张原大打印，或多份 A4 拼版打印（带可选裁切参考框）
$('sticker-print').addEventListener('click', async () => {
  if (!state.sticker) return;
  const url = await stickerFileUrl();
  const copies = Math.min(16, Math.max(1, Math.round(Number($('sticker-copies').value) || 1)));
  const { width, height } = stickerPrintSize();
  const cropMarks = $('sticker-crop-marks').checked;
  $('sticker').close();
  triggerPrintUrls(Array.from({ length: copies }, () => url), { width, height, cropMarks });
});

$('confirm-ok').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await state.confirmAction?.();
    $('confirm').close();
  } catch (err) {
    $('confirm').close();
    flash(messageFor(err, '操作失败，请稍后重试'), true);
  } finally {
    button.disabled = false;
  }
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}

(async function boot() {
  let session;
  try {
    session = await request('GET', '/api/admin/session');
  } catch {
    return showLogin('无法连接服务器，请刷新页面', 'error', { sticky: true });
  }
  if (!session.configured) {
    showLogin('尚未设置管理账号', 'error', { sticky: true });
    for (const el of $('login-form').querySelectorAll('input, button')) el.disabled = true;
    return;
  }
  if (!session.authenticated) {
    showLogin('');
    showTenantGuide();
    return;
  }
  state.session = { username: session.username, role: session.role };
  showPanel();
  await refresh();
})();
