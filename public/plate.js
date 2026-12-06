// 车牌号的整理和基础检查。服务端（src/validate.mjs）和管理页（admin.js）共用这一份，无构建步骤。
// 车牌号不限格式，保留三条基础校验：不能为空、最多 MAX_PLATE_LENGTH 个字符（与页面输入框 maxlength 一致）、不能带换行和控制字符。
export const MAX_PLATE_LENGTH = 16;

// 去掉首尾和中间的空白，全角字母数字转成半角，字母转大写，其他字符原样保留
export function normalizePlate(input) {
  return Array.from(String(input ?? '').trim())
    .map((char) => {
      const code = char.charCodeAt(0);
      return code >= 0xff01 && code <= 0xff5e ? String.fromCharCode(code - 0xfee0) : char;
    })
    .join('')
    .replace(/\s+/g, '')
    .toUpperCase();
}

// 返回给管理员看的提示，没有问题时返回空字符串。
export function plateError(plate) {
  if (!plate) return '请填写车牌号';
  if ([...plate].length > MAX_PLATE_LENGTH) return `车牌号最多 ${MAX_PLATE_LENGTH} 个字符`;
  if (/[\u0000-\u001f\u007f]/.test(plate)) return '车牌号里不能有换行或控制字符';
  return '';
}
