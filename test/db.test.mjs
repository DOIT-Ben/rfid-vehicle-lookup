import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ADMIN, DEFAULT_ADMIN_USERNAME, SUPER_ADMIN, createAccounts } from '../src/accounts.mjs';
import { createAuth, hashPassword } from '../src/auth.mjs';
import { DELETED_KEEP_DAYS, SCHEMA_VERSION, openDatabase, readSetting, stamp } from '../src/db.mjs';
import { importLegacyJson } from '../src/legacy.mjs';
import { DEFAULT_ORG_NAME, DEFAULT_SITE_NAME, createSettings } from '../src/settings.mjs';
import { createStore } from '../src/store.mjs';

const open = [];
const dirs = [];
after(async () => {
  // 先关数据库再删目录，否则 Windows 上文件还被占着删不掉
  for (const db of open) db.close();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// 每个用例一个独立目录，目录里放旧版的两个 JSON 文件和一个数据库
async function fresh(name) {
  const dir = await mkdtemp(join(tmpdir(), `rfid-db-test-${name}-`));
  dirs.push(dir);
  return { dir, db: join(dir, 'vehicles.db'), vehicles: join(dir, 'vehicles.json'), settings: join(dir, 'settings.json') };
}

async function openTracked(file) {
  const db = await openDatabase(file);
  open.push(db);
  return db;
}

const legacyVehicles = {
  vehicles: [
    { token: 'AAAAAAAA', plate: '京A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' },
    { token: 'BBBBBBBB', plate: '京A00002', owner: '孙八', registeredAt: '2026-02-02 12:34:56' },
    { token: 'CCCCCCCC', plate: '京A00003', registeredAt: '2026-03-03 00:00:00' },
    null,
  ],
};

test('新建数据库：表建好、版本号登记、旁边留一份快照', async () => {
  const paths = await fresh('create');
  const db = await openTracked(paths.db);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  assert.deepEqual(tables, ['admins', 'sessions', 'settings', 'vehicles', 'vehicles_deleted']);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.ok(existsSync(`${paths.db}.bak`), '启动时留的快照');
  assert.equal(db.prepare('SELECT count(*) AS n FROM vehicles').get().n, 0);
  // 再打开一次不报错，快照被刷新
  await openDatabase(paths.db).then((again) => again.close());
});

test('旧版的两个 JSON 文件在第一次启动时搬进数据库：记录、名称、管理密码；坏记录跳过；原文件原样留着', async () => {
  const paths = await fresh('legacy');
  const hash = await hashPassword('stored-passphrase');
  await writeFile(paths.vehicles, JSON.stringify(legacyVehicles, null, 2));
  await writeFile(paths.settings, JSON.stringify({ siteName: '旧文件里的名称', adminPassword: hash }, null, 2));
  const db = await openTracked(paths.db);
  const summary = importLegacyJson(db, { vehiclesFile: paths.vehicles, settingsFile: paths.settings });
  assert.deepEqual(summary, { vehicles: 2, skipped: 2, siteName: true, admin: true });
  const TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  const rows = db.prepare('SELECT token, plate, owner, registered_at, created_at FROM vehicles ORDER BY rowid').all();
  assert.deepEqual(rows.map((row) => [row.token, row.plate, row.owner, row.registered_at]), [
    ['AAAAAAAA', '京A00001', '钱七', '2026-01-01 00:00:00'],
    ['BBBBBBBB', '京A00002', '孙八', '2026-02-02 12:34:56'],
  ]);
  for (const row of rows) assert.match(row.created_at, TIME, '录入时间记的是搬入的时刻');
  assert.equal(createSettings(db).siteName, '旧文件里的名称');
  // 搬进来的那一个账号是超级管理员，密码记录原样搬过来
  const account = createAccounts(db).get(DEFAULT_ADMIN_USERNAME);
  assert.equal(account.passwordHash, hash);
  assert.equal(account.role, SUPER_ADMIN);
  assert.match(account.createdAt, TIME);
  assert.equal(await readFile(paths.vehicles, 'utf8'), JSON.stringify(legacyVehicles, null, 2), '旧文件不动，留着当备份');
  // 再启动一次不会再搬：车辆删光后重启，旧记录不会回来；旧文件里改了名称也不生效
  db.prepare('DELETE FROM vehicles').run();
  db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('后来改的名称', 'siteName');
  const again = importLegacyJson(db, { vehiclesFile: paths.vehicles, settingsFile: paths.settings });
  assert.deepEqual(again, { vehicles: 0, skipped: 0, siteName: false, admin: false });
  assert.equal(db.prepare('SELECT count(*) AS n FROM vehicles').get().n, 0);
  assert.equal(createSettings(db).siteName, '后来改的名称');
});

test('没有旧文件、或旧文件里只有一部分内容时，照常启动，以后再出现旧文件也不搬', async () => {
  const none = await fresh('no-legacy');
  const first = await openTracked(none.db);
  assert.deepEqual(importLegacyJson(first, { vehiclesFile: none.vehicles, settingsFile: none.settings }), { vehicles: 0, skipped: 0, siteName: false, admin: false });
  await writeFile(none.vehicles, JSON.stringify(legacyVehicles));
  assert.equal(importLegacyJson(first, { vehiclesFile: none.vehicles, settingsFile: none.settings }).vehicles, 0, '已经记过「搬过了」，之后再出现的旧文件不读');
  assert.equal(first.prepare('SELECT count(*) AS n FROM vehicles').get().n, 0);

  const partial = await fresh('partial-legacy');
  await writeFile(partial.vehicles, JSON.stringify({ vehicles: [legacyVehicles.vehicles[0]] }));
  const second = await openTracked(partial.db);
  assert.deepEqual(importLegacyJson(second, { vehiclesFile: partial.vehicles, settingsFile: partial.settings }), { vehicles: 1, skipped: 0, siteName: false, admin: false });
  assert.equal(createSettings(second).siteName, DEFAULT_SITE_NAME);
  assert.equal(createAccounts(second).has(), false);
});

test('旧文件内容不对时启动就报错；管理员已经存在时旧文件里的密码记录不覆盖', async () => {
  const broken = await fresh('broken-legacy');
  await writeFile(broken.vehicles, '{"cars":[]}');
  const db = await openTracked(broken.db);
  assert.throws(() => importLegacyJson(db, { vehiclesFile: broken.vehicles, settingsFile: broken.settings }), /vehicles 数组/);
  await writeFile(broken.vehicles, 'not json');
  assert.throws(() => importLegacyJson(db, { vehiclesFile: broken.vehicles, settingsFile: broken.settings }), SyntaxError);
  // 报错的那次没有记「搬过了」，文件修好后下次启动接着搬
  await writeFile(broken.vehicles, JSON.stringify({ vehicles: [legacyVehicles.vehicles[0]] }));
  assert.equal(importLegacyJson(db, { vehiclesFile: broken.vehicles, settingsFile: broken.settings }).vehicles, 1);

  const taken = await fresh('admin-taken');
  const firstHash = await hashPassword('first-passphrase');
  const secondHash = await hashPassword('second-passphrase');
  const other = await openTracked(taken.db);
  createAccounts(other).insert({ username: 'someone', passwordHash: firstHash, role: SUPER_ADMIN });
  await writeFile(taken.settings, JSON.stringify({ siteName: '旧名称', adminPassword: secondHash }));
  const summary = importLegacyJson(other, { vehiclesFile: taken.vehicles, settingsFile: taken.settings });
  assert.deepEqual(summary, { vehicles: 0, skipped: 0, siteName: true, admin: false });
  assert.deepEqual(other.prepare('SELECT username, password_hash FROM admins').all().map((row) => ({ ...row })), [{ username: 'someone', password_hash: firstHash }]);
});

test('删除留底：删掉的车辆进留底表并记下北京时间；超过保留天数的条目在下次启动时清掉', async () => {
  const paths = await fresh('deleted');
  const db = await openTracked(paths.db);
  db.prepare("INSERT INTO vehicles (token, plate, owner, registered_at, created_at) VALUES ('AAAAAAAA', '京A00001', '钱七', '2026-01-01 00:00:00', ?)").run(stamp());
  db.prepare('DELETE FROM vehicles').run();
  const kept = db.prepare('SELECT token, plate, owner, registered_at, created_at, deleted_at FROM vehicles_deleted').get();
  assert.deepEqual([kept.token, kept.plate, kept.owner, kept.registered_at], ['AAAAAAAA', '京A00001', '钱七', '2026-01-01 00:00:00']);
  assert.match(kept.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(kept.deleted_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.ok(Math.abs(Date.parse(`${kept.deleted_at.replace(' ', 'T')}Z`) - Date.now() - 8 * 3600_000) < 5000, '删除时间记的是北京时间');
  // 一条 40 天前删的、一条 5 天前删的
  const daysAgo = (days) => stamp(new Date(Date.now() - days * 86_400_000));
  db.prepare('INSERT INTO vehicles_deleted VALUES (?, ?, ?, ?, ?, ?)').run('OLD00001', '京A00002', '孙八', '2026-02-02 12:34:56', daysAgo(41), daysAgo(40));
  db.prepare('INSERT INTO vehicles_deleted VALUES (?, ?, ?, ?, ?, ?)').run('NEW00001', '京A00003', '周九', '2026-03-03 12:34:56', daysAgo(6), daysAgo(5));
  await openDatabase(paths.db).then((again) => again.close());
  assert.deepEqual(db.prepare('SELECT token FROM vehicles_deleted ORDER BY rowid').all().map((row) => row.token), ['AAAAAAAA', 'NEW00001']);
  assert.equal(DELETED_KEEP_DAYS, 30);
});

test('设置：默认名称、写入、删除；连续两次写入不互相覆盖', async () => {
  const paths = await fresh('settings');
  const db = await openTracked(paths.db);
  const settings = createSettings(db);
  assert.equal(settings.siteName, DEFAULT_SITE_NAME);
  assert.equal(settings.orgName, DEFAULT_ORG_NAME);
  await Promise.all([settings.update({ siteName: '甲', orgName: '单位甲' }), settings.update({ something: '乙' })]);
  assert.equal(settings.siteName, '甲');
  assert.equal(settings.orgName, '单位甲');
  assert.equal(readSetting(db, 'something'), '乙');
  await settings.update({ something: null, siteName: '', orgName: null });
  assert.equal(readSetting(db, 'something'), null, '值为 null 的键被删掉');
  assert.equal(settings.siteName, DEFAULT_SITE_NAME, '存了空串时回到默认名');
  assert.equal(settings.orgName, DEFAULT_ORG_NAME, '删掉后回到默认的单位名称');
  // 重新读一遍数据库，设置还在
  assert.equal(createSettings(db).siteName, DEFAULT_SITE_NAME);
});

test('管理员账号：可以有很多个，账号名不能重复；按账号名或编号查；改账号名、密码、权限；删除', async () => {
  const paths = await fresh('accounts');
  const db = await openTracked(paths.db);
  const accounts = createAccounts(db);
  assert.equal(accounts.has(), false);
  assert.equal(accounts.get('admin'), null);
  assert.equal(accounts.getById(1), null);
  const first = accounts.insert({ username: 'admin', passwordHash: 'hash-one', role: SUPER_ADMIN });
  const second = accounts.insert({ username: 'demo_admin', passwordHash: 'hash-two', role: ADMIN });
  assert.equal(accounts.has(), true);
  assert.deepEqual(accounts.list().map((account) => account.username), ['admin', 'demo_admin']);
  assert.equal(first.id, 1);
  assert.equal(second.id, 2);
  assert.equal(accounts.get('demo_admin').passwordHash, 'hash-two');
  assert.equal(accounts.getById(second.id).username, 'demo_admin');
  assert.equal(accounts.superAdminCount(), 1);
  // 账号名重复、权限不是这两种：数据库拦下
  assert.throws(() => accounts.insert({ username: 'admin', passwordHash: 'x', role: ADMIN }), /UNIQUE/);
  assert.throws(() => accounts.insert({ username: 'boss', passwordHash: 'x', role: 'boss' }), /CHECK/);
  assert.equal(accounts.list().length, 2, '没建成的账号不留下');
  for (const account of [first, second]) {
    assert.match(account.createdAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(account.updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  }
  // 改：没给的项不动
  const pick = (account) => ({ username: account.username, passwordHash: account.passwordHash, role: account.role });
  assert.deepEqual(pick(accounts.update(second.id, { passwordHash: 'hash-three' })), { username: 'demo_admin', passwordHash: 'hash-three', role: ADMIN });
  assert.deepEqual(pick(accounts.update(second.id, { role: SUPER_ADMIN })), { username: 'demo_admin', passwordHash: 'hash-three', role: SUPER_ADMIN });
  assert.equal(accounts.superAdminCount(), 2);
  assert.deepEqual(pick(accounts.update(second.id, { username: 'demo_admin2' })), { username: 'demo_admin2', passwordHash: 'hash-three', role: SUPER_ADMIN });
  assert.equal(accounts.get('demo_admin'), null);
  assert.equal(accounts.getById(second.id).username, 'demo_admin2');
  assert.equal(accounts.update(999, { role: ADMIN }), null, '账号不存在时返回 null');
  accounts.remove(first.id);
  assert.equal(accounts.get('admin'), null);
  assert.deepEqual(accounts.list().map((account) => account.username), ['demo_admin2']);
  accounts.remove(first.id);
  assert.equal(accounts.list().length, 1, '重复删除无效果');
});

test('第 1 版的数据库升级到第 2 版：原来的管理员升成超级管理员、密码不变，车牌都在但还没有录入人', async () => {
  const paths = await fresh('upgrade');
  const hash = await hashPassword('stored-passphrase');
  // 照第 1 版的表结构手工建一个库：管理员只有一行，车牌没有录入人
  const old = new DatabaseSync(paths.db);
  old.exec(`
    CREATE TABLE vehicles (
      token TEXT PRIMARY KEY, plate TEXT NOT NULL, owner TEXT NOT NULL, registered_at TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX vehicles_plate ON vehicles (plate);
    CREATE TABLE vehicles_deleted (
      token TEXT NOT NULL, plate TEXT NOT NULL, owner TEXT NOT NULL, registered_at TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT NOT NULL
    );
    CREATE TABLE admins (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT NOT NULL, password_hash TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  old.prepare('INSERT INTO admins VALUES (1, ?, ?, ?)').run(DEFAULT_ADMIN_USERNAME, hash, stamp());
  old.prepare("INSERT INTO vehicles VALUES ('AAAAAAAA', '京A00001', '钱七', '2026-01-01 00:00:00', ?)").run(stamp());
  old.prepare('INSERT INTO vehicles_deleted VALUES (?, ?, ?, ?, ?, ?)').run('OLD00001', '京A00002', '孙八', '2026-02-02 12:34:56', '2026-02-02 12:34:56', stamp(new Date(Date.now() - 86_400_000)));
  old.prepare("INSERT INTO settings VALUES ('siteName', '旧库里的名称')").run();
  old.exec('PRAGMA user_version = 1');
  old.close();
  const db = await openTracked(paths.db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  // 第 1 版里原有的东西都还在：留底表、设置
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name), ['admins', 'sessions', 'settings', 'vehicles', 'vehicles_deleted']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM vehicles_deleted WHERE token = 'OLD00001'").get().n, 1, '留底里的记录不动');
  // 升级后新建的车牌删除时照旧进留底表
  const accounts = createAccounts(db);
  const account = accounts.get(DEFAULT_ADMIN_USERNAME);
  assert.equal(account.id, 1);
  assert.equal(account.passwordHash, hash, '密码记录原样搬过来');
  assert.equal(account.role, SUPER_ADMIN, '原来的管理员升成超级管理员');
  assert.deepEqual(db.prepare('SELECT token, admin_id FROM vehicles').all().map((row) => ({ ...row })), [{ token: 'AAAAAAAA', admin_id: null }]);
  assert.deepEqual(createStore(db).list().map((vehicle) => vehicle.token), ['AAAAAAAA']);
  assert.equal(createSettings(db).siteName, '旧库里的名称');
  // 原来的账号和密码照常能登录；库里有账号，不再用环境变量建号
  const auth = await createAuth({ accounts, bootstrap: { username: DEFAULT_ADMIN_USERNAME, password: 'env-pass' } });
  assert.equal(auth.bootstrapped, false);
  assert.equal((await auth.checkLogin(DEFAULT_ADMIN_USERNAME, 'stored-passphrase'))?.role, SUPER_ADMIN);
  assert.equal(await auth.checkLogin(DEFAULT_ADMIN_USERNAME, 'env-pass'), null);
  // 升级后可以建新账号、给车牌记录入人
  const made = accounts.insert({ username: 'zhangsan', passwordHash: 'hash', role: ADMIN });
  const store = createStore(db);
  await store.add({ token: 'BBBBBBBB', plate: '京A00002', owner: '孙八', registeredAt: '2026-02-02 12:34:56', adminId: made.id });
  assert.deepEqual(store.list().map((vehicle) => [vehicle.token, vehicle.createdBy]), [['AAAAAAAA', null], ['BBBBBBBB', 'zhangsan']]);
  // 录入人删掉后车牌留着，回到没人认领
  accounts.remove(made.id);
  assert.deepEqual(store.get('BBBBBBBB'), { token: 'BBBBBBBB', plate: '京A00002', owner: '孙八', registeredAt: '2026-02-02 12:34:56', adminId: null, createdBy: null, disabled: false });
  // 再打开一次：已经是最新版，不再动
  await openDatabase(paths.db).then((again) => again.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
});

test('时间一律记北京时间', () => {
  const text = stamp();
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.ok(Math.abs(Date.parse(`${text.replace(' ', 'T')}Z`) - Date.now() - 8 * 3600_000) < 5000, `${text} 应该是当前北京时间`);
});

test('数据库结构比程序认识的版本新时，启动报错而不是硬改', async () => {
  const paths = await fresh('newer');
  const db = await openTracked(paths.db);
  db.exec('PRAGMA user_version = 99');
  db.close();
  open.splice(open.indexOf(db), 1);
  await assert.rejects(openDatabase(paths.db), /第 99 版/);
});

// 第二个连接直接读同一个文件（接口测试也这样查数据）
test('另一个连接能读到已写入的数据', async () => {
  const paths = await fresh('second-connection');
  const db = await openTracked(paths.db);
  db.prepare("INSERT INTO settings VALUES ('k', 'v')").run();
  const other = new DatabaseSync(paths.db);
  try {
    assert.equal(other.prepare('SELECT value FROM settings WHERE key = ?').get('k').value, 'v');
  } finally {
    other.close();
  }
});

test('会话持久化到 SQLite：只存哈希、重启后仍有效、改密或过期后失效', async () => {
  const paths = await fresh('sessions');
  const db = await openTracked(paths.db);
  const accounts = createAccounts(db);
  const auth1 = await createAuth({ db, accounts, bootstrap: { username: DEFAULT_ADMIN_USERNAME, password: 'persist-password' } });
  const root = accounts.get(DEFAULT_ADMIN_USERNAME);
  const sid = auth1.login(root.id);
  // 数据库里只存哈希，不存原始 cookie 值
  const stored = db.prepare('SELECT token_hash, account_id, role FROM sessions').all();
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].token_hash, sid);
  assert.equal(stored[0].token_hash.length, 64);
  // 模拟服务重启：新实例读取同一个数据库，原会话仍然有效
  const auth2 = await createAuth({ db, accounts });
  assert.equal(auth2.verify(sid)?.username, DEFAULT_ADMIN_USERNAME);
  // 改密码后原会话立即失效并被清除
  await auth2.updateAccount(root.id, { password: 'new-persist-password' });
  assert.equal(auth2.verify(sid), null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  // 过期会话在下次打开数据库时自动清掉
  const sid2 = auth2.login(root.id);
  db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1000);
  assert.equal(auth2.verify(sid2), null);
  const sid3 = auth2.login(root.id);
  db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1000);
  await openDatabase(paths.db).then((again) => again.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  assert.equal(auth2.verify(sid3), null);
});

test('第 3 版数据库升级到第 4 版：已有车辆自动默认为启用（disabled = 0），非法状态值被约束拦截', async () => {
  const paths = await fresh('upgrade-v4');
  const old = new DatabaseSync(paths.db);
  old.exec(`
    CREATE TABLE vehicles (
      token TEXT PRIMARY KEY, plate TEXT NOT NULL, owner TEXT NOT NULL, registered_at TEXT NOT NULL, created_at TEXT NOT NULL, admin_id INTEGER
    );
    CREATE TABLE vehicles_deleted (
      token TEXT NOT NULL, plate TEXT NOT NULL, owner TEXT NOT NULL, registered_at TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT NOT NULL
    );
    CREATE TABLE admins (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `);
  old.prepare("INSERT INTO vehicles VALUES ('AAAAAAAA', '京A00001', '钱七', '2026-01-01 00:00:00', ?, NULL)").run(stamp());
  old.exec('PRAGMA user_version = 3');
  old.close();
  const db = await openTracked(paths.db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.equal(createStore(db).get('AAAAAAAA').disabled, false);
  assert.throws(() => db.prepare("UPDATE vehicles SET disabled = 2 WHERE token = 'AAAAAAAA'").run(), /CHECK/);
});
