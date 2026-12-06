// 系统设置：存在数据库的 settings 表里（键值对），只通过管理接口改
import { readSetting, transaction, writeSetting } from './db.mjs';

export const DEFAULT_SITE_NAME = '非机动车车辆管理系统';
export const DEFAULT_ORG_NAME = '示例单位';

export function createSettings(db) {
  return {
    // 没设置过名称时用默认名
    get siteName() {
      return readSetting(db, 'siteName') || DEFAULT_SITE_NAME;
    },
    // 单位名称显示在登录页标题上，写成「单位名称（车管系统）」
    get orgName() {
      return readSetting(db, 'orgName') || DEFAULT_ORG_NAME;
    },
    // patch 里值为 null 的键表示删掉这一项；一次写入放在一个事务里
    async update(patch) {
      transaction(db, () => {
        for (const [key, value] of Object.entries(patch)) writeSetting(db, key, value);
      });
    },
  };
}
