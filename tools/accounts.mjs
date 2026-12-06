// 不经过网页管理登录账号（在服务器上用）：列出账号、新建或重置一个账号、删掉一个账号。
// 和 server.mjs 用的是同一个数据库；改完立刻生效，不用重启服务。改了某个账号的密码或权限、或者删了他，这个人已经登录的会话立刻失效，要重新登录。
// 用法（在项目根目录）:
//   node tools/accounts.mjs list
//   node tools/accounts.mjs set <账号> <superadmin|admin>      密码从标准输入读第一行，不写在命令行里
//   node tools/accounts.mjs remove <账号>
// 数据目录用环境变量 DATA_FILE 指定，和 server.mjs 一样（默认 data/vehicles.json，数据库是它旁边的 vehicles.db）。
// 以哪个系统账号运行，文件就归谁：建议与 systemd 服务使用同一个系统账号（如 rfid-lookup）
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROLES, ROLE_NAMES, SUPER_ADMIN, createAccounts } from '../src/accounts.mjs';
import { migrate } from '../src/db.mjs';
import { hashPassword } from '../src/auth.mjs';
import { usernameProblem } from '../src/validate.mjs';

const [command, username, role] = process.argv.slice(2);
const USAGE = `用法:
  node tools/accounts.mjs list
  node tools/accounts.mjs set <账号> <superadmin|admin>    （密码从标准输入读）
  node tools/accounts.mjs remove <账号>`;

async function readPassword() {
  if (process.stdin.isTTY) throw new Error('密码通过管道送进来，例如: printf %s\\\\n "密码" | node tools/accounts.mjs set …');
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text.split(/\r?\n/)[0];
}

async function main() {
  const dataFile = process.env.DATA_FILE || resolve('data', 'vehicles.json');
  const dbFile = join(dirname(dataFile), 'vehicles.db');
  const db = new DatabaseSync(dbFile);
  try {
    // 服务可能正开着这个库：等它写完再写
    for (const pragma of ['busy_timeout = 5000', 'foreign_keys = ON']) db.exec(`PRAGMA ${pragma}`);
    migrate(db);
    const accounts = createAccounts(db);
    const vehicles = db.prepare('SELECT admin_id, count(*) AS n FROM vehicles GROUP BY admin_id').all();
    const show = () => {
      for (const account of accounts.list()) {
        const count = vehicles.find((row) => row.admin_id === account.id)?.n ?? 0;
        console.log(`${account.id}  ${account.username}  ${ROLE_NAMES[account.role]}  车牌 ${count} 条  ${account.createdAt} 创建`);
      }
      if (!accounts.has()) console.log('（没有账号）');
    };
    switch (command) {
      case 'list':
        show();
        break;
      case 'set': {
        if (!username || !ROLES.includes(role)) throw new Error(USAGE);
        // 账号名的规矩和页面上一样（2 到 32 位、不带空格），免得建出一个登不进的账号
        const trouble = usernameProblem(username);
        if (trouble) throw new Error(`账号不合规：${trouble}`);
        const password = await readPassword();
        if ([...password].length < 8) throw new Error('密码至少 8 位');
        const passwordHash = await hashPassword(password);
        const existing = accounts.get(username);
        if (existing) {
          if (existing.role === SUPER_ADMIN && role !== SUPER_ADMIN && accounts.superAdminCount() <= 1) throw new Error('至少要留一个超级管理员');
          accounts.update(existing.id, { passwordHash, role });
          console.log(`已更新账号 ${username} 的密码和权限：${ROLE_NAMES[role]}`);
        } else {
          accounts.insert({ username, passwordHash, role });
          console.log(`已新建账号 ${username}：${ROLE_NAMES[role]}`);
        }
        break;
      }
      case 'remove': {
        if (!username) throw new Error(USAGE);
        const existing = accounts.get(username);
        if (!existing) throw new Error(`没有叫 ${username} 的账号`);
        if (existing.role === SUPER_ADMIN && accounts.superAdminCount() <= 1) throw new Error('至少要留一个超级管理员，先把另一个设成超级管理员');
        accounts.remove(existing.id);
        console.log(`已删除账号 ${username}（他录的车牌留着）`);
        break;
      }
      default:
        throw new Error(USAGE);
    }
  } finally {
    db.close();
  }
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
