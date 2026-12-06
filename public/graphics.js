// 防伪图和页面水印：只接收数据、返回 SVG 或往一块画布上画，浏览器和测试共用
// 防伪图按官方核验页样本（428×72）还原：白底、三排圆环、深红车牌号与前导汉字豆腐块、半透明叠印射线与连续正弦波纹；
// 放开车牌格式后支持任意长度车牌自动缩放居中，避免超出画布截断。

const SEAL_WIDTH = 428;
const SEAL_HEIGHT = 72;
// 左前导汉字占位方框（模拟服务端缺中文字体时的豆腐块）：宽、高、上边位置、线宽
const BOX = { x: 0, y: 24.4, width: 16.3, height: 32.2, stroke: 2 };
const BOX_COLOR = '#3d0b10';
const BOX_GAP = 7.4;
const CODE = { size: 37.6, spacing: 3.2, baseline: 52.4, color: '#871915' };
const MAX_CODE_WIDTH = SEAL_WIDTH - 24;
// Arial 粗体每个字的宽度（千分之一字宽），用来算牌号整体占多宽
const GLYPH_WIDTH = {
  A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 556,
  K: 722, L: 611, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611,
  U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
};
const GLYPH_WIDTH_DIGIT = 556;
const GLYPH_WIDTH_NARROW = 333;
const GLYPH_WIDTH_CJK = 1000;
const LEADING_CJK = /^[\u4e00-\u9fa5]+/;

function hashSeed(text) {
  let h = 0x811c9dc5;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193);
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeXml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const round = (value) => Math.round(value * 100) / 100;

// 颜色从左到右渐变，渐变按画布坐标算，每条线、每个圆都用同一条
function gradients() {
  const stop = (from, to) => `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>`;
  return (
    `<defs>` +
    `<linearGradient id="ring-top" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${SEAL_WIDTH}" y2="0">${stop('#363ba3', '#8ed9d4')}</linearGradient>` +
    `<linearGradient id="ring-mid" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${SEAL_WIDTH}" y2="0">${stop('#3853b2', '#82d4d9')}</linearGradient>` +
    `<linearGradient id="ring-bottom" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${SEAL_WIDTH}" y2="0">${stop('#3c6ebe', '#7dcddf')}</linearGradient>` +
    `<linearGradient id="ray" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${SEAL_WIDTH}" y2="0">${stop('#3448ba', '#6bc6dc')}</linearGradient>` +
    `<linearGradient id="wave" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${SEAL_WIDTH}" y2="0">${stop('#58c3e0', '#2b3cc4')}</linearGradient>` +
    `</defs>`
  );
}

// 上中下三排圆环，每排 15 个；中排透明度更柔和，下排被图片底边切掉一截
function ringRows() {
  const radius = 10.4;
  const step = 28.54;
  let out = '';
  for (const [cy, fill, opacity] of [
    [10.78, 'ring-top', 0.72],
    [39.2, 'ring-mid', 0.5],
    [67.6, 'ring-bottom', 0.72],
  ]) {
    for (let k = 0; k < 15; k++) {
      out += `<circle cx="${round(11.36 + k * step)}" cy="${cy}" r="${radius}" fill="none" stroke="url(#${fill})" stroke-width="1.05" opacity="${opacity}"/>`;
    }
  }
  return out;
}

// 一束直线：都经过牌号中间偏上的一点附近，叠印在文字之上增强防伪融合感
function rays(rand) {
  const hub = { x: 228 + (rand() - 0.5) * 14, y: 31.5 + (rand() - 0.5) * 4 };
  const count = 14;
  let out = '';
  for (let i = 0; i < count; i++) {
    const slot = -90 + (180 * (i + 0.5)) / count;
    const angle = (Math.sign(slot) * 48 * (Math.abs(slot) / 90) ** 1.3 + (rand() - 0.5) * 8) * (Math.PI / 180);
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const x = hub.x + (rand() - 0.5) * 6;
    const y = hub.y + (rand() - 0.5) * 4;
    // 从这一点往两头画到画布边上
    const reach = (value, delta, limit) => (delta > 0 ? (limit - value) / delta : delta < 0 ? -value / delta : Infinity);
    const forward = Math.min(reach(x, dx, SEAL_WIDTH), reach(y, dy, SEAL_HEIGHT));
    const backward = Math.min(reach(x, -dx, SEAL_WIDTH), reach(y, -dy, SEAL_HEIGHT));
    out += `<line x1="${round(x - dx * backward)}" y1="${round(y - dy * backward)}" x2="${round(x + dx * forward)}" y2="${round(y + dy * forward)}" stroke="url(#ray)" stroke-width="1.05" opacity="0.62"/>`;
  }
  return out;
}

// 两条连续正弦曲线，相位相同、上下错开，与官方样本的连续波纹一致
function waves(rand) {
  const period = 28.54;
  const amplitude = 13.8;
  const phase = rand() * Math.PI * 2;
  let out = '';
  for (const cy of [35.4, 49.55]) {
    const points = [];
    for (let x = 0; x <= SEAL_WIDTH; x += 1.5) {
      points.push(`${round(x)},${round(cy + amplitude * Math.sin(((x / period) * Math.PI * 2 + phase)))}`);
    }
    out += `<polyline points="${points.join(' ')}" fill="none" stroke="url(#wave)" stroke-width="1.55" stroke-linejoin="round" stroke-linecap="round" opacity="0.72"/>`;
  }
  return out;
}

function glyphUnitWidth(ch) {
  if (/[\u4e00-\u9fa5]/.test(ch)) return GLYPH_WIDTH_CJK;
  if (ch in GLYPH_WIDTH) return GLYPH_WIDTH[ch];
  if (/[0-9]/.test(ch)) return GLYPH_WIDTH_DIGIT;
  if (/[-.·•_/\\|!:,;' ]/.test(ch)) return GLYPH_WIDTH_NARROW;
  return GLYPH_WIDTH_DIGIT;
}

// 牌号去掉前导汉字后的原始渲染宽度（按未转义字符算，避免 &lt; 这类实体拉偏宽度）
function codeWidth(rawCode, fontSize = CODE.size, spacing = CODE.spacing) {
  const chars = [...rawCode];
  if (!chars.length) return 0;
  let width = 0;
  for (const ch of chars) width += (glyphUnitWidth(ch) / 1000) * fontSize;
  return width + spacing * (chars.length - 1);
}

// 防伪图：由 token 决定的固定图案。白底 + 三排圆环 + 车牌文字（前导汉字转豆腐块，长牌号自动缩放防截断）+ 顶层半透明叠印射线和正弦波
export function renderSealSvg(plate, token = plate) {
  const rand = mulberry32(hashSeed(token));
  const text = String(plate ?? '');
  const stripped = text.replace(LEADING_CJK, '');
  // 只有以汉字开头且后面还有牌号主体时，把前导汉字渲染成经典豆腐块；纯汉字或非汉字开头则原样展示主体
  const hasBox = stripped.length > 0 && stripped.length < text.length;
  const rawCode = hasBox ? stripped : text;
  const naturalWidth = (hasBox ? BOX.width + BOX_GAP : 0) + codeWidth(rawCode);
  const fit = naturalWidth > MAX_CODE_WIDTH && naturalWidth > 0 ? MAX_CODE_WIDTH / naturalWidth : 1;
  const fontSize = round(CODE.size * fit);
  const spacing = round(CODE.spacing * fit);
  const boxWidth = round(BOX.width * fit);
  const boxHeight = round(BOX.height * fit);
  const boxGap = round(BOX_GAP * fit);
  const totalWidth = (hasBox ? boxWidth + boxGap : 0) + codeWidth(rawCode, fontSize, spacing);
  const startX = round((SEAL_WIDTH - totalWidth) / 2);
  // 按画布垂直视觉中心对齐：缩放后文字与方框仍然居中不偏下
  const baseline = round(39 + fontSize * 0.356);
  const boxY = round(baseline - boxHeight + 2.4 * fit);
  const codeX = round(hasBox ? startX + boxWidth + boxGap : startX);
  const escapedCode = escapeXml(rawCode);
  const boxPart = hasBox
    ? `<rect x="${startX}" y="${boxY}" width="${boxWidth}" height="${boxHeight}" fill="none" stroke="${BOX_COLOR}" stroke-width="${round(BOX.stroke * Math.max(0.75, fit))}"/>`
    : '';
  const parts = [
    gradients(),
    `<rect width="${SEAL_WIDTH}" height="${SEAL_HEIGHT}" fill="#ffffff"/>`,
    ringRows(),
    boxPart,
    `<text x="${codeX}" y="${baseline}" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${fontSize}" letter-spacing="${spacing}" fill="${CODE.color}">${escapedCode}</text>`,
    `<g style="mix-blend-mode:multiply">${rays(rand)}${waves(rand)}</g>`,
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SEAL_WIDTH}" height="${SEAL_HEIGHT}" viewBox="0 0 ${SEAL_WIDTH} ${SEAL_HEIGHT}">${parts.join('')}</svg>`;
}

// 页面上用 <img> 显示的防伪图
export function renderSealDataUrl(plate, token = plate) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSealSvg(plate, token))}`;
}

// 全页平铺的水印：210 像素见方的一块，整体逆时针转 20 度，两行字（牌号在上、扫码时刻在下）。
// 字体名故意写成对方页面上那个拼错的名字（Vedana）：各平台都落到各自的默认字体，和对方页面显示一致
export const WATERMARK_TILE = 210;
export const WATERMARK_COLOR = 'rgba(30, 143, 105, 0.43)';

export function drawWatermarkTile(canvas, text, color = WATERMARK_COLOR) {
  canvas.width = WATERMARK_TILE;
  canvas.height = WATERMARK_TILE;
  const ctx = canvas.getContext('2d');
  ctx.rotate((-20 * Math.PI) / 180);
  ctx.font = '18px Vedana';
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  // 第 0 行留空，两行字分别画在 52 和 78 的高度
  const lines = ['', ...String(text).split('#')];
  lines.forEach((line, index) => ctx.fillText(line, canvas.width / 10, 26 * (index + 1)));
  return canvas.toDataURL('image/png');
}
