// RFID 车辆信息查询：启动入口，读环境变量、打开数据库后拉起服务
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ADMIN_USERNAME, ROLE_NAMES, createAccounts } from './src/accounts.mjs';
import { createApp } from './src/app.mjs';
import { createAuth } from './src/auth.mjs';
import { openDatabase } from './src/db.mjs';
import { importLegacyJson } from './src/legacy.mjs';
import { createSettings } from './src/settings.mjs';
import { createStore } from './src/store.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DATA_FILE = process.env.DATA_FILE || join(root, 'data', 'vehicles.json');
// 数据库文件放在数据文件所在的目录里。旧版的两个 JSON 文件（车辆、设置）只在第一次用数据库启动时搬进来
const dataDir = dirname(DATA_FILE);
const DB_FILE = join(dataDir, 'vehicles.db');
const SESSION_TTL_HOURS = Number(process.env.SESSION_TTL_HOURS || 12);
const SESSION_SWEEP_MS = 60 * 60 * 1000;

function lanAddresses() {
  let list;
  try {
    list = Object.values(networkInterfaces());
  } catch {
    // 受限环境里可能拿不到网卡列表；这里只是为了打印局域网地址，拿不到不影响服务
    return [];
  }
  return list
    .flatMap((items) => items ?? [])
    .filter((item) => item.family === 'IPv4' && !item.internal)
    .map((item) => item.address)
    .filter((ip) => !ip.startsWith('169.254.'))
    // 虚拟交换机的主机地址多是网段第一个地址（如 192.168.44.1），排到最后
    .sort((a, b) => Number(a.endsWith('.1')) - Number(b.endsWith('.1')));
}

async function main() {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error(`PORT 无效：${process.env.PORT}`);
  const db = await openDatabase(DB_FILE);
  const imported = importLegacyJson(db, { vehiclesFile: DATA_FILE, settingsFile: join(dataDir, 'settings.json') });
  if (imported.vehicles || imported.skipped || imported.siteName || imported.admin) {
    const parts = [`车辆 ${imported.vehicles} 条`];
    if (imported.skipped) parts.push(`跳过内容不全的记录 ${imported.skipped} 条`);
    if (imported.siteName) parts.push('系统名称');
    if (imported.admin) parts.push('管理密码');
    console.log(`旧数据文件已搬进数据库：${parts.join('，')}`);
  }
  const settings = createSettings(db);
  // 数据库里一个管理员都没有时，用环境变量里的密码建一个超级管理员；建完就存进数据库，之后以数据库为准
  const accounts = createAccounts(db);
  const auth = await createAuth({
    db,
    accounts,
    bootstrap: { username: DEFAULT_ADMIN_USERNAME, password: ADMIN_PASSWORD },
    ttlHours: SESSION_TTL_HOURS,
    secureCookies: PUBLIC_BASE_URL.startsWith('https://'),
  });
  setInterval(() => auth.sweep(), SESSION_SWEEP_MS).unref();
  if (!auth.configured) console.warn('未设置 ADMIN_PASSWORD，数据库里也没有管理员：管理功能不可用');
  else if (auth.bootstrapped) {
    console.log(`已用环境变量里的密码新建超级管理员账号：${DEFAULT_ADMIN_USERNAME}`);
    if ([...ADMIN_PASSWORD].length < 8) console.warn('ADMIN_PASSWORD 少于 8 位，建议登录后在设置里换更长的密码');
  }

  createApp({ store: createStore(db), auth, accounts, settings, publicBaseUrl: PUBLIC_BASE_URL }).listen(PORT, HOST, () => {
    const [primary, ...others] = lanAddresses();
    console.log(settings.siteName);
    console.log(`  本机        http://localhost:${PORT}`);
    if (primary) console.log(`  局域网      http://${primary}:${PORT}`);
    if (others) console.log(`  其他网卡    ${others.join(', ')}（端口 ${PORT}）`);
    console.log(`  管理页面    /admin${PUBLIC_BASE_URL.startsWith('https://') ? '（只接受 https 入口，见 README 第 7 节）' : ''}${auth.configured ? '' : '（没有管理账号，管理功能不可用）'}`);
    // 只打印账号名和权限，不打印密码
    const names = accounts.list().map((account) => `${account.username}（${ROLE_NAMES[account.role]}）`).join('、');
    console.log(`  管理账号    ${names || '未设置'}（密码以哈希存在数据库里）`);
    if (PUBLIC_BASE_URL) console.log(`  对外地址    ${PUBLIC_BASE_URL}（二维码里编的就是这个地址）`);
    console.log(`  数据库      ${DB_FILE}`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
