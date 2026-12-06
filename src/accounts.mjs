// 管理账号：可以有很多个，分两种权限。superadmin 是超级管理员，能看到全部车牌、管所有账号；
// admin 是管理员，只能管自己录的车牌。存账号名和密码的 scrypt 哈希，不存密码本身
import { stamp, transaction } from './db.mjs';

// 第一次启动、数据库里还没有管理员时用的账号名
export const DEFAULT_ADMIN_USERNAME = 'admin';
export const SUPER_ADMIN = 'superadmin';
export const ADMIN = 'admin';
export const ROLES = [SUPER_ADMIN, ADMIN];
export const ROLE_NAMES = { superadmin: '超级管理员', admin: '管理员' };

// 给接口和页面看的账号信息：不带密码哈希
export function publicAccount(row) {
  return row ? { id: row.id, username: row.username, role: row.role, createdAt: row.createdAt, updatedAt: row.updatedAt } : null;
}

// 数据库里的列名是下划线写法（password_hash、created_at），给外面时换成和接口一致的写法
const toAccount = (row) => (row ? { id: row.id, username: row.username, passwordHash: row.password_hash, role: row.role, createdAt: row.created_at, updatedAt: row.updated_at } : null);

export function createAccounts(db) {
  const COLUMNS = 'id, username, password_hash, role, created_at, updated_at';
  const byUsername = db.prepare(`SELECT ${COLUMNS} FROM admins WHERE username = ?`);
  const byId = db.prepare(`SELECT ${COLUMNS} FROM admins WHERE id = ?`);
  const touch = db.prepare('UPDATE admins SET updated_at = ? WHERE id = ?');
  return {
    has: () => db.prepare('SELECT 1 FROM admins').get() !== undefined,
    // 带密码哈希的全部账号，只在服务端内部用
    list: () => db.prepare(`SELECT ${COLUMNS} FROM admins ORDER BY id`).all().map(toAccount),
    get: (username) => toAccount(byUsername.get(username)),
    getById: (id) => toAccount(byId.get(id)),
    superAdminCount: () => db.prepare('SELECT count(*) AS n FROM admins WHERE role = ?').get(SUPER_ADMIN).n,
    // 新建一个账号，返回存下来的那一行；账号名重复时数据库会报错
    insert({ username, passwordHash, role }) {
      const now = stamp();
      db.prepare('INSERT INTO admins (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(username, passwordHash, role, now, now);
      return toAccount(byUsername.get(username));
    },
    // 改账号名、密码或权限；没给的项不动。返回改完的那一行，账号已经不存在时返回 null
    update(id, { username, passwordHash, role } = {}) {
      transaction(db, () => {
        if (username !== undefined) db.prepare('UPDATE admins SET username = ? WHERE id = ?').run(username, id);
        if (passwordHash !== undefined) db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(passwordHash, id);
        if (role !== undefined) db.prepare('UPDATE admins SET role = ? WHERE id = ?').run(role, id);
        touch.run(stamp(), id);
      });
      return toAccount(byId.get(id));
    },
    // 他录的车牌不跟着删，admin_id 自动变成空，只有超级管理员能看到
    remove(id) {
      db.prepare('DELETE FROM admins WHERE id = ?').run(id);
    },
  };
}
