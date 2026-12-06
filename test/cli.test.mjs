import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// 在服务器上管账号用的命令行工具：列出、新建或重置、删除。密码从标准输入读，不出现在命令行和输出里
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'tools', 'accounts.mjs');
const dirs = [];
after(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fresh() {
  const dir = await mkdtemp(join(tmpdir(), 'rfid-cli-test-'));
  dirs.push(dir);
  const env = { ...process.env, DATA_FILE: join(dir, 'vehicles.json') };
  // args 是命令和参数，input 是送到标准输入的内容；返回退出码和输出
  const run = (args, input = '') => {
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { env, input, encoding: 'utf8' });
    return { code: done.status, out: `${done.stdout}${done.stderr}`.trim() };
  };
  return { dir, run };
}

test('命令行管账号：list、set、remove 都正常退出；密码只从标准输入读，不回显', async () => {
  const { dir, run } = await fresh();
  // 空库：没有账号
  assert.deepEqual(run(['list']), { code: 0, out: '（没有账号）' });
  // 没给密码（标准输入是空的）：报错退出，不建账号
  assert.equal(run(['set', 'zhangsan', 'admin']).code, 1);
  assert.equal(run(['list']).out, '（没有账号）');
  assert.deepEqual(run(['set', 'zhangsan', 'admin'], 'local-passphrase\n'), { code: 0, out: '已新建账号 zhangsan：管理员' });
  const listed = run(['list']);
  assert.equal(listed.code, 0, 'list 做完正常退出');
  assert.match(listed.out, /^1\s+zhangsan\s+管理员\s+车牌 0 条\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 创建$/);
  assert.equal(listed.out.includes('local-passphrase'), false, '输出里没有密码');
  assert.equal(listed.out.includes('scrypt'), false, '输出里没有密码哈希');
  // 再 set 同一个账号：改密码和权限
  assert.equal(run(['set', 'zhangsan', 'superadmin'], 'another-passphrase\n').out, '已更新账号 zhangsan 的密码和权限：超级管理员');
  // 没有这个账号
  assert.deepEqual(run(['remove', 'nobody']), { code: 1, out: '没有叫 nobody 的账号' });
  // 用法不对
  const usage = /用法:\n  node tools\/accounts\.mjs list\n  node tools\/accounts\.mjs set <账号> <superadmin\|admin>    （密码从标准输入读）\n  node tools\/accounts\.mjs remove <账号>/;
  assert.equal(run(['set', 'lisi', 'boss'], 'another-passphrase\n').code, 1);
  assert.match(run(['set', 'lisi', 'boss'], 'another-passphrase\n').out, usage);
  assert.equal(run([]).code, 1);
  assert.equal(run(['list', 'extra']).code, 0, '多余的参数不碍事');
  // 删除：他现在是唯一的超级管理员，不能删；再建一个超级管理员后就能删
  assert.match(run(['remove', 'zhangsan']).out, /至少要留一个超级管理员/);
  run(['set', 'root', 'superadmin'], 'root-passphrase\n');
  assert.deepEqual(run(['remove', 'zhangsan']), { code: 0, out: '已删除账号 zhangsan（他录的车牌留着）' });
  // 编号不回收：删掉的 1 号不会再给新账号
  assert.match(run(['list']).out, /^2\s+root\s+超级管理员\s+车牌 0 条\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 创建$/);
  const db = new DatabaseSync(join(dir, 'vehicles.db'));
  try {
    assert.deepEqual(db.prepare('SELECT username FROM admins').all().map((row) => row.username), ['root']);
  } finally {
    db.close();
  }
});

test('命令行管账号：唯一的超级管理员不能降权、不能删；密码太短、账号名不合规都不收', async () => {
  const { run } = await fresh();
  run(['set', 'root', 'superadmin'], 'root-passphrase\n');
  assert.deepEqual(run(['set', 'root', 'admin'], 'root-passphrase\n'), { code: 1, out: '至少要留一个超级管理员' });
  assert.equal(run(['remove', 'root']).code, 1);
  assert.match(run(['remove', 'root']).out, /至少要留一个超级管理员/);
  assert.deepEqual(run(['set', 'lisi', 'admin'], 'short\n'), { code: 1, out: '密码至少 8 位' });
  const spaced = run(['set', 'has space', 'admin'], 'local-passphrase\n');
  assert.equal(spaced.code, 1);
  assert.match(spaced.out, /账号里不能有空格/);
  const names = run(['list']).out.split('\n').map((line) => line.trim().split(/\s+/)[1]);
  assert.deepEqual(names, ['root'], '没建成的账号不留下');
  // 密码只取第一行，后面的内容不读
  assert.equal(run(['set', 'lisi', 'admin'], 'local-passphrase\n第二行不读\n').code, 0);
  assert.match(run(['list']).out, /^1\s+root\s+超级管理员.*\n2\s+lisi\s+管理员/m);
});
