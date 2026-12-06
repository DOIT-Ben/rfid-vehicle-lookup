// 旧版把车辆和设置分别存在 vehicles.json 和 settings.json 里。第一次用数据库启动时把两个文件的内容搬进来，
// 搬过一次就在 settings 表里记一笔，之后不再读这两个文件（文件原样留着当备份）
import { readFileSync } from 'node:fs';
import { readSetting, stamp, transaction, writeSetting } from './db.mjs';
import { DEFAULT_ADMIN_USERNAME } from './accounts.mjs';

function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} 里应该是一个对象`);
  return data;
}

// 返回这次搬了多少：vehicles 条数、跳过的坏记录数、有没有搬名称和管理员
export function importLegacyJson(db, { vehiclesFile, settingsFile }) {
  const summary = { vehicles: 0, skipped: 0, siteName: false, admin: false };
  if (readSetting(db, 'legacy_vehicles_imported') === null) {
    const data = readJson(vehiclesFile);
    transaction(db, () => {
      if (data) {
        if (!Array.isArray(data.vehicles)) throw new Error(`${vehiclesFile} 里没有 vehicles 数组`);
        const insert = db.prepare('INSERT OR IGNORE INTO vehicles (token, plate, owner, registered_at, created_at) VALUES (?, ?, ?, ?, ?)');
        const now = stamp();
        for (const vehicle of data.vehicles) {
          const complete = vehicle && typeof vehicle === 'object' && ['token', 'plate', 'owner', 'registeredAt'].every((key) => typeof vehicle[key] === 'string' && vehicle[key]);
          if (!complete) {
            summary.skipped++;
            continue;
          }
          summary.vehicles += Number(insert.run(vehicle.token, vehicle.plate, vehicle.owner, vehicle.registeredAt, now).changes);
        }
      }
      writeSetting(db, 'legacy_vehicles_imported', stamp());
    });
  }
  if (readSetting(db, 'legacy_settings_imported') === null) {
    const data = readJson(settingsFile);
    transaction(db, () => {
      if (data) {
        if (typeof data.siteName === 'string' && data.siteName) {
          writeSetting(db, 'siteName', data.siteName);
          summary.siteName = true;
        }
        // 管理员只在数据库里还没有时搬，搬进来的就是超级管理员；记录本身合不合法由启动时的密码模块检查，不合法就报错停下
        if (typeof data.adminPassword === 'string' && data.adminPassword && !db.prepare('SELECT 1 FROM admins').get()) {
          db.prepare("INSERT INTO admins (username, password_hash, role, created_at, updated_at) VALUES (?, ?, 'superadmin', ?, ?)").run(DEFAULT_ADMIN_USERNAME, data.adminPassword, stamp(), stamp());
          summary.admin = true;
        }
      }
      writeSetting(db, 'legacy_settings_imported', stamp());
    });
  }
  return summary;
}
