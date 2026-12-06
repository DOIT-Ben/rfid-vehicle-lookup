import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ADMIN_USERNAME, createAccounts } from '../src/accounts.mjs';
import { clientIp, createApp, maskName, toPublicVehicle } from '../src/app.mjs';
import { createAuth, hashPassword } from '../src/auth.mjs';
import { openDatabase } from '../src/db.mjs';
import { importLegacyJson } from '../src/legacy.mjs';
import { DEFAULT_ORG_NAME, DEFAULT_SITE_NAME, createSettings } from '../src/settings.mjs';
import { createStore } from '../src/store.mjs';
import { WATERMARK_COLOR, drawWatermarkTile, renderSealDataUrl, renderSealSvg } from '../public/graphics.js';
import { STICKER, STICKER_COLORS, TEXT_FAMILY, drawSticker } from '../public/sticker.js';

const PASSWORD = 'correct-horse-battery';
const ADMIN_PASSWORD = 'admin-passphrase';
const SEED = [
  { token: '7KQ2M4XA', plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56' },
  { token: 'M2RD9P6L', plate: '京AKT2358', owner: '李海涛', registeredAt: '2026-03-18 09:27:41' },
];
// 超级管理员登录后看到的全部车牌：旧记录没有人认领，录入人是 null
const ALL = (vehicles) => vehicles.map((vehicle) => ({ ...vehicle, createdBy: null, disabled: false, url: `http://cards.example/#/mobile/rfidInfo?uuid=${vehicle.token}` }));
const JSON_TYPE = { 'Content-Type': 'application/json' };
const running = [];

// 每组用例用独立的数据目录：旧版的两个 JSON 文件加一个数据库，限流计数也各自一份，互不干扰
async function startApp({ vehicles = SEED, password = PASSWORD, settings: preset, limits = {}, publicBaseUrl = 'http://cards.example' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rfid-test-'));
  const file = join(dir, 'vehicles.json');
  if (vehicles) await writeFile(file, JSON.stringify({ vehicles }));
  const settingsFile = join(dir, 'settings.json');
  if (preset) await writeFile(settingsFile, JSON.stringify(preset));
  // 和 server.mjs 的启动顺序一样：开库、搬旧文件、建管理员、读设置
  const db = await openDatabase(join(dir, 'vehicles.db'));
  importLegacyJson(db, { vehiclesFile: file, settingsFile });
  // 账号存取只有一份，登录校验和接口共用
  const accounts = createAccounts(db);
  const auth = await createAuth({
    db,
    accounts,
    bootstrap: { username: DEFAULT_ADMIN_USERNAME, password },
    secureCookies: publicBaseUrl.startsWith('https://'),
  });
  const server = createApp({ store: createStore(db), auth, accounts, settings: createSettings(db), publicBaseUrl, limits });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  running.push({ server, dir, db });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, body, cookie = '') => fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : JSON_TYPE), ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // 登录一次，返回响应和带会话 cookie 的字符串；账号或密码错时 cookie 为空
  const login = async (candidate = PASSWORD, username = DEFAULT_ADMIN_USERNAME) => {
    const res = await call('POST', '/api/admin/login', { username, password: candidate });
    const [setCookie = ''] = res.headers.getSetCookie();
    return { res, cookie: setCookie.split(';')[0], setCookie };
  };
  // 相当于重启：同一个数据库重新建管理员、重新读设置（旧文件这时不会再搬）
  const restart = async (bootstrapPassword = password) => {
    const next = await createAuth({ db, accounts, bootstrap: { username: DEFAULT_ADMIN_USERNAME, password: bootstrapPassword } });
    return { auth: next, settings: createSettings(db) };
  };
  return { base, call, login, file, settingsFile, db, restart, rows: (sql, ...params) => db.prepare(sql).all(...params) };
}

// 超级管理员新建一个管理员账号，再登进去，返回他的 cookie
async function addAdmin(app, username = 'zhangsan', password = ADMIN_PASSWORD, role = 'admin') {
  const { cookie } = await app.login();
  const res = await app.call('POST', '/api/admin/accounts', { username, password, role }, cookie);
  assert.equal(res.status, 201, '超级管理员新建账号');
  return { ...await app.login(password, username), account: await res.json() };
}

after(async () => {
  await Promise.all(running.map(async ({ server, dir, db }) => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    await rm(dir, { recursive: true, force: true });
  }));
});

let shared;
const main = () => (shared ??= startApp());

test('查询页和管理页可打开，带安全响应头', async () => {
  const { base } = await main();
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const homeHtml = await page.text();
  // 查询页照官方核验页做：标题固定，没有名称栏，也不带系统名称和徽标
  assert.match(homeHtml, /<title>RFID信息 - 车管系统<\/title>/);
  assert.match(homeHtml, /<meta name="viewport" content="width=device-width, initial-scale=1\.0, minimum-scale=1\.0, maximum-scale=1\.0, user-scalable=no">/);
  assert.match(homeHtml, /<div id="app">\s*<div class="contentBox">\s*<div class="card-box">\s*<div class="card-line"><div class="label">车牌号<\/div><div class="value" id="plate"><\/div><\/div>\s*<div class="card-line"><div class="label">车主姓名<\/div><div class="value" id="owner"><\/div><\/div>\s*<div class="card-line"><div class="label">入网时间<\/div><div class="value" id="time"><\/div><\/div>\s*<div class="card-line"><div class="label">防伪图片<\/div><div class="value" id="seal"><\/div><\/div>/);
  assert.equal(homeHtml.includes('brand-bar'), false, '查询页顶部没有名称栏');
  assert.equal(homeHtml.includes(DEFAULT_SITE_NAME), false);
  assert.equal(/\/logo\.(png|svg)/.test(homeHtml), false, '查询页上没有徽标');
  // 官方二维码的路径直接打出来（不带井号）也是这一页
  const byPath = await fetch(`${base}/mobile/rfidInfo?uuid=7KQ2M4XA`);
  assert.equal(byPath.status, 200);
  assert.equal(await byPath.text(), homeHtml);
  for (const name of ['content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'cache-control']) {
    assert.ok(page.headers.get(name), name);
  }
  const admin = await fetch(`${base}/admin`);
  assert.equal(admin.status, 200);
  const adminHtml = await admin.text();
  assert.match(adminHtml, /<title>车辆管理 - 非机动车车辆管理系统<\/title>/);
  assert.match(adminHtml, /class="brand" href="\/"><img [^>]*><span id="brand-name">非机动车车辆管理系统<\/span><\/a>/);
  // 徽标：矢量文件（后台顶栏与贴纸共用），校验为纯净 SVG（不含脚本与外链事件）
  const logo = await fetch(`${base}/logo.svg`);
  assert.equal(logo.status, 200);
  assert.match(logo.headers.get('content-type'), /^image\/svg\+xml/);
  assert.equal(logo.headers.get('x-content-type-options'), 'nosniff');
  const logoText = await logo.text();
  assert.match(logoText, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 256 256">/);
  assert.equal(/<script|\son[a-z]+=/i.test(logoText), false, '徽标里不能带脚本');
  assert.equal((await fetch(`${base}/logo.png`)).status, 404, '旧的 PNG 徽标不再提供');
  // 标签页上的图标两个页面共用
  const icon = await fetch(`${base}/favicon.png`);
  assert.equal(icon.status, 200);
  const iconBytes = Buffer.from(await icon.arrayBuffer());
  assert.equal(iconBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '标签页图标必须是 PNG');
  for (const html of [homeHtml, adminHtml]) assert.match(html, /<link rel="icon" type="image\/png" href="\/favicon\.png">/, '两个页面都带图标');
  // 页面脚本按 id 取元素，id 重复时会取错（设置按钮和弹窗曾经撞过），两个页面的 id 必须唯一
  for (const html of [adminHtml, homeHtml]) {
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(new Set(ids).size, ids.length, `id 重复：${ids.filter((id, index) => ids.indexOf(id) !== index).join(', ')}`);
  }
  for (const file of ['/admin.js', '/admin.css', '/app.js', '/graphics.js', '/plate.js', '/sticker.js', '/styles.css']) {
    assert.equal((await fetch(base + file)).status, 200, file);
  }
  // 贴纸的画法单独一个文件，页面按 import 的路径取它
  assert.match(await (await fetch(`${base}/admin.js`)).text(), /from '\.\/sticker\.js'/);
});

test('管理页是照参考页做的登录页：背景、左侧插画、标题「单位名称（车管系统）」、账号、密码、显示密码的按钮、右上角单位按钮', async () => {
  const { base } = await main();
  const html = await (await fetch(`${base}/admin`)).text();
  assert.match(html, /<section id="login" class="login-page" hidden>/);
  const login = /<section id="login"[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(login, /<img class="wave" src="\/login-bg\.png" alt="" aria-hidden="true">/);
  assert.match(login, /<img src="\/login-illustration\.svg" alt="" width="865\.76" height="682\.89">/);
  assert.match(login, /<h1 id="login-title" class="login-title">示例单位（车管系统）<\/h1>/);
  assert.match(login, /<input id="username" type="text" placeholder="请输入用户名" autocomplete="username"/);
  assert.match(login, /<input id="password" type="password" placeholder="请输入密码" autocomplete="current-password" required>/);
  assert.match(login, /<button id="toggle-password" class="input-suffix" type="button" aria-label="显示密码">/);
  assert.match(login, /<svg id="eye-open"/);
  assert.match(login, /<svg id="eye-closed"/);
  assert.match(login, /<button type="submit" class="login-content-submit"><span>登 录<\/span><\/button>/);
  assert.match(login, /<button id="tenant-button" class="tenant-button" type="button" aria-label="单位"/);
  assert.match(login, /<svg class="tenant-icon"/);
  assert.match(login, /<span id="tenant-name">示例单位<\/span>/);
  // 第一次打开时的引导，对方也有：整页压暗，右上角选单位的按钮亮着，左边一个气泡，文字和对方一字不差
  assert.match(login, /<div id="tenant-guide-overlay" class="tenant-guide-overlay" hidden><\/div>/);
  assert.match(login, /<div id="tenant-guide-stage" class="tenant-guide-stage" hidden><\/div>/);
  assert.match(login, /<div id="tenant-guide" class="tenant-guide" role="dialog" aria-labelledby="tenant-guide-title" aria-describedby="tenant-guide-text" hidden>/);
  assert.match(login, /<div id="tenant-guide-title" class="tenant-guide-title">请选择租户，点击此处<\/div>/);
  assert.match(login, /<div id="tenant-guide-text" class="tenant-guide-description">请选择租户，只需要在第一次使用时进行选择。<\/div>/);
  assert.match(login, /<button id="tenant-guide-close" type="button" class="tenant-guide-close">关闭<\/button>/);
  // 登录页上不放徽标，也不放系统名称
  assert.equal(/\/logo\.(png|svg)/.test(login), false);
  assert.equal(login.includes(DEFAULT_SITE_NAME), false);
  // 登录页不挂在外面那套顶栏里：顶栏整个是藏着的，登录后才出现
  assert.match(html, /<header class="topbar" hidden>/);
  // 设置弹窗里有单位名称和登录账号
  assert.match(html, /<form id="name-form">[\s\S]*?<input id="org-name" autocomplete="off" required>/);
  assert.match(html, /<form id="credentials-form">[\s\S]*?<input id="admin-username" autocomplete="username"/);
  // 权限分级后加的东西：顶栏写明登录的是谁；设置分「管理员账号」「名称」「我的账号和密码」三段（带 Tab 切换）；列表多一栏「录入人」
  assert.match(html, /<span id="whoami" class="whoami"><\/span>/);
  assert.match(html, /<div id="settings-tabs" class="tabs" role="tablist" hidden>/);
  assert.match(html, /<section id="accounts-section" class="settings-section" data-pane="accounts">/);
  assert.match(html, /<form id="account-form">/);
  assert.match(html, /<select id="account-role">\s*<option value="admin">管理员：只能管自己录的车牌<\/option>\s*<option value="superadmin">超级管理员：能看全部车牌、管所有账号<\/option>/);
  assert.match(html, /<section id="names-section" class="settings-section" data-pane="names">/);
  assert.match(html, /<th id="creator-head" class="creator-cell" hidden>录入人<\/th>/);
  // 贴纸：二维码弹窗里有入口，贴纸弹窗里有预览、尺寸微调、方角出血、份数、保存图片、打印；打印用的容器放在弹窗外面
  assert.match(html, /<button type="button" class="btn" id="qr-sticker">制作贴纸<\/button>/);
  assert.match(html, /<dialog id="sticker" class="dialog sticker-dialog">\s*<h2 id="sticker-title">贴纸<\/h2>\s*<div class="sticker-preview"><img id="sticker-image" alt="贴纸预览"><\/div>/);
  assert.match(html, /<div id="sticker-paper" class="sticker-print" hidden><img id="sticker-paper-image" alt="贴纸"><\/div>/);
  const css = await (await fetch(`${base}/admin.css`)).text();
  assert.match(css, /@media print \{\s*body > \*:not\(#sticker-paper\) \{ display: none !important; \}\s*body > #sticker-paper \{ display: block !important; \}\s*\.sticker-print img \{ display: block; width: var\(--sticker-print-w, 90mm\); height: var\(--sticker-print-h, 33mm\); \}/, '打印时页面上只留贴纸区域，默认 90×33 毫米且支持微调');
  assert.match(css, /\.sticker-preview img \{[^}]*aspect-ratio: 90 \/ 33;/);
  assert.match(css, /@page \{ margin: 0; \}/, '打印不留页边距，贴纸从纸的左上角起');
  assert.match(css, /\.sticker-dialog \{ width: min\(640px, calc\(100vw - 32px\)\); \}/, '贴纸弹窗比别的弹窗宽');
  assert.match(login, /\* 温馨提示：建议使用谷歌、Microsoft Edge，版本 79\.0\.1072\.62 及以上浏览器，360浏览器请使用极速模式/, '提示文字和对方一字不差');
  // 三张图是对方的原图：插画是 865.76×682.89 的 SVG，背景是 1920×1080 的 PNG
  const illustration = await (await fetch(`${base}/login-illustration.svg`)).text();
  assert.match(illustration, /viewBox="0 0 865\.76 682\.89"/);
  assert.equal(/<script|\son[a-z]+=/i.test(illustration), false, '插画里不能带脚本');
  for (const [file, size] of [['/login-bg.png', [1920, 1080]]]) {
    const res = await fetch(base + file);
    assert.equal(res.status, 200, file);
    assert.match(res.headers.get('content-type'), /^image\/png$/, file);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], size, file);
  }
});

test('已知 token 返回车辆信息，全名不出接口', async () => {
  const { base } = await main();
  for (const vehicle of SEED) {
    const res = await fetch(`${base}/api/vehicle?t=${vehicle.token}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();
    assert.deepEqual(body, toPublicVehicle(vehicle));
    assert.equal(JSON.stringify(body).includes(vehicle.owner), vehicle.owner.length < 2);
  }
});

test('未知 token 返回 404，缺少 token 返回 400', async () => {
  const { base } = await main();
  assert.equal((await fetch(`${base}/api/vehicle?t=NOPE0000`)).status, 404);
  assert.equal((await fetch(`${base}/api/vehicle`)).status, 400);
  assert.equal((await fetch(`${base}/api/vehicle?t=${'x'.repeat(65)}`)).status, 400);
});

test('旧的公开列表、配置接口、卡片页和改密码的旧接口已下线', async () => {
  const { base } = await main();
  for (const path of ['/api/vehicles', '/api/config', '/cards.html', '/cards.js']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  assert.equal((await fetch(`${base}/api/admin/password`, { method: 'POST', headers: JSON_TYPE, body: '{}' })).status, 404);
});

test('未登录时管理接口一律 401', async () => {
  const { call } = await main();
  const body = { plate: '示例A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' };
  assert.equal((await call('GET', '/api/admin/vehicles')).status, 401);
  assert.equal((await call('POST', '/api/admin/vehicles', body)).status, 401);
  assert.equal((await call('PUT', '/api/admin/vehicles/7KQ2M4XA', body)).status, 401);
  assert.equal((await call('DELETE', '/api/admin/vehicles/7KQ2M4XA')).status, 401);
  assert.equal((await call('PUT', '/api/admin/vehicles/7KQ2M4XA/status', { disabled: true })).status, 401);
  assert.equal((await call('POST', '/api/admin/vehicles/batch-status', { tokens: ['7KQ2M4XA'], disabled: true })).status, 401);
  assert.equal((await call('POST', '/api/admin/credentials', { username: 'x', currentPassword: 'x', newPassword: 'yyyyyyyy' })).status, 401);
  assert.equal((await call('PUT', '/api/admin/settings', { siteName: '车管系统' })).status, 401);
  assert.equal((await call('GET', '/api/admin/vehicles', undefined, 'rvl_session=forged')).status, 401);
  // 未登录的写请求连内容都不读
  assert.equal((await call('PUT', '/api/admin/vehicles/7KQ2M4XA', undefined)).status, 401);
});

test('session 接口报告有没有管理账号、是否已登录；已登录时带上是谁、什么权限', async () => {
  const { base, login } = await main();
  assert.deepEqual(await (await fetch(`${base}/api/admin/session`)).json(), { configured: true, authenticated: false });
  const { cookie } = await login();
  assert.deepEqual(await (await fetch(`${base}/api/admin/session`, { headers: { Cookie: cookie } })).json(), { configured: true, authenticated: true, username: 'admin', role: 'superadmin' });
});

test('密码错或账号错都返回 401 和同一句话，不下发 cookie，故意慢一点回应', async () => {
  const { base, login } = await main();
  for (const [candidate, username] of [['wrong-password', DEFAULT_ADMIN_USERNAME], [PASSWORD, 'wrong-account'], [null, null]]) {
    const started = Date.now();
    const { res } = await login(candidate, username);
    assert.equal(res.status, 401);
    assert.equal(res.headers.getSetCookie().length, 0);
    assert.deepEqual(await res.json(), { error: 'wrong_credentials', message: '账号或密码不正确' });
    assert.ok(Date.now() - started >= 350, '密码错误时应故意延迟再回应');
  }
  assert.equal((await fetch(`${base}/api/admin/vehicles`, { headers: { Cookie: 'rvl_session=' } })).status, 401);
});

test('登录后 cookie 带 HttpOnly 和 SameSite=Strict，回应里说是什么权限；列表含全名和卡片地址', async () => {
  const app = await main();
  const { call } = app;
  const { res, cookie, setCookie } = await app.login();
  assert.equal(res.status, 200);
  // 第一次启动时用环境变量建的那个账号是超级管理员
  assert.deepEqual(await res.json(), { ok: true, username: 'admin', role: 'superadmin' });
  assert.match(setCookie, /^rvl_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/);
  const list = await call('GET', '/api/admin/vehicles', undefined, cookie);
  assert.equal(list.status, 200);
  // 旧记录没有人认领，录入人是 null；只分范围用的录入人编号不给页面
  assert.deepEqual(await list.json(), ALL(SEED));
});

test('新增车辆：标识是 10 打头的 8 位数字、自动生成，时间补秒，数据写进数据库并记下录入人，公开接口脱敏', async () => {
  const app = await main();
  const { cookie } = await app.login();
  const res = await app.call('POST', '/api/admin/vehicles', { plate: '示例A00001', owner: '赵六', registeredAt: '2026-06-01T08:30' }, cookie);
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.match(created.token, /^10\d{6}$/);
  assert.equal(created.registeredAt, '2026-06-01 08:30:00');
  assert.equal(created.createdBy, 'admin');
  const [saved] = app.rows('SELECT token, plate, owner, registered_at, admin_id FROM vehicles WHERE token = ?', created.token);
  assert.deepEqual({ ...saved }, { token: created.token, plate: '示例A00001', owner: '赵六', registered_at: '2026-06-01 08:30:00', admin_id: 1 });
  const publicBody = await (await fetch(`${app.base}/api/vehicle?t=${created.token}`)).json();
  assert.deepEqual(publicBody, { token: created.token, plate: '示例A00001', owner: '赵*', registeredAt: '2026-06-01 08:30:00' });
});

test('连续保存三条，三条都保留', async () => {
  const app = await main();
  const { cookie } = await app.login();
  const tokens = ['FAST0001', 'FAST0002', 'FAST0003'];
  const body = (token, i) => ({ token, plate: `示例A${10001 + i}`, owner: '吴十', registeredAt: '2026-03-03 00:00:00' });
  const results = await Promise.all(tokens.map((token, i) => app.call('POST', '/api/admin/vehicles', body(token, i), cookie)));
  assert.deepEqual(results.map((res) => res.status), [201, 201, 201]);
  const saved = app.rows('SELECT token FROM vehicles').map((row) => row.token);
  for (const token of tokens) assert.ok(saved.includes(token), token);
});

test('新增可指定标识：重复 409，非法 400', async () => {
  const { call, login } = await main();
  const { cookie } = await login();
  const body = { plate: '示例A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' };
  assert.equal((await call('POST', '/api/admin/vehicles', { ...body, token: '7KQ2M4XA' }, cookie)).status, 409);
  for (const token of ['has space', '中文', 'x'.repeat(33), '<script>']) {
    const res = await call('POST', '/api/admin/vehicles', { ...body, token }, cookie);
    assert.equal(res.status, 400, token);
    assert.ok((await res.json()).errors.token, token);
  }
});

test('字段缺失或时间无效返回 400 和逐项提示', async () => {
  const { call, login } = await main();
  const { cookie } = await login();
  const res = await call('POST', '/api/admin/vehicles', { plate: '  ', owner: '', registeredAt: '2026-02-30 00:00:00' }, cookie);
  assert.equal(res.status, 400);
  const { errors } = await res.json();
  assert.deepEqual(Object.keys(errors).sort(), ['owner', 'plate', 'registeredAt']);
  const badTime = await call('POST', '/api/admin/vehicles', { plate: '示例A00001', owner: '钱七', registeredAt: '明天中午' }, cookie);
  assert.equal(badTime.status, 400);
  assert.deepEqual(Object.keys((await badTime.json()).errors), ['registeredAt']);
  assert.equal((await call('POST', '/api/admin/vehicles', { plate: '示例A00001', owner: '钱七', registeredAt: '2026-06-01T08:30:59' }, cookie)).status, 201);
});

test('车牌号不限格式：京A、示例O、带间隔点的都能存，直接调接口写的全角、小写也整理；只有空、超长、带控制字符被拦；老记录改车牌不受限', async () => {
  const legacy = { token: 'OLD00001', plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56' };
  const app = await startApp({ vehicles: [legacy] });
  const { call } = app;
  const { cookie } = await app.login();
  const body = { owner: '钱七', registeredAt: '2026-01-01 00:00:00' };
  for (const [plate, token] of [['京A12345', 'PLATE001'], ['示例O12345', 'PLATE002'], ['粤B·D12345', 'PLATE003']]) {
    const res = await call('POST', '/api/admin/vehicles', { ...body, plate, token }, cookie);
    assert.equal(res.status, 201, plate);
    assert.equal((await res.json()).plate, plate);
  }
  // 页面提交前已整理过，接口自己也会整理，直接调接口写的全角、小写照样能存成规范写法
  const ok = await call('POST', '/api/admin/vehicles', { ...body, plate: ' 京ａ　12345 ', token: 'PLATE004' }, cookie);
  assert.equal(ok.status, 201);
  assert.deepEqual(await ok.json(), { token: 'PLATE004', plate: '京A12345', owner: '钱七', registeredAt: '2026-01-01 00:00:00', createdBy: 'admin', disabled: false, url: 'http://cards.example/#/mobile/rfidInfo?uuid=PLATE004' });
  // 只有空、超过 16 个字符、带控制字符才会被拦
  for (const plate of ['', 'X'.repeat(17), `京${String.fromCharCode(0)}A12345`]) {
    const res = await call('POST', '/api/admin/vehicles', { ...body, plate }, cookie);
    assert.equal(res.status, 400, JSON.stringify(plate));
    assert.deepEqual(Object.keys((await res.json()).errors), ['plate']);
  }
  // 老记录：只改车主能保存，换成别的写法也行
  const keep = await call('PUT', '/api/admin/vehicles/OLD00001', { plate: legacy.plate, owner: '付文山二', registeredAt: legacy.registeredAt }, cookie);
  assert.equal(keep.status, 200);
  assert.equal((await keep.json()).owner, '付文山二');
  const changed = await call('PUT', '/api/admin/vehicles/OLD00001', { plate: '京ALM0108', owner: '付文山二', registeredAt: legacy.registeredAt }, cookie);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).plate, '京ALM0108');
});

test('编辑车辆后公开接口同步，改不存在的返回 404', async () => {
  const app = await main();
  const { cookie } = await app.login();
  const { call, base } = app;
  const body = { plate: '示例A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' };
  await call('POST', '/api/admin/vehicles', { ...body, token: 'EDIT0001' }, cookie);
  const res = await call('PUT', '/api/admin/vehicles/EDIT0001', { plate: '示例A00002', owner: '孙八', registeredAt: '2026-02-02 12:34:56' }, cookie);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { token: 'EDIT0001', plate: '示例A00002', owner: '孙八', registeredAt: '2026-02-02 12:34:56', createdBy: 'admin', disabled: false, url: 'http://cards.example/#/mobile/rfidInfo?uuid=EDIT0001' });
  assert.equal((await (await fetch(`${base}/api/vehicle?t=EDIT0001`)).json()).plate, '示例A00002');
  assert.equal((await call('PUT', '/api/admin/vehicles/NOPE0000', body, cookie)).status, 404);
  assert.equal((await call('PUT', '/api/admin/vehicles/EDIT0001', { plate: '', owner: '孙八', registeredAt: '2026-02-02 12:34:56' }, cookie)).status, 400);
});

test('删除车辆后公开接口 404，重复删除 404，删掉的记录留在留底表里', async () => {
  const app = await main();
  const { cookie } = await app.login();
  const { call, base } = app;
  await call('POST', '/api/admin/vehicles', { token: 'DEL00001', plate: '示例A00003', owner: '周九', registeredAt: '2026-01-01 00:00:00' }, cookie);
  assert.equal((await call('DELETE', '/api/admin/vehicles/DEL00001', undefined, cookie)).status, 200);
  assert.equal((await fetch(`${base}/api/vehicle?t=DEL00001`)).status, 404);
  assert.equal((await call('DELETE', '/api/admin/vehicles/DEL00001', undefined, cookie)).status, 404);
  assert.equal(app.rows('SELECT 1 FROM vehicles WHERE token = ?', 'DEL00001').length, 0);
  assert.deepEqual(app.rows('SELECT plate, owner, registered_at FROM vehicles_deleted WHERE token = ?', 'DEL00001').map((row) => ({ ...row })), [
    { plate: '示例A00003', owner: '周九', registered_at: '2026-01-01 00:00:00' },
  ]);
});

test('退出登录后管理接口 401', async () => {
  const app = await main();
  const { cookie } = await app.login();
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, cookie)).status, 200);
  const logout = await app.call('POST', '/api/admin/logout', undefined, cookie);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.getSetCookie()[0], /^rvl_session=; .*Max-Age=0$/);
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, cookie)).status, 401);
});

test('请求体：类型不对 415，不是 JSON 400，超过 16 KB 413', async () => {
  const app = await main();
  const { base, login } = app;
  const { cookie } = await login();
  const plain = await fetch(`${base}/api/admin/vehicles`, { method: 'POST', headers: { 'Content-Type': 'text/plain', Cookie: cookie }, body: '{}' });
  assert.equal(plain.status, 415);
  const broken = await fetch(`${base}/api/admin/vehicles`, { method: 'POST', headers: { ...JSON_TYPE, Cookie: cookie }, body: '{"plate":' });
  assert.equal(broken.status, 400);
  const big = await app.call('POST', '/api/admin/vehicles', { plate: 'x'.repeat(20_000) }, cookie);
  assert.equal(big.status, 413);
});

test('未知路径和目录穿越 404，方法不对 405 并带 Allow', async () => {
  const { base } = await main();
  for (const path of ['/nope', '/../data/vehicles.json', '/%2e%2e/data/vehicles.json', '/api/vehicle/../../data/vehicles.json', '/api/admin/vehicles/../../x']) {
    assert.equal((await fetch(base + path, { redirect: 'manual' })).status, 404, path);
  }
  const post = await fetch(`${base}/api/vehicle?t=7KQ2M4XA`, { method: 'POST', headers: JSON_TYPE, body: '{}' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
  assert.equal((await fetch(`${base}/api/admin/login`)).status, 405);
  const { cookie } = await (await main()).login();
  const patch = await fetch(`${base}/api/admin/vehicles`, { method: 'PATCH', headers: { ...JSON_TYPE, Cookie: cookie }, body: '{}' });
  assert.equal(patch.status, 405);
  assert.equal(patch.headers.get('allow'), 'GET, POST');
  const readCredentials = await fetch(`${base}/api/admin/credentials`, { headers: { Cookie: cookie } });
  assert.equal(readCredentials.status, 405);
  assert.equal(readCredentials.headers.get('allow'), 'POST');
  const postSettings = await fetch(`${base}/api/admin/settings`, { method: 'POST', headers: { ...JSON_TYPE, Cookie: cookie }, body: '{}' });
  assert.equal(postSettings.status, 405);
  assert.equal(postSettings.headers.get('allow'), 'GET, PUT');
});

test('限流：登录和查询超过每分钟次数返回 429', async () => {
  const app = await startApp({ limits: { loginPerMinute: 2, loginTotalPerMinute: 5, queryPerMinute: 3 } });
  assert.equal((await app.login('wrong')).res.status, 401);
  assert.equal((await app.login('wrong')).res.status, 401);
  const blocked = await app.login('wrong');
  assert.equal(blocked.res.status, 429);
  assert.ok(Number(blocked.res.headers.get('retry-after')) >= 1);
  assert.equal((await app.login()).res.status, 429, '被限流时正确的账号密码也进不来');
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 200);
  const limited = await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) <= 60);
});

test('没有管理账号（数据库里没有、环境变量也没给）：登录 503，管理接口 401，查询照常', async () => {
  const app = await startApp({ password: '' });
  assert.deepEqual(await (await fetch(`${app.base}/api/admin/session`)).json(), { configured: false, authenticated: false });
  assert.equal((await app.login('')).res.status, 503);
  assert.equal((await app.call('GET', '/api/admin/vehicles')).status, 401);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 200);
});

test('没配 PUBLIC_BASE_URL 时，卡片地址按请求头里的主机拼', async () => {
  const app = await startApp({ publicBaseUrl: '' });
  const { cookie } = await app.login();
  const list = await (await app.call('GET', '/api/admin/vehicles', undefined, cookie)).json();
  assert.equal(list[0].url, `${app.base}/#/mobile/rfidInfo?uuid=7KQ2M4XA`);
});

test('来源 IP：公网直连不看 X-Real-IP，只有本机转发的请求才用它', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(clientIp(req('203.0.113.5', { 'x-real-ip': '9.9.9.9' })), '203.0.113.5', '公网直连随手填的头不算');
  assert.equal(clientIp(req('::ffff:203.0.113.5')), '203.0.113.5');
  assert.equal(clientIp(req('127.0.0.1', { 'x-real-ip': '203.0.113.9' })), '203.0.113.9');
  assert.equal(clientIp(req('::1', { 'x-real-ip': '::ffff:198.51.100.7' })), '198.51.100.7');
  assert.equal(clientIp(req('127.0.0.1', { 'x-real-ip': '2001:db8::1' })), '2001:db8::1');
  assert.equal(clientIp(req('127.0.0.1')), '127.0.0.1');
  assert.equal(clientIp(req('127.0.0.1', { 'x-real-ip': 'garbage' })), '127.0.0.1');
});

test('配了 https 对外地址：管理页跳到 https，明文直连管理接口一律 403，查询照常，限流按真实来源分开算', async () => {
  const app = await startApp({ publicBaseUrl: 'https://cards.example', limits: { loginPerMinute: 2 } });
  const { base } = app;
  const front = { 'X-Forwarded-Proto': 'https' };
  // 明文直连（测试客户端从本机连，不带 https 入口的标记）：管理页 302 到 https 地址，查询页和查询接口照常
  const page = await fetch(`${base}/admin`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), 'https://cards.example/admin');
  assert.equal((await fetch(base)).status, 200);
  assert.equal((await fetch(`${base}/api/vehicle?t=7KQ2M4XA`)).status, 200);
  // 明文直连管理接口：密码对不对都是 403，不下发 cookie，也不走密码错误的那段延迟
  for (const password of [PASSWORD, 'wrong-password']) {
    const started = Date.now();
    const res = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: JSON_TYPE, body: JSON.stringify({ username: DEFAULT_ADMIN_USERNAME, password }) });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'https_required');
    assert.equal(res.headers.getSetCookie().length, 0);
    assert.ok(Date.now() - started < 350, '明文请求不该花时间核对密码');
  }
  assert.equal((await fetch(`${base}/api/admin/session`)).status, 403);
  // 经 https 入口：登录和带会话访问正常，二维码地址用 https 前缀
  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { ...JSON_TYPE, ...front, 'X-Real-IP': '203.0.113.9' },
    body: JSON.stringify({ username: DEFAULT_ADMIN_USERNAME, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.getSetCookie()[0], /; Secure/, 'https 下 cookie 带 Secure');
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const list = await fetch(`${base}/api/admin/vehicles`, { headers: { Cookie: cookie, ...front } });
  assert.equal(list.status, 200);
  assert.equal((await list.json())[0].url, 'https://cards.example/#/mobile/rfidInfo?uuid=7KQ2M4XA');
  // 有会话但走明文直连：仍然 403
  assert.equal((await fetch(`${base}/api/admin/vehicles`, { headers: { Cookie: cookie } })).status, 403);
  assert.equal((await fetch(`${base}/api/admin/logout`, { method: 'POST', headers: { Cookie: cookie } })).status, 403);
  // 限流按 X-Real-IP 分开计：来源 A 错两次后被限流，来源 B 不受影响
  const wrong = (ip) => fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { ...JSON_TYPE, ...front, 'X-Real-IP': ip },
    body: JSON.stringify({ username: DEFAULT_ADMIN_USERNAME, password: 'wrong-password' }),
  });
  assert.equal((await wrong('198.51.100.1')).status, 401);
  assert.equal((await wrong('198.51.100.1')).status, 401);
  assert.equal((await wrong('198.51.100.1')).status, 429);
  assert.equal((await wrong('198.51.100.2')).status, 401);
});

test('系统名称和单位名称：默认名写在页面上，登录后可以改，改完立刻生效，名称里的符号会被转义', async () => {
  const app = await startApp();
  const { call } = app;
  const home = async () => (await fetch(app.base)).text();
  const admin = async () => (await fetch(`${app.base}/admin`)).text();
  assert.match(await admin(), /class="brand" href="\/"><img [^>]*><span id="brand-name">非机动车车辆管理系统<\/span><\/a>/);
  assert.match(await admin(), /<h1 id="login-title" class="login-title">示例单位（车管系统）<\/h1>/);
  // 未登录不能读、不能改
  assert.equal((await call('GET', '/api/admin/settings')).status, 401);
  assert.equal((await call('PUT', '/api/admin/settings', { siteName: '车管系统' })).status, 401);
  const { cookie } = await app.login();
  assert.deepEqual(await (await call('GET', '/api/admin/settings', undefined, cookie)).json(), { siteName: DEFAULT_SITE_NAME, orgName: DEFAULT_ORG_NAME, username: DEFAULT_ADMIN_USERNAME, role: 'superadmin', limits: { siteNameLength: 30, orgNameLength: 20, usernameLength: 32, passwordMinLength: 8 } });
  for (const siteName of ['', '   ', '名'.repeat(31), '带\n换行', null, 123]) {
    const res = await call('PUT', '/api/admin/settings', { siteName }, cookie);
    assert.equal(res.status, 400, String(siteName));
    assert.deepEqual(Object.keys((await res.json()).errors), ['siteName']);
  }
  // 单位名称没传就不动；传了就查（系统名称每次都要带）
  assert.deepEqual(await (await call('PUT', '/api/admin/settings', { siteName: '甲', orgName: undefined }, cookie)).json(), { siteName: '甲', orgName: DEFAULT_ORG_NAME });
  for (const orgName of ['', '   ', '名'.repeat(21), '带\n换行', null]) {
    const res = await call('PUT', '/api/admin/settings', { siteName: '甲', orgName }, cookie);
    assert.equal(res.status, 400, String(orgName));
    assert.deepEqual(Object.keys((await res.json()).errors), ['orgName']);
  }
  // 两样都不对时两样都报，一样都不写
  const both = await call('PUT', '/api/admin/settings', { siteName: '', orgName: '' }, cookie);
  assert.equal(both.status, 400);
  assert.deepEqual(Object.keys((await both.json()).errors).sort(), ['orgName', 'siteName']);
  assert.equal(app.rows("SELECT value FROM settings WHERE key = 'orgName'").length, 0);
  // 尖括号和引号会转义，写不进网页结构；首尾空白去掉
  const res = await call('PUT', '/api/admin/settings', { siteName: '  <b>车管</b>&"系统"  ', orgName: '  <i>单位</i>&"甲"  ' }, cookie);
  assert.deepEqual(await res.json(), { siteName: '<b>车管</b>&"系统"', orgName: '<i>单位</i>&"甲"' });
  assert.equal(app.rows("SELECT value FROM settings WHERE key = 'siteName'")[0].value, '<b>车管</b>&"系统"');
  assert.equal(app.rows("SELECT value FROM settings WHERE key = 'orgName'")[0].value, '<i>单位</i>&"甲"');
  // 查询页照官方核验页做，标题固定，系统名称和单位名称都只出现在后台页面上
  assert.doesNotMatch(await home(), /&lt;b&gt;|&lt;i&gt;/);
  const page = await admin();
  assert.match(page, /<span id="brand-name">&lt;b&gt;车管&lt;\/b&gt;&amp;&quot;系统&quot;<\/span>/);
  assert.match(page, /<h1 id="login-title" class="login-title">&lt;i&gt;单位&lt;\/i&gt;&amp;&quot;甲&quot;（车管系统）<\/h1>/);
  assert.match(page, /<span id="tenant-name">&lt;i&gt;单位&lt;\/i&gt;&amp;&quot;甲&quot;<\/span>/);
  assert.match(page, /<title>车辆管理 - &lt;b&gt;车管&lt;\/b&gt;&amp;&quot;系统&quot;<\/title>/);
  assert.equal(page.includes('{{SITE_NAME}}') || page.includes('{{ORG_NAME}}'), false);
});

test('超级管理员改登录账号和密码：要登录、要输对当前密码；改完所有登录失效；数据库里只存哈希', async () => {
  const app = await startApp();
  const { call } = app;
  const body = { username: DEFAULT_ADMIN_USERNAME, currentPassword: PASSWORD, newPassword: 'brand-new-passphrase' };
  // 未登录 401，连内容都不读
  assert.equal((await call('POST', '/api/admin/credentials', body)).status, 401);
  assert.equal((await call('POST', '/api/admin/credentials', undefined)).status, 401);
  const first = await app.login();
  const second = await app.login();
  // 账号不合规
  for (const [username, problem] of [['a', '账号至少 2 位'], ['x'.repeat(33), '账号最多 32 位'], ['has space', '账号里不能有空格或控制字符'], [12345678, '账号至少 2 位']]) {
    const res = await call('POST', '/api/admin/credentials', { ...body, username }, first.cookie);
    assert.equal(res.status, 400, String(username));
    assert.deepEqual((await res.json()).errors, { username: problem });
  }
  // 新密码：太短、太长、不是字符串、和当前相同都不收
  for (const [newPassword, problem] of [['short', '新密码至少 8 位'], ['x'.repeat(129), '新密码最多 128 位'], [12345678, '新密码至少 8 位'], [PASSWORD, '新密码不能和当前密码相同']]) {
    const res = await call('POST', '/api/admin/credentials', { ...body, newPassword }, first.cookie);
    assert.equal(res.status, 400, String(newPassword));
    assert.deepEqual((await res.json()).errors, { newPassword: problem });
  }
  // 账号和密码都没改动
  const same = await call('POST', '/api/admin/credentials', { username: DEFAULT_ADMIN_USERNAME, currentPassword: PASSWORD }, first.cookie);
  assert.equal(same.status, 400);
  assert.deepEqual(await same.json(), { error: 'invalid', errors: { username: '账号和密码都没有改动' } });
  // 当前密码不对：400 并提示到输入框下面（不是会话失效），也故意慢一点回应
  const started = Date.now();
  const wrong = await call('POST', '/api/admin/credentials', { ...body, username: 'demo_admin', currentPassword: 'wrong-password' }, first.cookie);
  assert.equal(wrong.status, 400);
  assert.deepEqual(await wrong.json(), { error: 'invalid', errors: { currentPassword: '当前密码不正确' } });
  assert.equal(wrong.headers.getSetCookie().length, 0);
  assert.ok(Date.now() - started >= 350, '当前密码错误时应故意延迟再回应');
  assert.equal((await call('GET', '/api/admin/vehicles', undefined, first.cookie)).status, 200, '没改成，登录态还在');
  assert.equal((await app.login(PASSWORD)).res.status, 200, '没改成，原账号原密码照常');
  // 改成功：响应清 cookie，两处登录都失效，旧账号和旧密码都登不了，新账号配新密码可以
  const changed = await call('POST', '/api/admin/credentials', { ...body, username: 'demo_admin' }, first.cookie);
  assert.equal(changed.status, 200);
  assert.match(changed.headers.getSetCookie()[0], /^rvl_session=; .*Max-Age=0$/);
  assert.equal((await call('GET', '/api/admin/vehicles', undefined, first.cookie)).status, 401);
  assert.equal((await call('GET', '/api/admin/vehicles', undefined, second.cookie)).status, 401);
  assert.equal((await app.login(PASSWORD)).res.status, 401, '旧密码');
  assert.equal((await app.login('brand-new-passphrase')).res.status, 401, '账号已经换了，旧账号登不了');
  const fresh = await app.login('brand-new-passphrase', 'demo_admin');
  assert.equal(fresh.res.status, 200);
  assert.equal((await (await call('GET', '/api/admin/settings', undefined, fresh.cookie)).json()).username, 'demo_admin');
  // 数据库里只有账号和密码的哈希，没有密码本身
  const stored = JSON.stringify(app.rows('SELECT username, password_hash FROM admins'));
  assert.match(stored, /"username":"demo_admin"/);
  assert.match(stored, /scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}/);
  assert.equal(stored.includes('brand-new-passphrase'), false);
  assert.equal(stored.includes(PASSWORD), false);
  // 只改账号、新密码留空：密码不变
  const renamed = await call('POST', '/api/admin/credentials', { username: 'admin2', currentPassword: 'brand-new-passphrase' }, fresh.cookie);
  assert.equal(renamed.status, 200);
  assert.equal((await app.login('brand-new-passphrase', 'demo_admin')).res.status, 401);
  const again = await app.login('brand-new-passphrase', 'admin2');
  assert.equal(again.res.status, 200);
  // 再改一次密码：当前密码要输现在这个
  assert.equal((await call('POST', '/api/admin/credentials', { currentPassword: PASSWORD, newPassword: 'third-passphrase' }, again.cookie)).status, 400);
  assert.equal((await call('POST', '/api/admin/credentials', { currentPassword: 'brand-new-passphrase', newPassword: 'third-passphrase' }, again.cookie)).status, 200);
  assert.equal((await app.login('third-passphrase', 'admin2')).res.status, 200);
});

test('管理员改自己的密码：要输对当前密码；不能改账号名；改完重新登录还是管理员', async () => {
  const app = await startApp();
  const { cookie } = await addAdmin(app);
  const body = { username: 'zhangsan', currentPassword: ADMIN_PASSWORD, newPassword: 'another-passphrase' };
  // 当前密码不对
  const wrong = await app.call('POST', '/api/admin/credentials', { ...body, currentPassword: 'wrong-password' }, cookie);
  assert.deepEqual(await wrong.json(), { error: 'invalid', errors: { currentPassword: '当前密码不正确' } });
  // 管理员不能改账号名
  const rename = await app.call('POST', '/api/admin/credentials', { ...body, username: 'zhangsan2' }, cookie);
  assert.deepEqual(await rename.json(), { error: 'invalid', errors: { username: '管理员不能改账号名，要改请找超级管理员' } });
  assert.equal((await app.login(ADMIN_PASSWORD, 'zhangsan')).res.status, 200, '没改成，登录态还在');
  // 账号名没传：只改密码。改完登录失效，重新登录还是管理员
  const changed = await app.call('POST', '/api/admin/credentials', { currentPassword: ADMIN_PASSWORD, newPassword: 'another-passphrase' }, cookie);
  assert.equal(changed.status, 200);
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, cookie)).status, 401);
  assert.equal((await app.login(ADMIN_PASSWORD, 'zhangsan')).res.status, 401);
  const again = await app.login('another-passphrase', 'zhangsan');
  assert.deepEqual(await again.res.json(), { ok: true, username: 'zhangsan', role: 'admin' });
  // 账号名传的还是自己的、密码留空：什么都没改
  const none = await app.call('POST', '/api/admin/credentials', { username: 'zhangsan', currentPassword: 'another-passphrase' }, again.cookie);
  assert.deepEqual(await none.json(), { error: 'invalid', errors: { username: '账号和密码都没有改动' } });
});

test('两种权限看车牌：超级管理员看全部并带录入人；管理员只看自己录的，别人的改和删都当没有这条', async () => {
  const app = await startApp();
  const superCookie = (await app.login()).cookie;
  const { cookie: zhangsan } = await addAdmin(app, 'zhangsan');
  const { cookie: lisi } = await addAdmin(app, 'lisi');
  const body = (plate) => ({ plate, owner: '钱七', registeredAt: '2026-01-01 00:00:00' });
  const zhang = await (await app.call('POST', '/api/admin/vehicles', { ...body('示例A00001'), token: 'ZHANG001' }, zhangsan)).json();
  assert.equal(zhang.createdBy, 'zhangsan', '新建时回的录入人是自己');
  await app.call('POST', '/api/admin/vehicles', { ...body('示例A00002'), token: 'LI000001' }, lisi);
  await app.call('POST', '/api/admin/vehicles', { ...body('示例A00003'), token: 'ROOT0001' }, superCookie);
  const tokens = async (cookie) => (await (await app.call('GET', '/api/admin/vehicles', undefined, cookie)).json()).map((vehicle) => vehicle.token);
  assert.deepEqual(await tokens(zhangsan), ['ZHANG001'], '管理员只看到自己录的');
  assert.deepEqual(await tokens(lisi), ['LI000001']);
  assert.deepEqual(await tokens(superCookie), ['7KQ2M4XA', 'M2RD9P6L', 'ZHANG001', 'LI000001', 'ROOT0001'], '超级管理员看全部');
  const all = await (await app.call('GET', '/api/admin/vehicles', undefined, superCookie)).json();
  assert.deepEqual(all.map((vehicle) => vehicle.createdBy), [null, null, 'zhangsan', 'lisi', 'admin'], '每条带录入人的账号名，旧记录没有人');
  assert.equal(all.some((vehicle) => 'adminId' in vehicle), false, '录入人的账号编号不给页面');
  // 管理员改、删别人的（别的管理员的、超级管理员的、没人认领的旧记录）：都是 404，数据不动
  for (const token of ['LI000001', 'ROOT0001', '7KQ2M4XA', 'NOPE0000']) {
    assert.equal((await app.call('PUT', `/api/admin/vehicles/${token}`, body('示例A99999'), zhangsan)).status, 404, token);
    assert.equal((await app.call('DELETE', `/api/admin/vehicles/${token}`, undefined, zhangsan)).status, 404, token);
  }
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 200);
  // 自己录的那条能改
  const edited = await app.call('PUT', '/api/admin/vehicles/ZHANG001', body('示例A00009'), zhangsan);
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).plate, '示例A00009');
  // 扫码查询是公开的，谁录的都查得到
  assert.equal((await (await fetch(`${app.base}/api/vehicle?t=ROOT0001`)).json()).plate, '示例A00003');
});

test('管理员不能改名称、不能管账号：一律 403', async () => {
  const app = await startApp();
  const { cookie, account } = await addAdmin(app);
  const forbidden = async (res) => {
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'forbidden', message: '这件事只有超级管理员能做' });
  };
  await forbidden(await app.call('PUT', '/api/admin/settings', { siteName: '车管系统' }, cookie));
  await forbidden(await app.call('GET', '/api/admin/accounts', undefined, cookie));
  await forbidden(await app.call('POST', '/api/admin/accounts', { username: 'another', password: ADMIN_PASSWORD, role: 'admin' }, cookie));
  await forbidden(await app.call('PUT', `/api/admin/accounts/${account.id}`, { role: 'superadmin' }, cookie));
  await forbidden(await app.call('DELETE', `/api/admin/accounts/${account.id}`, undefined, cookie));
  assert.deepEqual(app.rows('SELECT username, role FROM admins').map((row) => ({ ...row })), [{ username: 'admin', role: 'superadmin' }, { username: 'zhangsan', role: 'admin' }]);
  assert.equal(createSettings(app.db).siteName, DEFAULT_SITE_NAME, '名称没被改');
  // 没登录是 401
  assert.equal((await app.call('GET', '/api/admin/accounts')).status, 401);
  assert.equal((await app.call('POST', '/api/admin/accounts', { username: 'another', password: ADMIN_PASSWORD, role: 'admin' })).status, 401);
});

test('管账号（超级管理员）：列表带车牌数；新建、改账号名/密码/权限、删除；至少留一个超级管理员；删掉管理员后他录的车牌留着', async () => {
  const app = await startApp();
  const { cookie } = await app.login();
  const list = async () => (await app.call('GET', '/api/admin/accounts', undefined, cookie)).json();
  const shape = ['createdAt', 'id', 'role', 'updatedAt', 'username', 'vehicles'];
  const [root] = await list();
  assert.deepEqual(Object.keys(root).sort(), shape, '账号信息里没有密码哈希');
  assert.equal(root.username, 'admin');
  assert.equal(root.role, 'superadmin');
  assert.equal(root.vehicles, 0, '没人认领的旧记录不算在谁的账号上');
  // 新建：账号、密码、权限逐项查
  const bad = await app.call('POST', '/api/admin/accounts', { username: 'a', password: 'short', role: 'boss' }, cookie);
  assert.equal(bad.status, 400);
  assert.deepEqual((await bad.json()).errors, { username: '账号至少 2 位', password: '密码至少 8 位', role: '请选择权限' });
  const taken = await app.call('POST', '/api/admin/accounts', { username: 'admin', password: ADMIN_PASSWORD, role: 'admin' }, cookie);
  assert.deepEqual((await taken.json()).errors, { username: '这个账号已经存在' });
  assert.equal((await list()).length, 1, '没建成的账号不留下');
  const created = await app.call('POST', '/api/admin/accounts', { username: ' zhangsan ', password: ADMIN_PASSWORD, role: 'admin' }, cookie);
  assert.equal(created.status, 201);
  const zhangsan = await created.json();
  assert.deepEqual(Object.keys(zhangsan).sort(), shape);
  assert.equal(zhangsan.username, 'zhangsan');
  assert.equal(zhangsan.role, 'admin');
  assert.equal(zhangsan.vehicles, 0);
  assert.equal(JSON.stringify(zhangsan).includes(ADMIN_PASSWORD), false, '回应里没有密码');
  // 新账号能登录，是管理员；他录一条车，列表里的车牌数跟着变
  const zhang = await app.login(ADMIN_PASSWORD, 'zhangsan');
  assert.deepEqual(await zhang.res.json(), { ok: true, username: 'zhangsan', role: 'admin' });
  await app.call('POST', '/api/admin/vehicles', { token: 'ZHANG001', plate: '示例A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' }, zhang.cookie);
  assert.equal((await list()).find((row) => row.username === 'zhangsan').vehicles, 1);
  // 改：留空的和没变的项不动；全部没变就报没有要改的内容
  const nothing = await app.call('PUT', `/api/admin/accounts/${zhangsan.id}`, { username: '', password: '', role: 'admin' }, cookie);
  assert.deepEqual(await nothing.json(), { error: 'invalid', errors: { account: '没有要改的内容' } });
  const weak = await app.call('PUT', `/api/admin/accounts/${zhangsan.id}`, { password: 'short' }, cookie);
  assert.deepEqual((await weak.json()).errors, { password: '密码至少 8 位' });
  const takenName = await app.call('PUT', `/api/admin/accounts/${zhangsan.id}`, { username: 'admin' }, cookie);
  assert.deepEqual((await takenName.json()).errors, { username: '这个账号已经存在' });
  // 只有一个超级管理员时不能降权
  const demote = await app.call('PUT', `/api/admin/accounts/${root.id}`, { role: 'admin' }, cookie);
  assert.deepEqual((await demote.json()).errors, { role: '至少要留一个超级管理员' });
  // 升成超级管理员、顺手改账号名；改了权限，他的登录失效
  const promoted = await app.call('PUT', `/api/admin/accounts/${zhangsan.id}`, { role: 'superadmin', username: 'zhangsan2' }, cookie);
  assert.equal(promoted.status, 200);
  const after = await promoted.json();
  assert.equal(after.username, 'zhangsan2');
  assert.equal(after.role, 'superadmin');
  assert.equal(after.vehicles, 1);
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, zhang.cookie)).status, 401);
  // 重置密码：旧密码和旧登录都失效，新密码能登录
  const back = await app.login(ADMIN_PASSWORD, 'zhangsan2');
  assert.equal(back.res.status, 200);
  assert.equal((await app.call('PUT', `/api/admin/accounts/${zhangsan.id}`, { password: 'reset-passphrase' }, cookie)).status, 200);
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, back.cookie)).status, 401);
  assert.equal((await app.login(ADMIN_PASSWORD, 'zhangsan2')).res.status, 401);
  const renewed = await app.login('reset-passphrase', 'zhangsan2');
  assert.deepEqual(await renewed.res.json(), { ok: true, username: 'zhangsan2', role: 'superadmin' });
  // 删掉这个账号：他的登录失效，录的车牌留着，录入人一栏变空
  const removed = await app.call('DELETE', `/api/admin/accounts/${zhangsan.id}`, undefined, cookie);
  assert.deepEqual(await removed.json(), { ok: true });
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, renewed.cookie)).status, 401);
  assert.deepEqual((await list()).map((row) => row.username), ['admin']);
  assert.deepEqual((await (await app.call('GET', '/api/admin/vehicles', undefined, cookie)).json()).map((vehicle) => [vehicle.token, vehicle.createdBy]), [['7KQ2M4XA', null], ['M2RD9P6L', null], ['ZHANG001', null]]);
  // 最后一个超级管理员不能删；重复删 404
  const last = await app.call('DELETE', `/api/admin/accounts/${root.id}`, undefined, cookie);
  assert.equal(last.status, 400);
  assert.deepEqual(await last.json(), { error: 'invalid', errors: { account: '至少要留一个超级管理员' } });
  assert.equal((await app.call('DELETE', `/api/admin/accounts/${zhangsan.id}`, undefined, cookie)).status, 404);
  assert.equal((await app.call('PUT', '/api/admin/accounts/999', { role: 'admin' }, cookie)).status, 404);
  // 方法不对 405 并带 Allow
  const patch = await fetch(`${app.base}/api/admin/accounts`, { method: 'PATCH', headers: { ...JSON_TYPE, Cookie: cookie }, body: '{}' });
  assert.equal(patch.status, 405);
  assert.equal(patch.headers.get('allow'), 'GET, POST');
  const postOne = await fetch(`${app.base}/api/admin/accounts/${root.id}`, { method: 'POST', headers: { ...JSON_TYPE, Cookie: cookie }, body: '{}' });
  assert.equal(postOne.status, 405);
  assert.equal(postOne.headers.get('allow'), 'PUT, DELETE');
  // 数据库里只有账号、权限和密码的哈希，没有密码本身
  const stored = JSON.stringify(app.rows('SELECT username, password_hash, role FROM admins'));
  assert.match(stored, /"username":"admin","password_hash":"scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}"/);
  for (const secret of [PASSWORD, ADMIN_PASSWORD, 'reset-passphrase']) assert.equal(stored.includes(secret), false, '密码不落库');
});

test('管账号的规则在服务器上直接改库也一样：改了密码或权限、删了账号，正在登录的人立刻失效', async () => {
  const app = await startApp();
  const { cookie } = await addAdmin(app);
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, cookie)).status, 200);
  // 相当于 tools/accounts.mjs 做的事：直接改账号表，不经过接口，服务不用重启
  app.db.prepare("UPDATE admins SET role = 'superadmin' WHERE username = 'zhangsan'").run();
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, cookie)).status, 401, '改了权限，登录失效');
  const again = await app.login(ADMIN_PASSWORD, 'zhangsan');
  assert.deepEqual(await again.res.json(), { ok: true, username: 'zhangsan', role: 'superadmin' });
  app.db.prepare("DELETE FROM admins WHERE username = 'zhangsan'").run();
  assert.equal((await app.call('GET', '/api/admin/vehicles', undefined, again.cookie)).status, 401, '删了账号，登录失效');
});

test('改过的账号和密码重启后仍然生效；删光数据库里的账号再重启，用环境变量里的密码重新建一个超级管理员', async () => {
  const app = await startApp();
  const { cookie } = await app.login();
  assert.equal((await app.call('POST', '/api/admin/credentials', { username: 'demo_admin', currentPassword: PASSWORD, newPassword: 'after-restart-pass' }, cookie)).status, 200);
  // 重启：同一个数据库重新读一遍，新建 auth
  const restarted = await app.restart();
  assert.equal(restarted.auth.bootstrapped, false);
  assert.equal((await restarted.auth.checkLogin('demo_admin', 'after-restart-pass'))?.username, 'demo_admin');
  assert.equal(await restarted.auth.checkLogin(DEFAULT_ADMIN_USERNAME, PASSWORD), null);
  // 兜底：在服务器上删光账号再重启，用环境变量里的密码重新建号（还是超级管理员）
  app.db.prepare('DELETE FROM admins').run();
  const back = await app.restart();
  assert.equal(back.auth.bootstrapped, true);
  assert.equal((await back.auth.checkLogin(DEFAULT_ADMIN_USERNAME, PASSWORD))?.role, 'superadmin');
  assert.equal(await back.auth.checkLogin('demo_admin', 'after-restart-pass'), null);
});

test('第一次用数据库启动：旧文件里的名称和改过的密码搬进来，账号固定为 admin，是超级管理员', async () => {
  const app = await startApp({ settings: { siteName: '设置文件里的名称', adminPassword: await hashPassword('stored-passphrase') } });
  assert.match(await (await fetch(`${app.base}/admin`)).text(), /<title>车辆管理 - 设置文件里的名称<\/title>/);
  assert.equal((await app.login(PASSWORD)).res.status, 401, '后台改过的密码优先于环境变量里的');
  assert.equal((await app.login('stored-passphrase')).res.status, 200);
  // 环境变量里的密码这时只是兜底，没被写成管理员
  assert.deepEqual(app.rows('SELECT username, role FROM admins').map((row) => ({ ...row })), [{ username: DEFAULT_ADMIN_USERNAME, role: 'superadmin' }]);
});

test('改账号密码和登录共用每分钟次数，当前密码错太多次两边都被限流', async () => {
  const app = await startApp({ limits: { loginPerMinute: 3 } });
  const { cookie } = await app.login();
  const wrong = () => app.call('POST', '/api/admin/credentials', { username: 'demo_admin', currentPassword: 'wrong-password', newPassword: 'another-passphrase' }, cookie);
  for (let i = 0; i < 3; i++) assert.equal((await wrong()).status, 400);
  const blocked = await wrong();
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  assert.equal((await app.login(PASSWORD)).res.status, 429, '登录也被限流');
});

test('防伪图由 token 决定：白底、三排圆环、连续波纹、叠印无白边，支持非汉字开头与长车牌自适应缩放', () => {
  const a = renderSealSvg('京ALM0107', '7KQ2M4XA');
  assert.equal(a, renderSealSvg('京ALM0107', '7KQ2M4XA'));
  assert.notEqual(a, renderSealSvg('京ALM0107', 'M2RD9P6L'));
  assert.match(a, /width="428" height="72" viewBox="0 0 428 72"/);
  assert.match(a, /<rect width="428" height="72" fill="#ffffff"\/>/, '白底防伪图，全屏预览不镂空');
  assert.match(a, />ALM0107<\/text>/);
  assert.equal(a.includes('stroke="#fff"'), false, '去掉生硬白色文字描边');
  assert.match(a, /mix-blend-mode:multiply/, '射线与波纹叠印在文字之上');
  // 上中下三排圆环各 15 个
  assert.equal((a.match(/cy="10\.78" r="10\.4"/g) ?? []).length, 15);
  assert.equal((a.match(/cy="39\.2" r="10\.4"/g) ?? []).length, 15);
  assert.equal((a.match(/cy="67\.6" r="10\.4"/g) ?? []).length, 15);
  assert.match(a, /<circle cx="11\.36" cy="10\.78" r="10\.4"/);
  // 前导汉字生成方框，紧跟在牌号主体左侧；非汉字开头不画多余方框
  assert.match(a, /<rect x="[\d.]+" y="[\d.]+" width="16\.3" height="32\.2"/);
  const boxX = Number(a.match(/<rect x="([\d.]+)"/)[1]);
  assert.equal(a.match(/<text x="([\d.]+)"/)[1], String(Math.round((boxX + 16.3 + 7.4) * 100) / 100), '牌号紧跟在方框右边');
  const noCjk = renderSealSvg('DEMO-12345', 'ABCDEFGH');
  assert.match(noCjk, />DEMO-12345<\/text>/);
  assert.equal((noCjk.match(/<rect /g) ?? []).length, 1, '非汉字开头只有白底矩形，不画多余豆腐块');
  // 超宽 16 位车牌自动缩放不截断
  const longSeal = renderSealSvg('京AMMMMMMMMMMMMMMM', 'ABCDEFGH');
  const longSize = Number(longSeal.match(/font-size="([\d.]+)"/)[1]);
  const longBoxX = Number(longSeal.match(/<rect x="([\d.]+)"/)[1]);
  assert.ok(longSize < 37.6, `超宽车牌应自动缩小字号，实际 ${longSize}`);
  assert.ok(longBoxX >= 10, `超宽车牌左边距不截断，实际 x=${longBoxX}`);
  // 两条连续正弦线、一束过同一点附近的直线
  assert.equal((a.match(/<polyline /g) ?? []).length, 2);
  assert.equal(a.includes('stroke-dasharray'), false, '连续实线波纹');
  assert.equal((a.match(/stroke="url\(#ray\)"/g) ?? []).length, 14);
  assert.match(renderSealSvg('示例B23456', 'ABCDEFGH'), />B23456<\/text>/);
  assert.match(renderSealSvg('示例<x>&"', 'ABCDEFGH'), />&lt;x&gt;&amp;&quot;<\/text>/, '牌号里的符号会转义');
  assert.match(renderSealDataUrl('示例A12345', 'ABCDEFGH'), /^data:image\/svg\+xml;charset=utf-8,%3Csvg/);
});

test('水印：210 像素见方的一块，逆时针转 20 度，牌号和时间分两行画在 52 和 78 的高度，绿色半透明', () => {
  const calls = [];
  const ctx = new Proxy({}, {
    get: (_, key) => (...args) => calls.push([key, ...args]),
    set: (_, key, value) => { calls.push([`=${key}`, value]); return true; },
  });
  const canvas = { width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,AAAA' };
  assert.equal(drawWatermarkTile(canvas, '京ALM0107#2026-10-31 10:42:13'), 'data:image/png;base64,AAAA');
  assert.deepEqual([canvas.width, canvas.height], [210, 210]);
  assert.ok(Math.abs(calls.find(([key]) => key === 'rotate')[1] + 20 * Math.PI / 180) < 1e-12);
  assert.deepEqual(calls.filter(([key]) => key.startsWith('=')), [['=font', '18px Vedana'], ['=fillStyle', WATERMARK_COLOR], ['=textBaseline', 'middle']]);
  assert.deepEqual(calls.filter(([key]) => key === 'fillText'), [['fillText', '', 21, 26], ['fillText', '京ALM0107', 21, 52], ['fillText', '2026-10-31 10:42:13', 21, 78]]);
});

test('姓名脱敏保留姓氏', () => {
  assert.equal(maskName('付文山'), '付**');
  assert.equal(maskName('李四'), '李*');
  assert.equal(maskName('王'), '王');
});

test('贴纸：90×33 毫米、红底圆角；左边白块里放二维码，下面写编号；中间白色圆底上放徽标，下面两行字', () => {
  assert.deepEqual([STICKER.width, STICKER.height], [90, 33]);
  // 画布大小跟清晰度走：每英寸 300 像素是 1063×390（旧版）；现在保存和打印用每英寸 1200 像素（4252×1559），弹窗预览用 600（2126×780）
  const scale = 300 / 25.4;
  assert.deepEqual([Math.round(STICKER.width * scale), Math.round(STICKER.height * scale)], [1063, 390]);
  assert.deepEqual([Math.round(STICKER.width * 1200 / 25.4), Math.round(STICKER.height * 1200 / 25.4)], [4252, 1559]);
  assert.deepEqual([Math.round(STICKER.width * 600 / 25.4), Math.round(STICKER.height * 600 / 25.4)], [2126, 780]);
  const calls = [];
  const ctx = new Proxy({}, {
    get: (_, key) => (...args) => calls.push([key, ...args]),
    set: (_, key, value) => { calls.push([`=${key}`, value]); return true; },
  });
  const qr = { tag: 'qr' };
  const logo = { tag: 'logo' };
  const mm = (value) => Math.round(value * 1000) / 1000;
  drawSticker(ctx, { token: '10008788', qr, logo }, scale);
  const at = (key) => calls.filter(([name]) => name === key).map(([, ...args]) => args.map((arg) => (typeof arg === 'number' ? mm(arg) : arg)));
  // 画的东西按先后：先设图片取样质量，然后红底圆角矩形、白块、二维码、编号、白圆、徽标、两行字；中间夹着换底色、对齐和字体
  assert.deepEqual(calls.map(([name]) => name), [
    '=imageSmoothingQuality', '=fillStyle', 'beginPath', 'moveTo', 'arcTo', 'arcTo', 'arcTo', 'arcTo', 'closePath', 'fill',
    '=fillStyle', 'fillRect', 'drawImage',
    '=fillStyle', '=textAlign', '=textBaseline', '=font', 'fillText',
    '=fillStyle', 'beginPath', 'arc', 'fill', 'drawImage',
    '=fillStyle', '=font', 'fillText', 'fillText',
  ]);
  // 底色、白块、黑字、白圆、黑字
  assert.deepEqual(at('=fillStyle'), [[STICKER.background], ['#fff'], ['#000'], ['#fff'], ['#000']]);
  // 圆角 2 毫米
  const W = mm(STICKER.width * scale);
  const H = mm(STICKER.height * scale);
  const R = mm(STICKER.radius * scale);
  assert.deepEqual(at('moveTo'), [[R, 0]]);
  assert.deepEqual(at('arcTo'), [[W, 0, W, H, R], [W, H, 0, H, R], [0, H, 0, 0, R], [0, 0, W, 0, R]]);
  // 二维码白块：左上角离左边 1.1 毫米、离上边 9.7 毫米，16.1×19.1 毫米；二维码图片在白块里左右居中，离上沿 0.5 毫米
  const { x, y, width, height, size, top } = STICKER.qr;
  assert.deepEqual(at('fillRect'), [[mm(x * scale), mm(y * scale), mm(width * scale), mm(height * scale)]]);
  assert.deepEqual(at('drawImage'), [
    [qr, mm((x + (width - size) / 2) * scale), mm((y + top) * scale), mm(size * scale), mm(size * scale)],
    [logo, mm((STICKER.logo.x - STICKER.logo.size / 2) * scale), mm((STICKER.logo.y - STICKER.logo.size / 2) * scale), mm(STICKER.logo.size * scale), mm(STICKER.logo.size * scale)],
  ]);
  assert.deepEqual(at('arc'), [[mm(STICKER.logo.x * scale), mm(STICKER.logo.y * scale), mm(STICKER.logo.size / 2 * scale), 0, mm(Math.PI * 2)]]);
  // 文字：编号 2.7 毫米粗体 Arial，带 maxWidth 限制防溢出；两行字行距大于字号避免打印粘连
  assert.ok(STICKER.text.lineHeight > STICKER.text.size, '双行文字行距应大于字号避免粘连');
  assert.deepEqual(at('=textAlign'), [['center']]);
  assert.deepEqual(at('=textBaseline'), [['middle']]);
  assert.deepEqual(at('=font'), [
    [`bold ${STICKER.number.size * scale}px ${STICKER.number.family}`],
    [`bold ${STICKER.text.size * scale}px ${TEXT_FAMILY}`],
  ]);
  assert.deepEqual(at('fillText'), [
    ['10008788', mm((x + width / 2) * scale), mm((y + top + size + (height - top - size) / 2) * scale), mm((width - STICKER.number.paddingX * 2) * scale)],
    ...STICKER.text.lines.map((line, index) => [line, mm(STICKER.text.x * scale), mm((STICKER.text.y + index * STICKER.text.lineHeight) * scale)]),
  ]);
  // 编号在二维码下面的那一截里，两行字都在徽标下面、标签里面
  const numberY = y + top + size + (height - top - size) / 2;
  assert.ok(numberY > y + top + size && numberY < y + height, `编号中心 ${numberY}`);
  const firstLine = STICKER.text.y;
  const lastLine = STICKER.text.y + (STICKER.text.lines.length - 1) * STICKER.text.lineHeight;
  assert.ok(firstLine - STICKER.text.size / 2 > STICKER.logo.y + STICKER.logo.size / 2, '首行字不压到徽标');
  assert.ok(lastLine + STICKER.text.size / 2 < STICKER.height, '最后一行不出标签');
  // 换一个比例（每毫米 10 像素）位置关系不变
  calls.length = 0;
  drawSticker(ctx, { token: '10008788', qr, logo }, 10);
  assert.deepEqual(at('fillRect'), [[11, 97, 161, 191]]);
  assert.deepEqual(at('drawImage'), [[qr, 17, 102, 149, 149], [logo, 329.5, 34.5, 209, 209]]);
  // 方角出血模式：底色直接填满整张矩形，不裁圆角
  calls.length = 0;
  drawSticker(ctx, { token: '10008788', qr, logo, bleed: true }, 10);
  assert.deepEqual(at('fillRect'), [[0, 0, 900, 330], [11, 97, 161, 191]]);
  assert.equal(calls.some(([name]) => name === 'arcTo'), false, '方角出血模式不画圆角');
  // 底色可以换：默认是现成颜色里的第一个（红，照实物标签照片量的）；传了 background 就用传的，其余画法不变
  assert.deepEqual(STICKER_COLORS.map((color) => [color.name, color.value]), [['红色', '#f12726'], ['绿色', '#1aa64b']]);
  assert.equal(STICKER.background, STICKER_COLORS[0].value);
  calls.length = 0;
  drawSticker(ctx, { token: '10008788', qr, logo, background: STICKER_COLORS[1].value }, scale);
  assert.deepEqual(at('=fillStyle'), [[STICKER_COLORS[1].value], ['#fff'], ['#000'], ['#fff'], ['#000']]);
});

test('贴纸弹窗带底色选择：现成颜色的容器（圆点由脚本照清单生成）、自定义取色器，每次打开回到默认的红', async () => {
  const { base } = await main();
  const html = await (await fetch(`${base}/admin`)).text();
  assert.match(html, /<div id="sticker-swatches" class="sticker-swatches" role="group" aria-label="现成的底色"><\/div>/);
  assert.match(html, /<input type="color" id="sticker-color" value="#f12726" aria-label="自定义底色">/);
  const script = await (await fetch(`${base}/admin.js`)).text();
  assert.match(script, /import \{ STICKER, STICKER_COLORS, drawSticker \} from '\.\/sticker\.js'/);
  assert.match(script, /button\.setAttribute\('aria-pressed', String\(color\.value === background\)\)/);
  assert.match(script, /\$\('sticker-color'\)\.addEventListener\('input', \(event\) => setStickerBackground\(event\.target\.value\)\)/);
  assert.match(script, /state\.sticker = \{ vehicle, qr, qrFull, logo, logoFull, background: STICKER\.background, bleed: false, url: '' \}/);
  // 清晰度（2026-12-06）：保存和打印每英寸 1200 像素、预览 600；二维码和徽标的图片都按它在贴纸上的边长生成，不靠放大；高清图点保存或打印时才现画
  assert.match(script, /const STICKER_DPI = 1200;\r?\nconst STICKER_PREVIEW_DPI = 600;/);
  assert.ok(script.includes(`.replace('<svg ', \`<svg width="\${size}" height="\${size}" \`)`), '二维码图片按它在贴纸上的边长生成');
  assert.ok(script.includes('qrImage(vehicle.url, qrSize(STICKER_PREVIEW_DPI)), qrImage(vehicle.url, qrSize(STICKER_DPI)),'), '预览和高清各准备一张二维码');
  assert.ok(script.includes(`logoSvg ??= fetch('/logo.svg')`), '徽标用矢量文件');
  assert.ok(script.includes(`(await logoSvg).replace('<svg ', \`<svg width="\${size}" height="\${size}" \`)`), '徽标图片按它在贴纸上的边长生成');
  assert.ok(script.includes('logoImage(logoSize(STICKER_PREVIEW_DPI)), logoImage(logoSize(STICKER_DPI))'), '预览和高清各准备一张徽标');
  assert.equal(script.includes('/logo.png'), false);
  assert.ok(script.includes('state.sticker.url = stickerImage(vehicle, qr, logo, background, STICKER_PREVIEW_DPI, bleed);'), '弹窗里预览用小图');
  assert.ok(script.includes('const url = stickerImage(vehicle, qrFull, logoFull, background, STICKER_DPI, bleed);'), '保存和打印现画高清图');
});

test('回收站（超级管理员专属）：查看误删记录、一键恢复、标识冲突 409、彻底清除；普通管理员一律 403', async () => {
  const app = await startApp();
  const superCookie = (await app.login()).cookie;
  const { cookie: adminCookie } = await addAdmin(app, 'zhangsan');
  // 删除一条初始车辆
  assert.equal((await app.call('DELETE', '/api/admin/vehicles/7KQ2M4XA', undefined, superCookie)).status, 200);
  // 普通管理员不能访问回收站
  assert.equal((await app.call('GET', '/api/admin/deleted', undefined, adminCookie)).status, 403);
  const deletedList = await (await app.call('GET', '/api/admin/deleted', undefined, superCookie)).json();
  assert.equal(deletedList.length, 1);
  assert.equal(deletedList[0].token, '7KQ2M4XA');
  assert.equal(deletedList[0].plate, '京ALM0107');
  assert.equal((await app.call('POST', `/api/admin/deleted/${deletedList[0].id}/restore`, undefined, adminCookie)).status, 403);
  assert.equal((await app.call('DELETE', `/api/admin/deleted/${deletedList[0].id}`, undefined, adminCookie)).status, 403);
  // 若标识被占用，恢复返回 409
  assert.equal((await app.call('POST', '/api/admin/vehicles', { token: '7KQ2M4XA', plate: '占位车', owner: '占', registeredAt: '2026-06-01 00:00:00' }, superCookie)).status, 201);
  assert.equal((await app.call('POST', `/api/admin/deleted/${deletedList[0].id}/restore`, undefined, superCookie)).status, 409);
  // 删掉占位车后，原记录可恢复，公开查询随之恢复
  assert.equal((await app.call('DELETE', '/api/admin/vehicles/7KQ2M4XA', undefined, superCookie)).status, 200);
  const restoredRes = await app.call('POST', `/api/admin/deleted/${deletedList[0].id}/restore`, undefined, superCookie);
  assert.equal(restoredRes.status, 200);
  const restored = await restoredRes.json();
  assert.equal(restored.plate, '京ALM0107');
  assert.equal(restored.createdBy, 'admin');
  assert.equal((await (await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).json()).plate, '京ALM0107');
  // 留底中还剩刚才删掉的占位车，彻底清除后列表清空
  const remaining = await (await app.call('GET', '/api/admin/deleted', undefined, superCookie)).json();
  assert.equal(remaining.length, 1);
  assert.equal((await app.call('DELETE', `/api/admin/deleted/${remaining[0].id}`, undefined, superCookie)).status, 200);
  assert.equal((await (await app.call('GET', '/api/admin/deleted', undefined, superCookie)).json()).length, 0);
  assert.equal((await app.call('DELETE', `/api/admin/deleted/${remaining[0].id}`, undefined, superCookie)).status, 404);
});

test('车辆归属转交：超级管理员可将无主或已有车辆转交给指定管理员，普通管理员传 adminId 返回 403', async () => {
  const app = await startApp();
  const superCookie = (await app.login()).cookie;
  const { cookie: adminCookie, account: zhang } = await addAdmin(app, 'zhangsan');
  // 初始记录 7KQ2M4XA 无主，zhangsan 看不到
  assert.equal((await (await app.call('GET', '/api/admin/vehicles', undefined, adminCookie)).json()).length, 0);
  // 超管将其转交给 zhangsan
  const moved = await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA', { plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56', adminId: zhang.id }, superCookie);
  assert.equal(moved.status, 200);
  assert.equal((await moved.json()).createdBy, 'zhangsan');
  assert.deepEqual((await (await app.call('GET', '/api/admin/vehicles', undefined, adminCookie)).json()).map((v) => v.token), ['7KQ2M4XA']);
  // 普通管理员试图修改归属返回 403
  assert.equal((await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA', { plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56', adminId: null }, adminCookie)).status, 403);
  // 转给不存在的账号返回 400
  assert.equal((await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA', { plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56', adminId: 999 }, superCookie)).status, 400);
  // 超管也可再置回无主
  const cleared = await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA', { plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56', adminId: null }, superCookie);
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).createdBy, null);
});

test('批量导入车辆：合法行入库、非法行和重复标识返回行号错误', async () => {
  const app = await startApp();
  const { cookie } = await addAdmin(app, 'importer');
  assert.equal((await app.call('POST', '/api/admin/vehicles/batch', { vehicles: [] }, cookie)).status, 400);
  const res = await app.call('POST', '/api/admin/vehicles/batch', {
    vehicles: [
      { plate: '京A90001', owner: '甲一', registeredAt: '2026-06-01 09:00:00' },
      { plate: '', owner: '缺车牌', registeredAt: '2026-06-01 09:00:00' },
      { plate: '京A90002', owner: '重编号', registeredAt: '2026-06-01 09:00:00', token: '7KQ2M4XA' },
      { plate: 'DEMO-002', owner: '乙二', registeredAt: '2026-06-02T10:30' },
    ],
  }, cookie);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.created.length, 2);
  assert.equal(body.failed.length, 2);
  assert.equal(body.failed[0].index, 2);
  assert.equal(body.failed[1].index, 3);
  assert.equal(body.created[0].createdBy, 'importer');
  assert.equal(body.created[1].registeredAt, '2026-06-02 10:30:00');
});

test('静态资源 ETag 协商缓存（304）与跨站 Origin 写请求拦截（403）', async () => {
  const app = await main();
  // 静态素材返回 ETag 和 no-cache，带 If-None-Match 命中 304
  const first = await fetch(`${app.base}/logo.svg`);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag, '静态资源应带 ETag');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const cached = await fetch(`${app.base}/logo.svg`, { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.text()).length, 0);
  // HTML 与 API 保持 no-store
  assert.equal((await fetch(`${app.base}/admin`)).headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).headers.get('cache-control'), 'no-store');
  // 异源 Origin 写请求被拒（含无请求体的 DELETE 与 logout）
  const { cookie } = await app.login();
  const badOrigin = { Origin: 'https://evil.example', Cookie: cookie };
  assert.equal((await fetch(`${app.base}/api/admin/logout`, { method: 'POST', headers: badOrigin })).status, 403);
  assert.equal((await fetch(`${app.base}/api/admin/vehicles/7KQ2M4XA`, { method: 'DELETE', headers: badOrigin })).status, 403);
  // 同源 Origin 放行
  assert.equal((await fetch(`${app.base}/api/admin/logout`, { method: 'POST', headers: { Origin: app.base, Cookie: cookie } })).status, 200);
});

test('车牌禁用与启用：禁用后扫码返回 404，启用后恢复扫码；支持单条、编辑态与批量切换且按权限隔离', async () => {
  const app = await startApp();
  const { cookie: superCookie } = await app.login();
  const { cookie: adminCookie } = await addAdmin(app, 'op1');

  // 未登录不可调状态接口；方法不对返 405
  assert.equal((await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA/status', { disabled: true })).status, 401);
  assert.equal((await app.call('POST', '/api/admin/vehicles/batch-status', { tokens: ['7KQ2M4XA'], disabled: true })).status, 401);
  assert.equal((await app.call('GET', '/api/admin/vehicles/7KQ2M4XA/status', undefined, superCookie)).status, 405);
  assert.equal((await app.call('POST', '/api/admin/vehicles/7KQ2M4XA/status', { disabled: true }, superCookie)).status, 405);
  assert.equal((await app.call('PUT', '/api/admin/vehicles/batch-status', { tokens: ['7KQ2M4XA'], disabled: true }, superCookie)).status, 405);

  // 普通管理员录入两辆车（其中第二辆创建时直接设为禁用）
  const c1 = await app.call('POST', '/api/admin/vehicles', { token: 'OP000001', plate: '京A80001', owner: '张三', registeredAt: '2026-06-01 08:00:00' }, adminCookie);
  const c2 = await app.call('POST', '/api/admin/vehicles', { token: 'OP000002', plate: '京A80002', owner: '李四', registeredAt: '2026-06-01 09:00:00', disabled: true }, adminCookie);
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  assert.equal((await c1.json()).disabled, false);
  assert.equal((await c2.json()).disabled, true);

  // 正常车可扫码，禁用车扫码返回 404（不泄露任何信息）
  assert.equal((await fetch(`${app.base}/api/vehicle?t=OP000001`)).status, 200);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=OP000002`)).status, 404);

  // 普通管理员禁用自己的 OP000001 -> 扫码变 404；再启用 -> 扫码恢复 200
  const dis = await app.call('PUT', '/api/admin/vehicles/OP000001/status', { disabled: true }, adminCookie);
  assert.equal(dis.status, 200);
  assert.equal((await dis.json()).disabled, true);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=OP000001`)).status, 404);

  const ena = await app.call('PUT', '/api/admin/vehicles/OP000001/status', { disabled: false }, adminCookie);
  assert.equal(ena.status, 200);
  assert.equal((await ena.json()).disabled, false);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=OP000001`)).status, 200);

  // 非布尔状态参数返回 400
  assert.equal((await app.call('PUT', '/api/admin/vehicles/OP000001/status', { disabled: 'yes' }, adminCookie)).status, 400);
  assert.equal((await app.call('POST', '/api/admin/vehicles/batch-status', { tokens: [], disabled: true }, adminCookie)).status, 400);

  // 权限隔离：普通管理员不能禁用超级管理员/无主车辆 7KQ2M4XA（单条 404，批量跳过记入 notFound）
  assert.equal((await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA/status', { disabled: true }, adminCookie)).status, 404);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 200);
  const scopedBatch = await app.call('POST', '/api/admin/vehicles/batch-status', { tokens: ['OP000001', '7KQ2M4XA'], disabled: true }, adminCookie);
  assert.equal(scopedBatch.status, 200);
  const sbBody = await scopedBatch.json();
  assert.deepEqual(sbBody.updated.map((v) => v.token), ['OP000001']);
  assert.deepEqual(sbBody.notFound, ['7KQ2M4XA']);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=OP000001`)).status, 404);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 200);

  // 超级管理员可批量禁用和启用所有车牌（包括普通管理员录的）
  const superDis = await app.call('POST', '/api/admin/vehicles/batch-status', { tokens: ['7KQ2M4XA', 'OP000001', 'OP000002'], disabled: true }, superCookie);
  assert.equal(superDis.status, 200);
  assert.equal((await superDis.json()).updated.length, 3);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 404);

  // 通过编辑接口 PUT 也能同时切回启用
  const viaEdit = await app.call('PUT', '/api/admin/vehicles/7KQ2M4XA', { plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56', disabled: false }, superCookie);
  assert.equal(viaEdit.status, 200);
  assert.equal((await viaEdit.json()).disabled, false);
  assert.equal((await fetch(`${app.base}/api/vehicle?t=7KQ2M4XA`)).status, 200);
});
