import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateToken, newPasswordProblem, normalizeTime, normalizeToken, usernameProblem, validateOrgName, validateSiteName, validateVehicle } from '../src/validate.mjs';
import { ADMIN, SUPER_ADMIN, createAccounts } from '../src/accounts.mjs';
import { createAuth, hashPassword, parseCookies, parsePasswordHash } from '../src/auth.mjs';
import { openDatabase } from '../src/db.mjs';
import { MAX_PLATE_LENGTH, normalizePlate, plateError } from '../public/plate.js';

const valid = { plate: '示例A00001', owner: '钱七', registeredAt: '2026-01-01 00:00:00' };

test('入网时间：表单格式补秒，完整格式原样，无效日期拒绝', () => {
  assert.equal(normalizeTime('2026-06-01T08:30'), '2026-06-01 08:30:00');
  assert.equal(normalizeTime('2026-06-01T08:30:59'), '2026-06-01 08:30:59');
  assert.equal(normalizeTime('2026-04-02 14:41:56'), '2026-04-02 14:41:56');
  assert.equal(normalizeTime('  2026-04-02 14:41:56  '), '2026-04-02 14:41:56');
  for (const bad of ['', '明天中午', '2026-02-30 00:00:00', '2026-13-01 00:00:00', '2026-04-02', '2026-04-02 25:00:00', '2026/04/02 14:41:56', '2026-04-02T08:30:59.123', null]) {
    assert.equal(normalizeTime(bad), null, String(bad));
  }
});

test('车辆校验：去掉首尾空白，三个字段都必填，车主限长', () => {
  assert.deepEqual(validateVehicle({ plate: ' 示例A00001 ', owner: ' 钱七 ', registeredAt: '2026-01-01 00:00:00' }), { errors: {}, value: valid });
  assert.deepEqual(validateVehicle({}).errors, { plate: '请填写车牌号', owner: '请填写车主姓名', registeredAt: '请填写有效的入网时间' });
  assert.deepEqual(validateVehicle({ ...valid, owner: 'x'.repeat(33) }), { errors: { owner: '车主姓名最多 32 个字' }, value: null });
  assert.deepEqual(validateVehicle(null), { errors: { plate: '请填写车牌号', owner: '请填写车主姓名', registeredAt: '请填写有效的入网时间' }, value: null });
});

test('车牌号：不限格式，哪种写法都能存；小写、空格、全角自动整理；只拦空、超过 16 个字符、带控制字符', async () => {
  const check = (plate) => validateVehicle({ ...valid, plate });
  for (const plate of ['京A12345', '京ALM0107', '示例O12345', '示例A1234', '示例A123456', '示例A-1234', '粤B·D12345', '京AD123456', 'X'.repeat(16)]) {
    assert.deepEqual(check(plate), { errors: {}, value: { ...valid, plate } }, plate);
  }
  assert.deepEqual(check('X'.repeat(17)), { errors: { plate: '车牌号最多 16 个字符' }, value: null });
  assert.deepEqual(check(`京${String.fromCharCode(0)}A12345`), { errors: { plate: '车牌号里不能有换行或控制字符' }, value: null });
  assert.deepEqual(check(' 示例A00001 '), { errors: {}, value: valid });
  assert.deepEqual(check('示例B00001'), { errors: {}, value: { ...valid, plate: '示例B00001' } });
  assert.deepEqual(check('示例n00001'), { errors: {}, value: { ...valid, plate: '示例N00001' } });
  assert.deepEqual(check(' 示例A　 00001 '), { errors: {}, value: valid }, '半角和全角空格都去掉');
  assert.deepEqual(check('示例ａ１２３４５'), { errors: {}, value: { ...valid, plate: '示例A12345' } }, '全角转半角');
  assert.equal(normalizePlate(undefined), '');
  assert.equal(normalizePlate(null), '');
  assert.equal(plateError(''), '请填写车牌号');
  assert.equal(plateError('京A12345'), '');
  // 页面输入框的长度上限和这里一致，页面上不再有格式提示和示例
  assert.equal(MAX_PLATE_LENGTH, 16);
  const html = await readFile(new URL('../public/admin.html', import.meta.url), 'utf8');
  assert.equal(/<input id="plate" maxlength="(\d+)"/.exec(html)?.[1], String(MAX_PLATE_LENGTH));
  assert.equal(html.includes('data-field-hint="plate"'), false);
  const script = await readFile(new URL('../public/admin.js', import.meta.url), 'utf8');
  assert.equal(/PLATE_PATTERN|PLATE_FORMAT|PLATE_EXAMPLE/.test(script), false);
});

test('车牌号：规则还在的时候录的老车牌，现在新增、改成别的写法都和别的车牌一样', () => {
  const legacy = { token: '7KQ2M4XA', plate: '京ALM0107', owner: '付文山', registeredAt: '2026-04-02 14:41:56' };
  const expected = (plate) => ({ errors: {}, value: { plate, owner: '付文山', registeredAt: '2026-04-02 14:41:56' } });
  assert.deepEqual(validateVehicle(legacy), expected('京ALM0107'));
  assert.deepEqual(validateVehicle({ ...legacy, plate: ' 京alm0107 ' }), expected('京ALM0107'));
  assert.deepEqual(validateVehicle({ ...legacy, plate: '示例A12345' }), expected('示例A12345'));
});
test('标识：只收 1 到 32 位字母数字横杠下划线，自动生成的是 10 打头的 8 位数字，不和已占用的重复', () => {
  assert.equal(normalizeToken(' AbC_12-x '), 'AbC_12-x');
  for (const bad of ['', 'has space', '中文', 'x'.repeat(33), '<script>', '../x', null]) {
    assert.equal(normalizeToken(bad), null, String(bad));
  }
  const taken = new Set();
  for (let i = 0; i < 300; i++) {
    const token = generateToken((candidate) => taken.has(candidate));
    assert.match(token, /^10\d{6}$/, '和官方标签上二维码下面的编号一样，是 10 打头的 8 位数字');
    assert.equal(taken.has(token), false, '已经占用的编号不再生成');
    taken.add(token);
  }
  // 已经占用的编号一个个都试过：前 50 个不重复的候选都被占着，最后给出来的是没被占的那个
  const blocked = new Set();
  const token = generateToken((candidate) => (blocked.size < 50 ? Boolean(blocked.add(candidate)) : false));
  assert.equal(blocked.size, 50);
  assert.equal(blocked.has(token), false);
});

// 账号存取用真的数据库（每个用例一个临时文件），不另外写一份内存版
const open = [];
const dirs = [];
after(async () => {
  for (const db of open) db.close();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// stored 有值时数据库里已经有一个超级管理员 admin；没有时靠 bootstrap（环境变量）新建
const authWith = async (stored, bootstrap = null, extra = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'rfid-auth-test-'));
  dirs.push(dir);
  const db = await openDatabase(join(dir, 'vehicles.db'));
  open.push(db);
  const accounts = createAccounts(db);
  if (stored) accounts.insert({ username: 'admin', passwordHash: stored, role: SUPER_ADMIN });
  const auth = await createAuth({ accounts, bootstrap, ...extra });
  return { auth, accounts, root: accounts.get('admin') };
};

test('密码：没有管理员时一律不通过；用环境变量里的密码建过号后，账号和密码都对才通过', async () => {
  const { auth: none } = await authWith(null);
  assert.equal(none.configured, false);
  assert.equal(await none.checkPassword(1, ''), false);
  assert.equal(await none.checkPassword(1, undefined), false);
  assert.equal(await none.checkLogin('admin', 'secret'), null);
  // 环境变量里也没给密码：照样是没设置
  assert.equal((await authWith(null, { username: 'admin', password: '' })).auth.configured, false);

  const { auth, root } = await authWith(null, { username: 'admin', password: 'secret' });
  assert.equal(auth.configured, true);
  assert.equal(auth.bootstrapped, true);
  // 建出来的是超级管理员
  assert.equal(root.role, SUPER_ADMIN);
  assert.match(root.passwordHash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await auth.checkPassword(root.id, 'secret'), true);
  assert.equal(await auth.checkPassword(root.id, 'Secret'), false);
  assert.equal(await auth.checkPassword(root.id, ' secret'), false);
  assert.equal(await auth.checkPassword(root.id, undefined), false);
  assert.equal(await auth.checkPassword(999, 'secret'), false, '账号不存在时不通过');
  assert.equal((await auth.checkLogin('admin', 'secret'))?.id, root.id);
  assert.equal(await auth.checkLogin('Admin', 'secret'), null, '账号区分大小写');
  assert.equal(await auth.checkLogin('root', 'secret'), null);
  assert.equal(await auth.checkLogin(undefined, 'secret'), null);
  assert.equal(await auth.checkLogin('admin', 'wrong'), null);
});

test('密码哈希：同一密码两次哈希不一样、都能验过；数据库里有管理员时环境变量里的密码不再生效，改过后旧会话作废', async () => {
  const first = await hashPassword('secret-pass');
  const second = await hashPassword('secret-pass');
  assert.notEqual(first, second, '每次用新的盐');
  assert.match(first, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  const { auth, accounts, root } = await authWith(first, { username: 'admin', password: 'env-pass' });
  assert.equal(auth.bootstrapped, false);
  assert.equal(accounts.list().length, 1, '数据库里已有账号时不再用环境变量建号');
  assert.equal(await auth.checkPassword(root.id, 'secret-pass'), true);
  assert.equal(await auth.checkPassword(root.id, 'env-pass'), false, '数据库里的管理员优先');
  assert.equal(await auth.checkPassword(root.id, undefined), false);
  // 改账号和密码后：旧会话作废，新账号加新密码能登录，旧账号和旧密码都不行
  const id = auth.login(root.id);
  const renamed = await auth.updateAccount(root.id, { username: 'demo_admin', password: 'next-pass' });
  assert.equal(renamed.username, 'demo_admin');
  assert.equal(renamed.role, SUPER_ADMIN, '只改账号和密码时权限不变');
  assert.equal(auth.verify(id), null);
  assert.equal(accounts.get('admin'), null, '旧账号名不存在了');
  assert.equal((await auth.checkLogin('demo_admin', 'next-pass'))?.id, root.id);
  assert.equal(await auth.checkLogin('admin', 'next-pass'), null);
  assert.equal(await auth.checkLogin('demo_admin', 'secret-pass'), null);
  // 只改账号：沿用原来的密码哈希，密码不变，登录态也留着
  const kept = auth.login(root.id);
  await auth.updateAccount(root.id, { username: 'admin2' });
  assert.equal(accounts.get('admin2').passwordHash, renamed.passwordHash);
  assert.equal((await auth.checkLogin('admin2', 'next-pass'))?.id, root.id);
  assert.equal(auth.verify(kept)?.username, 'admin2', '会话跟着账号走：用的时候现查账号名');
  // 改权限：登录失效，新权限生效
  await auth.updateAccount(root.id, { role: ADMIN });
  assert.equal(auth.verify(kept), null);
  assert.equal((await auth.checkLogin('admin2', 'next-pass'))?.role, ADMIN);
  // 记录格式不对：启动时报错，不悄悄退回环境变量里的密码
  assert.equal(parsePasswordHash('garbage'), null);
  assert.equal(parsePasswordHash(null), null);
  assert.equal(parsePasswordHash(`${first}0`), null);
  await assert.rejects(authWith('garbage', { username: 'admin', password: 'env-pass' }), /账号 admin 的密码记录格式不对/);
});

test('新建、删除账号：密码只存哈希；删掉后他的登录失效', async () => {
  const { auth, accounts } = await authWith(null, { username: 'admin', password: 'secret' });
  const made = await auth.createAccount({ username: 'zhangsan', password: 'pass-zhangsan', role: ADMIN });
  assert.equal(made.username, 'zhangsan');
  assert.equal(made.role, ADMIN);
  assert.match(made.passwordHash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal((await auth.checkLogin('zhangsan', 'pass-zhangsan'))?.id, made.id);
  // 账号名重复：数据库拦下，报错而不是建出两个同名的
  await assert.rejects(auth.createAccount({ username: 'zhangsan', password: 'another-pass', role: ADMIN }), /UNIQUE/);
  const id = auth.login(made.id);
  auth.removeAccount(made.id);
  assert.equal(auth.verify(id), null);
  assert.equal(accounts.get('zhangsan'), null);
  assert.equal(accounts.list().length, 1);
});

test('系统名称：去掉首尾空白；不能为空、最多 30 个字、不能带换行或控制字符', () => {
  assert.deepEqual(validateSiteName('  车管系统  '), { errors: {}, value: '车管系统' });
  assert.deepEqual(validateSiteName('名'.repeat(30)), { errors: {}, value: '名'.repeat(30) });
  const bad = (input, message) => assert.deepEqual(validateSiteName(input), { errors: { siteName: message }, value: null }, String(input));
  bad('', '请填写系统名称');
  bad('   ', '请填写系统名称');
  bad(null, '请填写系统名称');
  bad(123, '请填写系统名称');
  bad('名'.repeat(31), '系统名称最多 30 个字');
  for (const input of ['带\n换行', '带\t制表', '末尾\u007f']) bad(input, '系统名称里不能有换行或控制字符');
});

test('单位名称：去掉首尾空白；不能为空、最多 20 个字、不能带换行或控制字符', () => {
  assert.deepEqual(validateOrgName('  示例单位  '), { errors: {}, value: '示例单位' });
  assert.deepEqual(validateOrgName('名'.repeat(20)), { errors: {}, value: '名'.repeat(20) });
  const bad = (input, message) => assert.deepEqual(validateOrgName(input), { errors: { orgName: message }, value: null }, String(input));
  bad('', '请填写单位名称');
  bad('   ', '请填写单位名称');
  bad(null, '请填写单位名称');
  bad(123, '请填写单位名称');
  bad('名'.repeat(21), '单位名称最多 20 个字');
  for (const input of ['带\n换行', '带\t制表']) bad(input, '单位名称里不能有换行或控制字符');
});

test('登录账号：2 到 32 位，不能带空白和控制字符，中文和数字都行', () => {
  for (const name of ['ab', 'demo_admin', '20260001', '示例单位管理员', 'a'.repeat(32), 'user_name-1.0']) assert.equal(usernameProblem(name), '', name);
  assert.equal(usernameProblem('a'), '账号至少 2 位');
  assert.equal(usernameProblem(''), '账号至少 2 位');
  assert.equal(usernameProblem(undefined), '账号至少 2 位');
  assert.equal(usernameProblem(12345678), '账号至少 2 位');
  assert.equal(usernameProblem('a'.repeat(33)), '账号最多 32 位');
  for (const name of ['has space', 'a\u3000b', '带\n换行', 'a\tb', 'a\u007f']) assert.equal(usernameProblem(name), '账号里不能有空格或控制字符', JSON.stringify(name));
});

test('新密码：至少 8 位、最多 128 位，按字符数不是字节数', () => {
  assert.equal(newPasswordProblem('abcd1234'), '');
  assert.equal(newPasswordProblem('密码密码密码密码'), '');
  assert.equal(newPasswordProblem('x'.repeat(128)), '');
  assert.equal(newPasswordProblem('short'), '新密码至少 8 位');
  assert.equal(newPasswordProblem('密码密码密码'), '新密码至少 8 位');
  assert.equal(newPasswordProblem(''), '新密码至少 8 位');
  assert.equal(newPasswordProblem(undefined), '新密码至少 8 位');
  assert.equal(newPasswordProblem('x'.repeat(129)), '新密码最多 128 位');
});

test('会话：登录后有效，退出或过期后失效', async () => {
  const { auth, root } = await authWith(null, { username: 'admin', password: 'secret' });
  assert.equal(auth.verify(''), null);
  assert.equal(auth.verify('forged'), null);
  const id = auth.login(root.id);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(auth.verify(id)?.username, 'admin');
  const other = (await authWith(null, { username: 'admin', password: 'secret' })).auth;
  assert.equal(other.verify(id), null, '另一个实例不认这个会话');
  auth.logout(id);
  assert.equal(auth.verify(id), null);
  const { auth: short, root: shortRoot } = await authWith(null, { username: 'admin', password: 'secret' }, { ttlHours: -1 });
  assert.equal(short.verify(short.login(shortRoot.id)), null);
});

test('cookie：HttpOnly、SameSite=Strict、带有效期，https 下加 Secure', async () => {
  const { auth } = await authWith(null, { username: 'admin', password: 'secret' }, { ttlHours: 12 });
  assert.equal(auth.cookie('abc'), 'rvl_session=abc; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200');
  assert.equal(auth.clearCookie(), 'rvl_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  const { auth: secure } = await authWith(null, { username: 'admin', password: 'secret' }, { secureCookies: true });
  assert.equal(secure.cookie('abc'), 'rvl_session=abc; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=43200');
  assert.deepEqual(parseCookies('a=1; rvl_session=xy%3Dz; empty=; =nope; nopair'), { a: '1', rvl_session: 'xy=z', empty: '' });
  assert.deepEqual(parseCookies('bad=%E0%A4%A'), { bad: '%E0%A4%A' });
  assert.equal(auth.sessionId({ headers: { cookie: 'rvl_session=abc' } }), 'abc');
  assert.equal(auth.sessionId({ headers: {} }), '');
});
