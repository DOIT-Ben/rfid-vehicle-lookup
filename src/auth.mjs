// 管理账号的密码校验与会话：传入数据库句柄时会把会话（仅存 SHA-256 哈希）持久化到 sessions 表，服务重启不掉线；
// 未传 db 时退回内存 Map。每个会话都记下登录时的密码记录和权限，每次请求仍回库核对：账号还在、密码和权限都没变才认。
// 所以在页面或服务器上直接改了账号（改密码、改权限、删除），也立刻生效
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SUPER_ADMIN } from './accounts.mjs';

const scryptAsync = promisify(scrypt);

export const SESSION_COOKIE = 'rvl_session';
// 密码存 scrypt 哈希，参数取 OWASP 的推荐值：每次校验约几十毫秒，占 16 MB 内存，拖慢离线硬算
const SCRYPT = { N: 16384, r: 8, p: 1 };
const SCRYPT_OPTIONS = { ...SCRYPT, maxmem: 64 * 1024 * 1024 };
const PASSWORD_HASH = /^scrypt\$16384\$8\$1\$([0-9a-f]{32})\$([0-9a-f]{128})$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hashSession = (id) => createHash('sha256').update(String(id)).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(String(password), salt, 64, SCRYPT_OPTIONS);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

// 存下来的哈希格式不对时返回 null，由调用方决定是报错还是忽略
export function parsePasswordHash(stored) {
  const match = PASSWORD_HASH.exec(String(stored ?? ''));
  if (!match) return null;
  return { salt: Buffer.from(match[1], 'hex'), key: Buffer.from(match[2], 'hex') };
}

async function verifyPasswordHash(password, parsed) {
  const actual = await scryptAsync(String(password ?? ''), parsed.salt, parsed.key.length, SCRYPT_OPTIONS);
  return actual.length === parsed.key.length && timingSafeEqual(actual, parsed.key);
}

function createSessionStore(db) {
  if (!db) {
    const map = new Map();
    return {
      get: (id) => map.get(id),
      set: (id, data) => map.set(id, data),
      delete: (id) => map.delete(id),
      revoke: (accountId) => {
        for (const [id, session] of map) if (session.accountId === accountId) map.delete(id);
      },
      sweep: (now) => {
        for (const [id, session] of map) if (session.expiresAt <= now) map.delete(id);
      },
    };
  }
  const select = db.prepare('SELECT account_id, password_hash, role, expires_at FROM sessions WHERE token_hash = ?');
  const insert = db.prepare('INSERT OR REPLACE INTO sessions (token_hash, account_id, password_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const revokeByAccount = db.prepare('DELETE FROM sessions WHERE account_id = ?');
  const sweepExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  return {
    get(id) {
      const row = select.get(hashSession(id));
      return row ? { accountId: row.account_id, passwordHash: row.password_hash, role: row.role, expiresAt: row.expires_at } : undefined;
    },
    set(id, data) {
      insert.run(hashSession(id), data.accountId, data.passwordHash, data.role, data.expiresAt);
    },
    delete(id) {
      if (id) remove.run(hashSession(id));
    },
    revoke(accountId) {
      revokeByAccount.run(accountId);
    },
    sweep(now) {
      sweepExpired.run(now);
    },
  };
}

// accounts 管数据库里的管理员账号（src/accounts.mjs）。bootstrap 是 { username, password }：
// 数据库里一个账号都没有时，用它建一个超级管理员（密码算成哈希再存，不存明文），之后以数据库为准
export async function createAuth({ db = null, accounts, bootstrap = null, ttlHours = 12, secureCookies = false } = {}) {
  // 哈希记录损坏时启动就报错，不悄悄退回环境变量里的密码
  for (const account of accounts.list()) {
    if (!parsePasswordHash(account.passwordHash)) throw new Error(`数据库里账号 ${account.username} 的密码记录格式不对`);
  }
  let bootstrapped = false;
  if (!accounts.has() && bootstrap?.password) {
    accounts.insert({ username: bootstrap.username, passwordHash: await hashPassword(bootstrap.password), role: SUPER_ADMIN });
    bootstrapped = true;
  }
  const ttlMs = ttlHours * 3600_000;
  const sessions = createSessionStore(db);
  const cookieAttrs = `Path=/; HttpOnly; SameSite=Strict${secureCookies ? '; Secure' : ''}`;
  // 账号不存在时拿它照样算一遍密码校验，回应的速度和账号存在时一样
  const nobody = parsePasswordHash(await hashPassword(randomBytes(16)));

  const passwordOf = (id) => {
    const account = accounts.getById(id);
    return account ? parsePasswordHash(account.passwordHash) : null;
  };
  const revoke = (accountId) => sessions.revoke(accountId);

  return {
    get configured() {
      return accounts.has();
    },
    get bootstrapped() {
      return bootstrapped;
    },
    // 核对某个账号的密码（改自己的密码时用）
    async checkPassword(id, candidate) {
      const parsed = passwordOf(id);
      return parsed ? verifyPasswordHash(candidate, parsed) : false;
    },
    // 账号和密码都对才返回这个账号，否则返回 null
    async checkLogin(username, candidate) {
      const account = accounts.get(String(username ?? ''));
      const parsed = account ? parsePasswordHash(account.passwordHash) : nobody;
      return (await verifyPasswordHash(candidate, parsed)) && account ? account : null;
    },
    // 会话对应的账号；会话不存在、过期，或账号已经被删、改过密码、改过权限时返回 null
    verify(id) {
      const session = id ? sessions.get(id) : undefined;
      if (!session) return null;
      const account = session.expiresAt > Date.now() ? accounts.getById(session.accountId) : null;
      if (!account || account.passwordHash !== session.passwordHash || account.role !== session.role) {
        sessions.delete(id);
        return null;
      }
      return account;
    },
    login(accountId) {
      const account = accounts.getById(accountId);
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { accountId, passwordHash: account.passwordHash, role: account.role, expiresAt: Date.now() + ttlMs });
      return id;
    },
    logout(id) {
      sessions.delete(id);
    },
    revoke,
    // 新建账号，密码在这里算成哈希再存
    async createAccount({ username, password, role }) {
      return accounts.insert({ username, passwordHash: await hashPassword(password), role });
    },
    // 改账号名、密码或权限，返回改完的账号。改了密码或权限后这个账号的登录全部失效（verify 会发现记录变了，这里再提前清掉）
    async updateAccount(id, { username, password, role } = {}) {
      const account = accounts.update(id, { username, passwordHash: password ? await hashPassword(password) : undefined, role });
      if (password || role !== undefined) revoke(id);
      return account;
    },
    removeAccount(id) {
      accounts.remove(id);
      revoke(id);
    },
    cookie(id) {
      return `${SESSION_COOKIE}=${id}; ${cookieAttrs}; Max-Age=${Math.floor(ttlMs / 1000)}`;
    },
    clearCookie() {
      return `${SESSION_COOKIE}=; ${cookieAttrs}; Max-Age=0`;
    },
    sessionId(req) {
      return parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? '';
    },
    sweep() {
      sessions.sweep(Date.now());
    },
  };
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

// 密码错误时故意慢一点回应，拖慢逐个试密码的人
export const slowDown = () => sleep(400);
