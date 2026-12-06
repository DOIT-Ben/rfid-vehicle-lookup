// 管理接口的输入校验和车辆标识生成
import { randomInt } from 'node:crypto';
import { normalizePlate, plateError } from '../public/plate.js';

const TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const TOKEN = /^[A-Za-z0-9_-]{1,32}$/;
export const MAX_SITE_NAME_LENGTH = 30;
export const MAX_ORG_NAME_LENGTH = 20;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const MIN_USERNAME_LENGTH = 2;
export const MAX_USERNAME_LENGTH = 32;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

// 接受 YYYY-MM-DDTHH:mm（表单控件给的）或带秒的完整时间，统一成 YYYY-MM-DD HH:mm:ss
export function normalizeTime(input) {
  const text = String(input ?? '').trim().replace('T', ' ');
  const full = text.length === 16 ? `${text}:00` : text;
  const match = TIME.exec(full);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const valid = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .every((part, i) => part === [year, month, day, hour, minute, second][i]);
  return valid ? full : null;
}

// 返回 { errors, value }：errors 是 字段名 → 提示文字，value 在没有错误时才有值。
// 车牌号不限格式，只查 plate.js 里的三条（不能为空、限长、不带控制字符）
export function validateVehicle(body) {
  const errors = {};
  const plate = normalizePlate(body?.plate);
  const owner = String(body?.owner ?? '').trim();
  const registeredAt = normalizeTime(body?.registeredAt);
  const plateProblem = plateError(plate);
  if (plateProblem) errors.plate = plateProblem;
  if (!owner) errors.owner = '请填写车主姓名';
  else if ([...owner].length > 32) errors.owner = '车主姓名最多 32 个字';
  if (!registeredAt) errors.registeredAt = '请填写有效的入网时间';
  return {
    errors,
    value: Object.keys(errors).length ? null : { plate, owner, registeredAt },
  };
}

export function normalizeToken(input) {
  const token = String(input ?? '').trim();
  return TOKEN.test(token) ? token : null;
}

// 名称类输入共用的门槛：不能为空、限长、不带换行等控制字符
function validateName(input, field, label, maxLength) {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!name) return { errors: { [field]: `请填写${label}` }, value: null };
  if ([...name].length > maxLength) return { errors: { [field]: `${label}最多 ${maxLength} 个字` }, value: null };
  if (CONTROL_CHAR.test(name)) return { errors: { [field]: `${label}里不能有换行或控制字符` }, value: null };
  return { errors: {}, value: name };
}

// 系统名称会写进扫码页标题和后台顶栏
export function validateSiteName(input) {
  return validateName(input, 'siteName', '系统名称', MAX_SITE_NAME_LENGTH);
}

// 单位名称会写进登录页标题（「单位名称（车管系统）」），标题只有一行，所以上限更短
export function validateOrgName(input) {
  return validateName(input, 'orgName', '单位名称', MAX_ORG_NAME_LENGTH);
}

// 新密码的门槛；返回提示文字，没有问题时返回空串
export function newPasswordProblem(input) {
  const length = typeof input === 'string' ? [...input].length : 0;
  if (length < MIN_PASSWORD_LENGTH) return `新密码至少 ${MIN_PASSWORD_LENGTH} 位`;
  if (length > MAX_PASSWORD_LENGTH) return `新密码最多 ${MAX_PASSWORD_LENGTH} 位`;
  return '';
}

// 登录账号的门槛：2 到 32 位，不能带空白和控制字符（输错一位就登不进，所以不留前后空格）；返回提示文字，没有问题时返回空串
export function usernameProblem(input) {
  const name = typeof input === 'string' ? input : '';
  const length = [...name].length;
  if (length < MIN_USERNAME_LENGTH) return `账号至少 ${MIN_USERNAME_LENGTH} 位`;
  if (length > MAX_USERNAME_LENGTH) return `账号最多 ${MAX_USERNAME_LENGTH} 位`;
  if (/[\s\u0000-\u001f\u007f]/.test(name)) return '账号里不能有空格或控制字符';
  return '';
}

// 自动生成的标识是一串 8 位数字（10 打头）：它印在贴纸上二维码的下面，就是车牌的编号。已经被占掉的重新生成
export function generateToken(existing = () => false) {
  let token;
  do {
    token = `10${Array.from({ length: 6 }, () => String(randomInt(10))).join('')}`;
  } while (existing(token));
  return token;
}
