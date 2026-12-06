// 车辆数据：存在 SQLite 的 vehicles 表里。读直接查表，内存里不留副本；写入成功后接口才返回成功。
// admin_id 记的是录这条车牌的管理员：超级管理员看全部，管理员只看自己录的（接口决定给谁看哪些，传 adminId）
import { stamp, transaction } from './db.mjs';

// created_at 是录入时间，只在数据库里留着备查，接口不输出；created_by 是录入人的账号名，没人认领的旧记录是 null
// 每次读都顺带查到录入人的账号名（录入人被删掉后是 null）
const SELECT = `SELECT v.token, v.plate, v.owner, v.registered_at, v.admin_id, v.disabled, a.username AS created_by
  FROM vehicles v LEFT JOIN admins a ON a.id = v.admin_id`;
const toVehicle = (row) => (row ? { token: row.token, plate: row.plate, owner: row.owner, registeredAt: row.registered_at, adminId: row.admin_id, createdBy: row.created_by, disabled: Boolean(row.disabled) } : undefined);
const toDeleted = (row) => ({
  id: row.id,
  token: row.token,
  plate: row.plate,
  owner: row.owner,
  registeredAt: row.registered_at,
  createdAt: row.created_at,
  deletedAt: row.deleted_at,
});

export function createStore(db) {
  const byToken = db.prepare(`${SELECT} WHERE v.token = ?`);
  const all = db.prepare(`${SELECT} ORDER BY v.rowid`);
  const mine = db.prepare(`${SELECT} WHERE v.admin_id = ? ORDER BY v.rowid`);
  const own = db.prepare(`${SELECT} WHERE v.token = ? AND v.admin_id = ?`);
  const exists = db.prepare('SELECT 1 FROM vehicles WHERE token = ?');
  const deletedAll = db.prepare('SELECT rowid AS id, token, plate, owner, registered_at, created_at, deleted_at FROM vehicles_deleted ORDER BY deleted_at DESC, rowid DESC');
  const deletedById = db.prepare('SELECT rowid AS id, token, plate, owner, registered_at, created_at, deleted_at FROM vehicles_deleted WHERE rowid = ?');

  return {
    // scope 里给了 adminId 就只看这个人录的；不给就看全部
    list(scope = {}) {
      return (scope.adminId === undefined ? all.all() : mine.all(scope.adminId)).map(toVehicle);
    },
    // 公开查询用：不管是谁录的
    get: (token) => toVehicle(byToken.get(token)),
    // 在能看到范围里找一条；不在这个人的范围里就返回 undefined
    find: (token, scope = {}) => toVehicle(scope.adminId === undefined ? byToken.get(token) : own.get(token, scope.adminId)),
    has: (token) => exists.get(token) !== undefined,
    // 每个管理员各录了多少条：账号编号 → 条数
    countByAdmin() {
      const counts = new Map();
      for (const row of db.prepare('SELECT admin_id, count(*) AS n FROM vehicles GROUP BY admin_id').all()) {
        if (row.admin_id !== null) counts.set(row.admin_id, row.n);
      }
      return counts;
    },
    async add(vehicle) {
      db.prepare('INSERT INTO vehicles (token, plate, owner, registered_at, created_at, admin_id, disabled) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(vehicle.token, vehicle.plate, vehicle.owner, vehicle.registeredAt, stamp(), vehicle.adminId ?? null, vehicle.disabled ? 1 : 0);
      return toVehicle(byToken.get(vehicle.token));
    },
    async update(token, patch) {
      if (!exists.get(token)) throw new Error(`没有标识为 ${token} 的车辆`);
      const sets = ['plate = ?', 'owner = ?', 'registered_at = ?'];
      const args = [patch.plate, patch.owner, patch.registeredAt];
      if ('adminId' in patch) {
        sets.push('admin_id = ?');
        args.push(patch.adminId ?? null);
      }
      if ('disabled' in patch) {
        sets.push('disabled = ?');
        args.push(patch.disabled ? 1 : 0);
      }
      args.push(token);
      db.prepare(`UPDATE vehicles SET ${sets.join(', ')} WHERE token = ?`).run(...args);
      return toVehicle(byToken.get(token));
    },
    async setDisabled(token, disabled) {
      if (!exists.get(token)) throw new Error(`没有标识为 ${token} 的车辆`);
      db.prepare('UPDATE vehicles SET disabled = ? WHERE token = ?').run(disabled ? 1 : 0, token);
      return toVehicle(byToken.get(token));
    },
    setDisabledBatch(tokens, disabled, scope = {}) {
      return transaction(db, () => {
        const updated = [];
        const notFound = [];
        const flag = disabled ? 1 : 0;
        const stmt = db.prepare('UPDATE vehicles SET disabled = ? WHERE token = ?');
        for (const token of tokens) {
          const hit = scope.adminId === undefined ? byToken.get(token) : own.get(token, scope.adminId);
          if (!hit) {
            notFound.push(token);
            continue;
          }
          stmt.run(flag, token);
          updated.push(toVehicle(byToken.get(token)));
        }
        return { updated, notFound };
      });
    },
    async remove(token) {
      // 删除的记录由触发器搬到留底表
      db.prepare('DELETE FROM vehicles WHERE token = ?').run(token);
    },
    // 回收站：列出 30 天内删掉的车辆记录
    listDeleted() {
      return deletedAll.all().map(toDeleted);
    },
    // 从回收站恢复一条记录回 vehicles 表；标识已被占用时返回 conflict
    restoreDeleted(id, adminId = null) {
      return transaction(db, () => {
        const row = deletedById.get(id);
        if (!row) return { status: 'not_found' };
        if (exists.get(row.token)) return { status: 'conflict', token: row.token };
        db.prepare('INSERT INTO vehicles (token, plate, owner, registered_at, created_at, admin_id) VALUES (?, ?, ?, ?, ?, ?)')
          .run(row.token, row.plate, row.owner, row.registered_at, row.created_at, adminId);
        db.prepare('DELETE FROM vehicles_deleted WHERE rowid = ?').run(id);
        return { status: 'ok', vehicle: toVehicle(byToken.get(row.token)) };
      });
    },
    // 从回收站彻底清除一条留底记录
    purgeDeleted(id) {
      return Number(db.prepare('DELETE FROM vehicles_deleted WHERE rowid = ?').run(id).changes) > 0;
    },
  };
}
