// 路由：公开的查询页和查询接口，加需要登录的管理页面和管理接口。
// 权限分两级：超级管理员能看全部车牌、转交归属、恢复回收站、改名称、管所有账号；管理员只能增删改查自己录的车牌
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, SUPER_ADMIN, publicAccount } from './accounts.mjs';
import { slowDown } from './auth.mjs';
import { createRateLimit } from './ratelimit.mjs';
import { generateToken, MAX_ORG_NAME_LENGTH, MAX_SITE_NAME_LENGTH, MAX_USERNAME_LENGTH, MIN_PASSWORD_LENGTH, newPasswordProblem, normalizeToken, usernameProblem, validateOrgName, validateSiteName, validateVehicle } from './validate.mjs';

const require = createRequire(import.meta.url);
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
// 包入口 dist/qrcode.js 是全局脚本版，定义全局 qrcode
const qrcodeLib = require.resolve('qrcode-generator');

const MAX_TOKEN_LENGTH = 64;
const BODY_LIMIT = 16 * 1024;
const BATCH_BODY_LIMIT = 256 * 1024;
const BATCH_MAX_ITEMS = 200;
// 管理页里这两个占位符在返回前换成系统名称和单位名称
const SITE_NAME_SLOT = '{{SITE_NAME}}';
const ORG_NAME_SLOT = '{{ORG_NAME}}';
const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

// 只按这张表精确匹配，不按路径拼接，避免目录穿越。
// 查询页有两个地址：/ 和 /mobile/rfidInfo（官方二维码写的是 /#/mobile/rfidInfo?uuid=编号，井号后面的部分到不了服务器，
// 但直接把路径打出来也要能开）
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/mobile/rfidInfo', ['index.html', 'text/html; charset=utf-8']],
  ['/admin', ['admin.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/graphics.js', ['graphics.js', 'text/javascript; charset=utf-8']],
  ['/admin.css', ['admin.css', 'text/css; charset=utf-8']],
  ['/admin.js', ['admin.js', 'text/javascript; charset=utf-8']],
  ['/sticker.js', ['sticker.js', 'text/javascript; charset=utf-8']],
  ['/plate.js', ['plate.js', 'text/javascript; charset=utf-8']],
  ['/logo.svg', ['logo.svg', 'image/svg+xml']],
  ['/favicon.png', ['favicon.png', 'image/png']],
  ['/login-illustration.svg', ['login-illustration.svg', 'image/svg+xml']],
  ['/login-bg.png', ['login-bg.png', 'image/png']],
]);

const WRITE_ROUTES = new Set([
  '/api/admin/login',
  '/api/admin/logout',
  '/api/admin/vehicles',
  '/api/admin/vehicles/batch',
  '/api/admin/vehicles/batch-status',
  '/api/admin/credentials',
  '/api/admin/settings',
  '/api/admin/accounts',
  '/api/admin/deleted',
]);
const VEHICLE_ROUTE = /^\/api\/admin\/vehicles\/([A-Za-z0-9_-]{1,64})$/;
const VEHICLE_STATUS_ROUTE = /^\/api\/admin\/vehicles\/([A-Za-z0-9_-]{1,64})\/status$/;
const ACCOUNT_ROUTE = /^\/api\/admin\/accounts\/([1-9]\d{0,8})$/;
const DELETED_ROUTE = /^\/api\/admin\/deleted\/([1-9]\d{0,8})$/;
const DELETED_RESTORE_ROUTE = /^\/api\/admin\/deleted\/([1-9]\d{0,8})\/restore$/;

class HttpError extends Error {
  constructor(status, code, extra = {}, headers = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

export function maskName(name) {
  const chars = Array.from(String(name).trim());
  if (chars.length <= 1) return chars.join('');
  return chars[0] + '*'.repeat(chars.length - 1);
}

// 公开接口只输出脱敏后的姓名，全名不出服务端
export function toPublicVehicle(vehicle) {
  return {
    token: vehicle.token,
    plate: vehicle.plate,
    owner: maskName(vehicle.owner),
    registeredAt: vehicle.registeredAt,
  };
}

function send(res, status, body, type, headers = {}) {
  res.writeHead(status, { 'Content-Type': type, ...headers });
  res.end(body);
}

function sendJson(res, status, payload, headers = {}) {
  send(res, status, JSON.stringify(payload), 'application/json; charset=utf-8', headers);
}

function fail(res, err) {
  if (err instanceof HttpError) return sendJson(res, err.status, { error: err.code, ...err.extra }, err.headers);
  console.error(err);
  return sendJson(res, 500, { error: 'internal' });
}

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:.]+)$/i;

function peerAddress(req) {
  const address = req.socket.remoteAddress || '';
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

// 限流计数用的来源 IP。对端是本机，说明请求由本机的 nginx 转发进来，真实来源在 X-Real-IP 里；
// 公网直连的请求不看这个头，否则随手填一个 IP 就能换一个限流名额
export function clientIp(req) {
  const peer = peerAddress(req);
  if (!LOOPBACK.has(peer)) return peer;
  const header = String(req.headers['x-real-ip'] ?? '');
  const address = header.startsWith('::ffff:') ? header.slice(7) : header;
  return ADDRESS.test(address) ? address : peer;
}

function methodNotAllowed(allow) {
  return new HttpError(405, 'method_not_allowed', {}, { Allow: allow });
}

function readJson(req, limit = BODY_LIMIT) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return Promise.reject(new HttpError(415, 'unsupported_media_type'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        // 只停读，不断连接，这样 413 还能送到对方；剩下的内容响应结束后由 Node 丢弃
        req.pause();
        reject(new HttpError(413, 'payload_too_large'));
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new HttpError(400, 'invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function etagOf(buffer) {
  return `"${createHash('sha256').update(buffer).digest('hex').slice(0, 16)}"`;
}

export function createApp({ store, auth, accounts, settings, publicBaseUrl = '', limits = {} }) {
  const loginLimit = createRateLimit({ limit: limits.loginPerMinute ?? 10, windowMs: 60_000 });
  const loginLimitTotal = createRateLimit({ limit: limits.loginTotalPerMinute ?? 60, windowMs: 60_000 });
  const queryLimit = createRateLimit({ limit: limits.queryPerMinute ?? 300, windowMs: 60_000 });

  // 给管理页的车辆信息：印在二维码里的地址（井号后面照官方的写法；标识只含字母、数字、横杠和下划线，不用转义）和录入人的账号名。
  // 录入人的账号编号只在服务器里用来分范围，不给页面
  const adminVehicle = (req, { adminId, ...vehicle }) => ({ ...vehicle, url: `${publicBaseUrl || `http://${req.headers.host}`}/#/mobile/rfidInfo?uuid=${vehicle.token}` });

  // 对外地址是 https 时，管理后台只接受经本机 nginx 的 https 入口进来的请求，公网直连端口的明文请求连密码都不读。
  // 查询页不受影响：旧的 http 地址印在已经发出去的二维码上，要继续能扫
  const adminBaseUrl = publicBaseUrl.startsWith('https://') ? `${publicBaseUrl}/admin` : '';
  const publicOrigin = (() => {
    try {
      return publicBaseUrl ? new URL(publicBaseUrl).origin : '';
    } catch {
      return '';
    }
  })();
  const viaHttpsFront = (req) => LOOPBACK.has(peerAddress(req)) && req.headers['x-forwarded-proto'] === 'https';
  const requireHttpsFront = (req) => {
    if (adminBaseUrl && !viaHttpsFront(req)) {
      throw new HttpError(403, 'https_required', { message: `管理后台只接受 https 访问，请打开 ${adminBaseUrl}` });
    }
  };

  // 浏览器跨站写请求拦截：带了 Origin 头时必须与当前站同源（补齐无请求体的 DELETE 与 logout 防线）
  function requireSameOrigin(req) {
    const raw = req.headers.origin;
    if (!raw) return;
    let origin;
    try {
      origin = new URL(raw).origin;
    } catch {
      throw new HttpError(403, 'forbidden_origin', { message: '拒绝跨站请求' });
    }
    const allowed = new Set();
    if (publicOrigin) allowed.add(publicOrigin);
    if (req.headers.host) {
      allowed.add(`http://${req.headers.host}`);
      allowed.add(`https://${req.headers.host}`);
    }
    if (!allowed.has(origin)) {
      throw new HttpError(403, 'forbidden_origin', { message: '拒绝跨站请求' });
    }
  }

  // 登录后返回这个人的账号 { id, username, role, … }；没登录或登录过期是 401
  function requireSession(req) {
    requireHttpsFront(req);
    const account = auth.verify(auth.sessionId(req));
    if (!account) throw new HttpError(401, 'unauthorized');
    return account;
  }

  // 只有超级管理员能做的事：改名称、管账号、恢复回收站、转交归属
  function requireSuper(account) {
    if (account.role !== SUPER_ADMIN) throw new HttpError(403, 'forbidden', { message: '这件事只有超级管理员能做' });
  }

  // 这个人能看到哪些车牌：超级管理员看全部，管理员只看自己录的
  const scopeOf = (account) => (account.role === SUPER_ADMIN ? {} : { adminId: account.id });

  // 登录和改密码都要核对密码，共用同一份每分钟次数；返回这个来源的计数键，成功后调用方把它清零
  function takeLoginBudget(req) {
    const ipKey = `ip:${clientIp(req)}`;
    const perIp = loginLimit.take(ipKey);
    const total = loginLimitTotal.take('total');
    if (!perIp.allowed || !total.allowed) {
      throw new HttpError(429, 'too_many_attempts', { message: '尝试次数过多，请一分钟后再试' }, { 'Retry-After': String(Math.max(perIp.retryAfterSec, total.retryAfterSec)) });
    }
    return ipKey;
  }

  // 页面把占位符换成系统名称和单位名称；名称里的尖括号、引号先转义，写不进网页结构。其余文件原样返回
  async function staticContent(name) {
    const raw = await readFile(join(publicDir, name));
    if (!name.endsWith('.html')) return raw;
    const escape = (value) => String(value).replace(/[&<>"]/g, (char) => HTML_ESCAPE[char]);
    return raw.toString('utf8').replaceAll(SITE_NAME_SLOT, escape(settings.siteName)).replaceAll(ORG_NAME_SLOT, escape(settings.orgName));
  }

  // 非 HTML 静态资源启用 ETag 协商缓存（Cache-Control: no-cache），既减少重复下载，又保证发版后立即生效
  function sendStaticAsset(req, res, buffer, type) {
    const etag = etagOf(buffer);
    const headers = { ETag: etag, 'Cache-Control': 'no-cache' };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    return send(res, 200, buffer, type, headers);
  }

  function queryVehicle(req, res, token) {
    const verdict = queryLimit.take(clientIp(req));
    if (!verdict.allowed) throw new HttpError(429, 'rate_limited', {}, { 'Retry-After': String(verdict.retryAfterSec) });
    if (!token || token.length > MAX_TOKEN_LENGTH) throw new HttpError(400, 'missing_token');
    const vehicle = store.get(token);
    if (!vehicle || vehicle.disabled) throw new HttpError(404, 'not_found');
    return sendJson(res, 200, toPublicVehicle(vehicle));
  }

  async function login(req, res) {
    requireHttpsFront(req);
    const ipKey = takeLoginBudget(req);
    const body = await readJson(req);
    if (!auth.configured) throw new HttpError(503, 'not_configured', { message: '尚未设置管理账号' });
    // 账号不对和密码不对回同一句话，不告诉对方哪个错了
    const account = await auth.checkLogin(body.username, body.password);
    if (!account) {
      await slowDown();
      throw new HttpError(401, 'wrong_credentials', { message: '账号或密码不正确' });
    }
    loginLimit.reset(ipKey);
    return sendJson(res, 200, { ok: true, username: account.username, role: account.role }, { 'Set-Cookie': auth.cookie(auth.login(account.id)) });
  }

  // 改自己的账号和密码：要输对当前密码，新密码留空表示不改密码。账号名只有超级管理员能改。
  // 先写数据库再让登录失效，写不成时什么都不变
  async function changeCredentials(req, res, body, account) {
    if (!(typeof body?.currentPassword === 'string')) throw new HttpError(400, 'invalid', { errors: { currentPassword: '当前密码不正确' } });
    // 没传账号名表示不改；传了就只接受字符串
    const given = body?.username !== undefined && body?.username !== null;
    const wanted = given ? String(body.username).trim() : account.username;
    const rename = given ? usernameProblem(body.username) : '';
    if (rename) throw new HttpError(400, 'invalid', { errors: { username: rename } });
    if (wanted !== account.username && account.role !== SUPER_ADMIN) throw new HttpError(400, 'invalid', { errors: { username: '管理员不能改账号名，要改请找超级管理员' } });
    // 新密码留空或没传表示不改；传了就只接受字符串
    const raw = body?.newPassword;
    const newPassword = typeof raw === 'string' ? raw : '';
    const passwordTrouble = raw === undefined || raw === null || typeof raw === 'string' ? (newPassword ? newPasswordProblem(newPassword) : '') : `新密码至少 ${MIN_PASSWORD_LENGTH} 位`;
    if (passwordTrouble) throw new HttpError(400, 'invalid', { errors: { newPassword: passwordTrouble } });
    if (wanted === account.username && !newPassword) throw new HttpError(400, 'invalid', { errors: { username: '账号和密码都没有改动' } });
    // 格式都查过了才核对当前密码；核对计入和登录共用的每分钟次数，成功后调用方把它清零
    const ipKey = takeLoginBudget(req);
    if (!(await auth.checkPassword(account.id, body.currentPassword))) {
      await slowDown();
      throw new HttpError(400, 'invalid', { errors: { currentPassword: '当前密码不正确' } });
    }
    if (newPassword && (await auth.checkPassword(account.id, newPassword))) throw new HttpError(400, 'invalid', { errors: { newPassword: '新密码不能和当前密码相同' } });
    await auth.updateAccount(account.id, { username: wanted === account.username ? undefined : wanted, password: newPassword || undefined });
    // 改完这个账号的所有登录都作废，包括当前这个
    auth.revoke(account.id);
    loginLimit.reset(ipKey);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
  }

  // 系统名称每次都要带；单位名称没传就不动。两样都查过了再一起写进一个事务
  async function saveSettings(req, res, body, account) {
    requireSuper(account);
    const errors = {};
    const site = validateSiteName(body?.siteName);
    if (site.value === null) Object.assign(errors, site.errors);
    const patch = site.value === null ? {} : { siteName: site.value };
    if (body?.orgName !== undefined) {
      const org = validateOrgName(body.orgName);
      if (org.value === null) Object.assign(errors, org.errors);
      else patch.orgName = org.value;
    }
    if (Object.keys(errors).length) throw new HttpError(400, 'invalid', { errors });
    await settings.update(patch);
    return sendJson(res, 200, { siteName: settings.siteName, orgName: settings.orgName });
  }

  // 账号列表：每个账号带上他录了多少条车牌
  const accountsView = () => {
    const counts = store.countByAdmin();
    return accounts.list().map((row) => ({ ...publicAccount(row), vehicles: counts.get(row.id) ?? 0 }));
  };

  // 新建账号：账号、密码、权限逐项查，返回提示文字
  function accountProblems(body) {
    const errors = {};
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const nameTrouble = !username ? '请填写账号' : usernameProblem(username) || (accounts.get(username) ? '这个账号已经存在' : '');
    if (nameTrouble) errors.username = nameTrouble;
    if (typeof body?.password !== 'string' || !body.password) errors.password = '请填写密码';
    else if (newPasswordProblem(body.password)) errors.password = newPasswordProblem(body.password).replace('新密码', '密码');
    if (!ROLES.includes(body?.role)) errors.role = '请选择权限';
    return errors;
  }

  // 改账号：没给的项和留空的项不动；返回要改的项和提示文字
  function accountPatch(body, target) {
    const errors = {};
    const patch = {};
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    if (username && username !== target.username) {
      const trouble = usernameProblem(username) || (accounts.get(username) ? '这个账号已经存在' : '');
      if (trouble) errors.username = trouble;
      else patch.username = username;
    }
    if (body?.password !== undefined && body.password !== null && body.password !== '') {
      const trouble = typeof body.password === 'string' ? newPasswordProblem(body.password) : `新密码至少 ${MIN_PASSWORD_LENGTH} 位`;
      if (trouble) errors.password = trouble.replace('新密码', '密码');
      else patch.password = body.password;
    }
    if (body?.role !== undefined && body.role !== target.role) {
      if (!ROLES.includes(body.role)) errors.role = '权限只能是超级管理员或管理员';
      else if (target.role === SUPER_ADMIN && accounts.superAdminCount() <= 1) errors.role = '至少要留一个超级管理员';
      else patch.role = body.role;
    }
    return { errors, patch };
  }

  async function createVehicle(req, res, body, account) {
    const wanted = String(body.token ?? '').trim();
    const token = wanted ? normalizeToken(wanted) : null;
    if (wanted && !token) throw new HttpError(400, 'invalid', { errors: { token: '标识只能用 1 到 32 位字母、数字、横杠或下划线' } });
    if ('disabled' in body && body.disabled !== undefined && typeof body.disabled !== 'boolean') {
      throw new HttpError(400, 'invalid', { errors: { disabled: '状态参数必须是布尔值' } });
    }
    const { errors, value } = validateVehicle(body);
    if (!value) throw new HttpError(400, 'invalid', { errors });
    const finalToken = token ?? generateToken((candidate) => store.has(candidate));
    if (store.has(finalToken)) throw new HttpError(409, 'duplicate_token', { errors: { token: '这个标识已经被占用' } });
    const vehicle = await store.add({ token: finalToken, ...value, adminId: account.id, disabled: Boolean(body.disabled) });
    return sendJson(res, 201, adminVehicle(req, vehicle));
  }

  // 批量新增车辆：逐条校验，合法的写入并挂在当前账号下，失败的返回行号与原因
  async function batchCreateVehicles(req, res, body, account) {
    const items = body?.vehicles;
    if (!Array.isArray(items) || items.length === 0) {
      throw new HttpError(400, 'invalid', { message: '请提供要导入的车辆列表' });
    }
    if (items.length > BATCH_MAX_ITEMS) {
      throw new HttpError(400, 'invalid', { message: `单次最多导入 ${BATCH_MAX_ITEMS} 条车辆` });
    }
    const created = [];
    const failed = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index] ?? {};
      const wanted = String(item.token ?? '').trim();
      const token = wanted ? normalizeToken(wanted) : null;
      const { errors, value } = validateVehicle(item);
      if (wanted && !token) errors.token = '标识只能用 1 到 32 位字母、数字、横杠或下划线';
      if (!value || Object.keys(errors).length) {
        failed.push({ index: index + 1, plate: String(item.plate ?? '').trim(), errors });
        continue;
      }
      const finalToken = token ?? generateToken((candidate) => store.has(candidate));
      if (store.has(finalToken)) {
        failed.push({ index: index + 1, plate: value.plate, errors: { token: '这个标识已经被占用' } });
        continue;
      }
      const vehicle = await store.add({ token: finalToken, ...value, adminId: account.id });
      created.push(adminVehicle(req, vehicle));
    }
    return sendJson(res, 200, { created, failed });
  }

  async function updateVehicle(req, res, token, body, account) {
    // 不在这个人能看的范围里，就当没有这条
    const current = store.find(token, scopeOf(account));
    if (!current) throw new HttpError(404, 'not_found');
    const { errors, value } = validateVehicle(body);
    if (!value) throw new HttpError(400, 'invalid', { errors });
    const patch = { ...value };
    // 只有超级管理员可以转交车辆归属（含认领无主记录或置为无主）
    if ('adminId' in body && body.adminId !== undefined) {
      requireSuper(account);
      if (body.adminId === null || body.adminId === '') {
        patch.adminId = null;
      } else {
        const ownerId = Number(body.adminId);
        if (!Number.isInteger(ownerId) || !accounts.getById(ownerId)) {
          throw new HttpError(400, 'invalid', { errors: { adminId: '录入人账号不存在' } });
        }
        patch.adminId = ownerId;
      }
    }
    if ('disabled' in body && body.disabled !== undefined) {
      if (typeof body.disabled !== 'boolean') {
        throw new HttpError(400, 'invalid', { errors: { disabled: '状态参数必须是布尔值' } });
      }
      patch.disabled = body.disabled;
    }
    return sendJson(res, 200, adminVehicle(req, await store.update(token, patch)));
  }

  // 单个车牌禁用/启用：管理员只能操作自己录的车牌，超级管理员可操作全部
  async function updateVehicleStatus(req, res, token, body, account) {
    const current = store.find(token, scopeOf(account));
    if (!current) throw new HttpError(404, 'not_found');
    if (typeof body?.disabled !== 'boolean') {
      throw new HttpError(400, 'invalid', { errors: { disabled: '状态参数必须是布尔值' } });
    }
    const updated = await store.setDisabled(token, body.disabled);
    return sendJson(res, 200, adminVehicle(req, updated));
  }

  // 批量禁用/启用：只操作当前账号权限范围内的车牌，越权或不存在的记入 notFound
  async function batchUpdateVehicleStatus(req, res, body, account) {
    if (typeof body?.disabled !== 'boolean') {
      throw new HttpError(400, 'invalid', { message: '状态参数必须是布尔值' });
    }
    const raw = body?.tokens;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new HttpError(400, 'invalid', { message: '请先选择要操作的车辆' });
    }
    if (raw.length > BATCH_MAX_ITEMS) {
      throw new HttpError(400, 'invalid', { message: `单次最多操作 ${BATCH_MAX_ITEMS} 辆车` });
    }
    const tokens = [...new Set(raw.map((item) => String(item ?? '').trim()).filter(Boolean))];
    if (!tokens.length) throw new HttpError(400, 'invalid', { message: '请提供有效的车辆标识' });
    const { updated, notFound } = store.setDisabledBatch(tokens, body.disabled, scopeOf(account));
    return sendJson(res, 200, {
      disabled: body.disabled,
      updated: updated.map((vehicle) => adminVehicle(req, vehicle)),
      notFound,
    });
  }

  // 管账号（只有超级管理员）：列表、新建、改账号名/密码/权限、删除。他录的车牌不跟着删，只有超级管理员能看到
  async function handleAccounts(req, res, url, account) {
    requireSuper(account);
    const { pathname } = url;
    if (pathname === '/api/admin/accounts') {
      const body = await readJson(req);
      const errors = accountProblems(body);
      if (Object.keys(errors).length) throw new HttpError(400, 'invalid', { errors });
      const created = await auth.createAccount({ username: body.username.trim(), password: body.password, role: body.role });
      return sendJson(res, 201, { ...publicAccount(created), vehicles: 0 });
    }
    const id = Number(ACCOUNT_ROUTE.exec(pathname)[1]);
    const target = accounts.getById(id);
    if (!target) throw new HttpError(404, 'not_found');
    if (req.method === 'DELETE') {
      // 删除不带内容，不读请求体
      if (target.role === SUPER_ADMIN && accounts.superAdminCount() <= 1) {
        throw new HttpError(400, 'invalid', { errors: { account: '至少要留一个超级管理员' } });
      }
      auth.removeAccount(id);
      return sendJson(res, 200, { ok: true });
    }
    const { errors, patch } = accountPatch(await readJson(req), target);
    if (Object.keys(errors).length) throw new HttpError(400, 'invalid', { errors });
    if (!Object.keys(patch).length) throw new HttpError(400, 'invalid', { errors: { account: '没有要改的内容' } });
    const updated = await auth.updateAccount(id, patch);
    return sendJson(res, 200, accountsView().find((row) => row.id === id) ?? publicAccount(updated));
  }

  // 回收站（只有超级管理员）：恢复 30 天内误删车辆或彻底清除留底
  async function handleDeleted(req, res, url, account) {
    requireSuper(account);
    const { pathname } = url;
    const restoreMatch = DELETED_RESTORE_ROUTE.exec(pathname);
    if (restoreMatch) {
      const id = Number(restoreMatch[1]);
      let assignId = account.id;
      if (req.headers['content-type']) {
        const body = await readJson(req);
        if (body && 'adminId' in body) {
          if (body.adminId === null) assignId = null;
          else if (Number.isInteger(Number(body.adminId)) && accounts.getById(Number(body.adminId))) assignId = Number(body.adminId);
          else throw new HttpError(400, 'invalid', { message: '指定的录入人账号不存在' });
        }
      }
      const outcome = store.restoreDeleted(id, assignId);
      if (outcome.status === 'not_found') throw new HttpError(404, 'not_found');
      if (outcome.status === 'conflict') {
        throw new HttpError(409, 'duplicate_token', { message: `标识 ${outcome.token} 已被当前列表中的车辆占用，无法恢复` });
      }
      return sendJson(res, 200, adminVehicle(req, outcome.vehicle));
    }
    const id = Number(DELETED_ROUTE.exec(pathname)[1]);
    if (!store.purgeDeleted(id)) throw new HttpError(404, 'not_found');
    return sendJson(res, 200, { ok: true });
  }

  async function handleGet(req, res, url) {
    const { pathname } = url;
    if (pathname === '/api/vehicle') return queryVehicle(req, res, url.searchParams.get('t'));
    // 明文打开旧地址的管理页时，直接送到 https 入口，不停在一个不能登录的页面上
    if (pathname === '/admin' && adminBaseUrl && !viaHttpsFront(req)) {
      res.writeHead(302, { Location: adminBaseUrl });
      return res.end();
    }
    if (pathname === '/api/admin/session') {
      requireHttpsFront(req);
      const account = auth.verify(auth.sessionId(req));
      // 已登录时告诉页面是谁、什么权限
      return sendJson(res, 200, { configured: auth.configured, authenticated: account !== null, ...(account ? { username: account.username, role: account.role } : {}) });
    }
    if (pathname === '/api/admin/vehicles') {
      const account = requireSession(req);
      return sendJson(res, 200, store.list(scopeOf(account)).map((vehicle) => adminVehicle(req, vehicle)));
    }
    if (pathname === '/api/admin/accounts') {
      const account = requireSession(req);
      requireSuper(account);
      return sendJson(res, 200, accountsView());
    }
    if (pathname === '/api/admin/deleted') {
      const account = requireSession(req);
      requireSuper(account);
      return sendJson(res, 200, store.listDeleted());
    }
    if (pathname === '/api/admin/settings') {
      const account = requireSession(req);
      // 门槛一起给页面，输入框上限和提示文字跟着它走，不在页面里再写一份
      return sendJson(res, 200, { siteName: settings.siteName, orgName: settings.orgName, username: account.username, role: account.role, limits: { siteNameLength: MAX_SITE_NAME_LENGTH, orgNameLength: MAX_ORG_NAME_LENGTH, usernameLength: MAX_USERNAME_LENGTH, passwordMinLength: MIN_PASSWORD_LENGTH } });
    }
    if (pathname === '/vendor/qrcode.js') {
      return sendStaticAsset(req, res, await readFile(qrcodeLib), 'text/javascript; charset=utf-8');
    }
    const file = staticFiles.get(pathname);
    if (file) {
      const content = await staticContent(file[0]);
      if (!file[0].endsWith('.html')) return sendStaticAsset(req, res, content, file[1]);
      return send(res, 200, content, file[1]);
    }
    if (WRITE_ROUTES.has(pathname) || VEHICLE_ROUTE.test(pathname) || VEHICLE_STATUS_ROUTE.test(pathname) || ACCOUNT_ROUTE.test(pathname) || DELETED_ROUTE.test(pathname) || DELETED_RESTORE_ROUTE.test(pathname)) {
      throw methodNotAllowed('POST');
    }
    throw new HttpError(404, 'not_found');
  }

  async function handleWrite(req, res, url) {
    requireSameOrigin(req);
    const { pathname } = url;
    const vehicleRoute = VEHICLE_ROUTE.exec(pathname);
    const vehicleStatusRoute = VEHICLE_STATUS_ROUTE.exec(pathname);
    const accountRoute = ACCOUNT_ROUTE.exec(pathname);
    const deletedRoute = DELETED_ROUTE.exec(pathname);
    const deletedRestoreRoute = DELETED_RESTORE_ROUTE.exec(pathname);
    if (pathname === '/api/vehicle' || pathname === '/api/admin/session') throw methodNotAllowed('GET, HEAD');
    if (pathname === '/api/admin/deleted') throw methodNotAllowed('GET');
    if (deletedRestoreRoute && req.method !== 'POST') throw methodNotAllowed('POST');
    if (deletedRoute && req.method !== 'DELETE') throw methodNotAllowed('DELETE');
    if (pathname === '/api/admin/accounts' && req.method !== 'POST') throw methodNotAllowed('GET, POST');
    if (accountRoute && req.method !== 'PUT' && req.method !== 'DELETE') throw methodNotAllowed('PUT, DELETE');
    if (pathname === '/api/admin/credentials' && req.method !== 'POST') throw methodNotAllowed('POST');
    if (pathname === '/api/admin/settings' && req.method !== 'PUT') throw methodNotAllowed('GET, PUT');
    if (pathname === '/api/admin/vehicles/batch' && req.method !== 'POST') throw methodNotAllowed('POST');
    if (pathname === '/api/admin/vehicles/batch-status' && req.method !== 'POST') throw methodNotAllowed('POST');
    if (vehicleStatusRoute && req.method !== 'PUT') throw methodNotAllowed('PUT');
    if (!WRITE_ROUTES.has(pathname) && !vehicleRoute && !vehicleStatusRoute && !accountRoute && !deletedRoute && !deletedRestoreRoute) throw new HttpError(404, 'not_found');

    if (pathname === '/api/admin/login') {
      if (req.method !== 'POST') throw methodNotAllowed('POST');
      return login(req, res);
    }
    if (pathname === '/api/admin/logout') {
      if (req.method !== 'POST') throw methodNotAllowed('POST');
      requireHttpsFront(req);
      auth.logout(auth.sessionId(req));
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
    }
    const account = requireSession(req);
    if (pathname === '/api/admin/credentials') return changeCredentials(req, res, await readJson(req), account);
    if (pathname === '/api/admin/settings') return saveSettings(req, res, await readJson(req), account);
    if (pathname === '/api/admin/accounts' || accountRoute) return handleAccounts(req, res, url, account);
    if (deletedRoute || deletedRestoreRoute) return handleDeleted(req, res, url, account);
    if (pathname === '/api/admin/vehicles/batch') return batchCreateVehicles(req, res, await readJson(req, BATCH_BODY_LIMIT), account);
    if (pathname === '/api/admin/vehicles/batch-status') return batchUpdateVehicleStatus(req, res, await readJson(req), account);
    if (vehicleStatusRoute) return updateVehicleStatus(req, res, vehicleStatusRoute[1], await readJson(req), account);
    if (vehicleRoute) {
      if (req.method === 'PUT') return updateVehicle(req, res, vehicleRoute[1], await readJson(req), account);
      if (req.method === 'DELETE') {
        if (!store.find(vehicleRoute[1], scopeOf(account))) throw new HttpError(404, 'not_found');
        await store.remove(vehicleRoute[1]);
        return sendJson(res, 200, { ok: true });
      }
      throw methodNotAllowed('PUT, DELETE');
    }
    if (req.method === 'POST') return createVehicle(req, res, await readJson(req), account);
    throw methodNotAllowed('GET, POST');
  }

  return createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    res.setHeader('Cache-Control', 'no-store');
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return send(res, 400, 'Bad Request', 'text/plain; charset=utf-8');
    }
    try {
      if (req.method === 'GET' || req.method === 'HEAD') await handleGet(req, res, url);
      else await handleWrite(req, res, url);
    } catch (err) {
      fail(res, err);
    }
  });
}
