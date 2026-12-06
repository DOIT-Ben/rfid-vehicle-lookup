import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, stamp } from '../src/db.mjs';
import { createStore } from '../src/store.mjs';

const open = [];
const dirs = [];
after(async () => {
  for (const db of open) db.close();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// 每个用例一个新数据库文件；再打开同一个文件时走 fresh.reopen
async function fresh(name) {
  const dir = await mkdtemp(join(tmpdir(), `rfid-store-test-${name}-`));
  dirs.push(dir);
  const file = join(dir, 'vehicles.db');
  const track = async () => {
    const db = await openDatabase(file);
    open.push(db);
    return db;
  };
  return { db: await track(), reopen: async () => createStore(await track()) };
}

const one = { token: 'AAAAAAAA', plate: '京A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' };
const two = { token: 'BBBBBBBB', plate: '京A00002', owner: '孙八', registeredAt: '2026-02-02 12:34:56' };
const three = { ...one, token: 'CCCCCCCC', plate: '京A00003' };
// 没人认领的记录：读出来时录入人的编号和账号名都是 null
const unowned = (vehicle) => ({ ...vehicle, adminId: null, createdBy: null, disabled: false });

test('空数据库里列表为空；新增后能查到，列表按录入的先后排', async () => {
  const { db } = await fresh('add');
  const store = createStore(db);
  assert.deepEqual(store.list(), []);
  assert.equal(store.get('AAAAAAAA'), undefined);
  assert.equal(store.has('AAAAAAAA'), false);
  assert.deepEqual(await store.add(two), unowned(two));
  assert.deepEqual(await store.add(one), unowned(one));
  assert.deepEqual(store.list(), [unowned(two), unowned(one)], '先录的排在前面');
  assert.equal(store.has('AAAAAAAA'), true);
  // 录入时间只留在数据库里；公开接口给出的字段由 toPublicVehicle 挑，这里带着分范围用的两项
  const row = db.prepare('SELECT created_at, admin_id FROM vehicles WHERE token = ?').get('AAAAAAAA');
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(row.admin_id, null);
  assert.deepEqual(Object.keys(store.get('AAAAAAAA')), ['token', 'plate', 'owner', 'registeredAt', 'adminId', 'createdBy', 'disabled']);
});

test('改和删都以标识为准，查不到时改会报错、删无效果；改不动录入顺序', async () => {
  const { db } = await fresh('edit');
  const store = createStore(db);
  await store.add(one);
  await store.add(two);
  assert.deepEqual(await store.update('AAAAAAAA', { plate: '京A00009', owner: '钱七', registeredAt: one.registeredAt }), unowned({ ...one, plate: '京A00009' }));
  assert.deepEqual(store.get('AAAAAAAA'), unowned({ ...one, plate: '京A00009' }));
  assert.deepEqual(store.get('NOPE0000'), undefined);
  assert.equal(store.has('BBBBBBBB'), true);
  await assert.rejects(store.update('NOPE0000', { plate: '京A00099', owner: '钱七', registeredAt: one.registeredAt }), /NOPE0000/);
  assert.deepEqual(store.list(), [unowned({ ...one, plate: '京A00009' }), unowned(two)], '改不存在的不能凭空建出半条记录');
  await store.remove('BBBBBBBB');
  assert.equal(store.has('BBBBBBBB'), false);
  assert.deepEqual(store.list(), [unowned({ ...one, plate: '京A00009' })]);
  await store.remove('NOPE0000');
  assert.deepEqual(store.list(), [unowned({ ...one, plate: '京A00009' })]);
});

test('重新打开同一个数据库文件，读到的是上次写下的内容', async () => {
  const { db, reopen } = await fresh('reload');
  const store = createStore(db);
  await store.add(one);
  await store.add(two);
  assert.deepEqual((await reopen()).list(), [unowned(one), unowned(two)]);
});

test('连续发起的写入都保留', async () => {
  const { db } = await fresh('serial');
  const store = createStore(db);
  await Promise.all([store.add(one), store.add(two), store.add(three)]);
  assert.deepEqual(store.list(), [unowned(one), unowned(two), unowned(three)]);
  // 标识重复的新增被数据库拦下，报错而不是悄悄覆盖
  await assert.rejects(store.add({ ...three, owner: '别人' }), /UNIQUE/);
  assert.deepEqual(store.get('CCCCCCCC'), unowned(three));
});

test('删掉的记录进留底表', async () => {
  const { db } = await fresh('archive');
  const store = createStore(db);
  await store.add(one);
  await store.remove(one.token);
  assert.equal(store.has(one.token), false);
  const kept = db.prepare('SELECT token, plate, owner, registered_at, deleted_at FROM vehicles_deleted').get();
  assert.deepEqual([kept.token, kept.plate, kept.owner, kept.registered_at], [one.token, one.plate, one.owner, one.registeredAt]);
  assert.match(kept.deleted_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('按录入人分范围：管理员只看自己录的，别人录的和无主记录都查不到；看全部时带录入人的账号名', async () => {
  const { db } = await fresh('scope');
  const store = createStore(db);
  const now = stamp();
  const addAdmin = db.prepare("INSERT INTO admins (username, password_hash, role, created_at, updated_at) VALUES (?, 'hash', 'admin', ?, ?)");
  addAdmin.run('zhangsan', now, now);
  addAdmin.run('lisi', now, now);
  await store.add({ ...one, adminId: 1 });
  await store.add({ ...two, adminId: 2 });
  await store.add(three);
  const zhangsan = { adminId: 1 };
  const lisi = { adminId: 2 };
  assert.deepEqual(store.list(zhangsan).map((vehicle) => vehicle.token), ['AAAAAAAA']);
  assert.deepEqual(store.list(lisi).map((vehicle) => vehicle.token), ['BBBBBBBB']);
  assert.deepEqual(store.list(), [{ ...one, adminId: 1, createdBy: 'zhangsan', disabled: false }, { ...two, adminId: 2, createdBy: 'lisi', disabled: false }, unowned(three)]);
  assert.equal(store.find('AAAAAAAA', zhangsan)?.token, 'AAAAAAAA');
  assert.equal(store.find('BBBBBBBB', zhangsan), undefined, '别人录的不在他的范围里');
  assert.equal(store.find('CCCCCCCC', zhangsan), undefined, '没人认领的记录管理员看不到');
  assert.equal(store.find('CCCCCCCC')?.token, 'CCCCCCCC', '不给范围就是全部');
  assert.equal(store.get('BBBBBBBB').plate, '京A00002', '公开查询不管是谁录的');
  assert.deepEqual([...store.countByAdmin()], [[1, 1], [2, 1]], '没人认领的不计入');
  // 录入人被删掉：车牌留着，回到没人认领
  db.prepare('DELETE FROM admins WHERE id = 1').run();
  assert.deepEqual(store.find('AAAAAAAA'), unowned(one));
  assert.deepEqual([...store.countByAdmin()], [[2, 1]]);
  // 录入人的编号必须存在
  await assert.rejects(store.add({ ...one, token: 'ZZZZZZZZ', adminId: 99 }), /FOREIGN KEY/);
});

test('车牌禁用与启用：单条切换、批量切换且受录入人范围约束', async () => {
  const { db } = await fresh('disabled');
  const store = createStore(db);
  const now = stamp();
  const addAdmin = db.prepare("INSERT INTO admins (username, password_hash, role, created_at, updated_at) VALUES (?, 'hash', 'admin', ?, ?)");
  addAdmin.run('a1', now, now);
  addAdmin.run('a2', now, now);
  await store.add({ ...one, adminId: 1 });
  await store.add({ ...two, adminId: 2 });
  await store.add({ ...three, disabled: true });
  assert.equal(store.get('AAAAAAAA').disabled, false);
  assert.equal(store.get('CCCCCCCC').disabled, true);
  assert.equal((await store.setDisabled('AAAAAAAA', true)).disabled, true);
  assert.equal((await store.setDisabled('AAAAAAAA', false)).disabled, false);
  await assert.rejects(store.setDisabled('NOPE0000', true), /NOPE0000/);
  // 普通管理员批量禁用只能改自己的，别人和无主记入 notFound
  const scoped = store.setDisabledBatch(['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC'], true, { adminId: 1 });
  assert.deepEqual(scoped.updated.map((v) => v.token), ['AAAAAAAA']);
  assert.deepEqual(scoped.notFound, ['BBBBBBBB', 'CCCCCCCC']);
  assert.equal(store.get('AAAAAAAA').disabled, true);
  assert.equal(store.get('BBBBBBBB').disabled, false);
  // 超级管理员不传范围可批量全部启用
  const allOn = store.setDisabledBatch(['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC'], false);
  assert.deepEqual(allOn.updated.map((v) => v.token), ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC']);
  assert.deepEqual(allOn.notFound, []);
  assert.equal(store.list().every((v) => v.disabled === false), true);
});
