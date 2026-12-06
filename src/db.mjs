// SQLite 数据库：建表、启动时留一份快照、清理过期的删除留底与过期会话。用 Node 自带的 node:sqlite，不装别的依赖
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

export const SCHEMA_VERSION = 4;
// 删除的车辆在留底表里保留这么多天，过期条目在下次启动时清掉
export const DELETED_KEEP_DAYS = 30;
// 时间一律记北京时间：服务器可能按别的时区设置，数据库里的时间不跟着变
export const TIME_ZONE = 'Asia/Shanghai';

const SCHEMA = `
CREATE TABLE vehicles (
  token TEXT PRIMARY KEY,
  plate TEXT NOT NULL,
  owner TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX vehicles_plate ON vehicles (plate);
-- 删除留底：管理页删掉的车辆由触发器搬到这里，误删后还能查回来；过期条目启动时清掉
CREATE TABLE vehicles_deleted (
  token TEXT NOT NULL,
  plate TEXT NOT NULL,
  owner TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
CREATE TRIGGER vehicles_keep_deleted AFTER DELETE ON vehicles BEGIN
  INSERT INTO vehicles_deleted (token, plate, owner, registered_at, created_at, deleted_at)
  VALUES (old.token, old.plate, old.owner, old.registered_at, old.created_at, strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours'));
END;
-- 第 1 版里管理员只有一行（id 固定为 1）；第 2 版起换成可以有很多个账号、分权限的表，见下面 MIGRATIONS 的第 2 步
CREATE TABLE admins (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// 表结构按版本号逐步升级：第 n 步把数据库从第 n-1 版升到第 n 版。以后改表只在后面加一步，不改前面的语句
const MIGRATIONS = [
  // 第 1 版：最初的样子
  (db) => db.exec(SCHEMA),
  // 第 2 版：管理员账号从一个变成多个，分超级管理员和管理员；原来那一个账号升成超级管理员。
  // 每条车牌记下是哪个管理员录的（admin_id）；管理员被删掉后他录的车牌留着，只有超级管理员能看到
  (db) => db.exec(`
    CREATE TABLE admins_new (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO admins_new (id, username, password_hash, role, created_at, updated_at)
      SELECT id, username, password_hash, 'superadmin', updated_at, updated_at FROM admins;
    DROP TABLE admins;
    ALTER TABLE admins_new RENAME TO admins;
    ALTER TABLE vehicles ADD COLUMN admin_id INTEGER REFERENCES admins (id) ON DELETE SET NULL;
    CREATE INDEX vehicles_admin ON vehicles (admin_id);
  `),
  // 第 3 版：登录会话持久化到数据库（只存会话编号的 SHA-256 哈希，不存原始 cookie），服务重启或更新发版不踢下线
  (db) => db.exec(`
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES admins (id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX sessions_account ON sessions (account_id);
    CREATE INDEX sessions_expires ON sessions (expires_at);
  `),
  // 第 4 版：车牌支持禁用/启用（disabled = 0 正常可扫码，1 已禁用、公开扫码接口按查不到处理）
  (db) => db.exec(`
    ALTER TABLE vehicles ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1));
    CREATE INDEX vehicles_disabled ON vehicles (disabled);
  `),
];

// 北京时间的 YYYY-MM-DD HH:mm:ss
export function stamp(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
}

// 把几步写入包成一个事务：中途出错就整体回滚，不会留下写了一半的数据
export function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function readSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row === undefined ? null : row.value;
}

// value 为 null 表示删掉这一项
export function writeSetting(db, key, value) {
  if (value === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// 表结构带版本号（PRAGMA user_version），以后改表按版本号逐步升级
export function migrate(db) {
  let version = db.prepare('PRAGMA user_version').get().user_version;
  if (version === SCHEMA_VERSION) return;
  if (version > SCHEMA_VERSION) throw new Error(`数据库是第 ${version} 版的结构，比程序认识的第 ${SCHEMA_VERSION} 版新，请先升级程序`);
  transaction(db, () => {
    while (version < SCHEMA_VERSION) MIGRATIONS[version++](db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

// 打开（或新建）数据库文件。返回前做四件事：建表、清掉过期的删除留底与过期会话、在旁边留一份 .bak 快照
export async function openDatabase(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // WAL 让读写互不等待；synchronous = FULL 让每次写入都真正落盘，接口返回成功时数据一定在磁盘上
  for (const pragma of ['journal_mode = WAL', 'synchronous = FULL', 'busy_timeout = 5000', 'foreign_keys = ON']) db.exec(`PRAGMA ${pragma}`);
  try {
    migrate(db);
    db.prepare("DELETE FROM vehicles_deleted WHERE deleted_at < strftime('%Y-%m-%d %H:%M:%S', 'now', '+8 hours', ?)").run(`-${DELETED_KEEP_DAYS} days`);
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  } catch (err) {
    // 版本对不上等任何错误都带着错误出去，但先把手里的句柄关掉：Windows 上不关的话这个文件一直被占着
    db.close();
    throw err;
  }
  // 目录本身只有服务账号能进，权限位再收紧一层；文件系统不支持时忽略
  for (const path of [file, `${file}.bak`]) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // 还没有这个文件，或者不支持权限位
    }
  }
  await backup(db, `${file}.bak`);
  try {
    chmodSync(`${file}.bak`, 0o600);
  } catch {
    // 同上
  }
  return db;
}
