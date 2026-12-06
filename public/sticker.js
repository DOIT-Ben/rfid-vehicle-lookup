// 贴纸：默认红底，可切换预设色或自定义底色；左侧为二维码与编号，中间为矢量徽标与两行防拆警示文字。
// 尺寸单位为毫米，默认 90×33 mm，可在打印弹窗按实物贴纸微调。
// 预览使用 600 DPI，保存和打印使用 1200 DPI 无损 PNG（清晰度配置在 admin.js）。

export const STICKER_COLORS = [
  { name: '红色', value: '#f12726' },
  { name: '绿色', value: '#1aa64b' },
];
export const STICKER = {
  width: 90,
  height: 33,
  radius: 2,
  background: STICKER_COLORS[0].value,
  // 二维码的白块：左上角的位置和大小。白块比二维码高出一截，编号写在这一截里。
  // size 是二维码图片的边长（四周带留白），top 是二维码离白块上沿的距离；左右方向在白块里居中
  qr: { x: 1.1, y: 9.7, width: 16.1, height: 19.1, size: 14.9, top: 0.5 },
  number: { size: 2.7, paddingX: 0.6, family: 'Arial, Helvetica, sans-serif' },
  // 徽标：圆心的位置和直径
  logo: { x: 43.4, y: 13.9, size: 20.9 },
  // 徽标下面两行字：第一行中心的纵向位置、字号、行距（1.24 倍行距避免高密度打印时上下笔画粘连）
  text: { x: 43.4, y: 26.8, size: 2.55, lineHeight: 3.15, lines: ['标签撕毁无效', '无法二次使用'] },
};
export const TEXT_FAMILY = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

function roundRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

// 把贴纸画到画布上。token 是二维码下面那串编号；qr 是带留白的方形二维码图片，logo 是透明底的徽标图片；scale 是每毫米多少像素；
// background 是底色，不传就用默认的红；bleed 为 true 时用直角满铺底色，避免模切轻微偏移露白角
export function drawSticker(ctx, { token, qr, logo, background = STICKER.background, bleed = false }, scale) {
  const mm = (value) => value * scale;
  // 二维码和徽标是图片，缩着画时用高质量的取样，细线不丢
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = background;
  if (bleed) {
    ctx.fillRect(0, 0, mm(STICKER.width), mm(STICKER.height));
  } else {
    roundRect(ctx, 0, 0, mm(STICKER.width), mm(STICKER.height), mm(STICKER.radius));
    ctx.fill();
  }
  // 白块、二维码、编号（限制最大宽度，长自定义编号不冲出白块）
  const { x, y, width, height, size, top } = STICKER.qr;
  ctx.fillStyle = '#fff';
  ctx.fillRect(mm(x), mm(y), mm(width), mm(height));
  ctx.drawImage(qr, mm(x + (width - size) / 2), mm(y + top), mm(size), mm(size));
  ctx.fillStyle = '#000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${mm(STICKER.number.size)}px ${STICKER.number.family}`;
  ctx.fillText(
    String(token),
    mm(x + width / 2),
    mm(y + top + size + (height - top - size) / 2),
    mm(width - STICKER.number.paddingX * 2),
  );
  // 徽标：白色圆底，徽标盖在上面
  const { x: logoX, y: logoY, size: logoSize } = STICKER.logo;
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.arc(mm(logoX), mm(logoY), mm(logoSize / 2), 0, Math.PI * 2);
  ctx.fill();
  ctx.drawImage(logo, mm(logoX - logoSize / 2), mm(logoY - logoSize / 2), mm(logoSize), mm(logoSize));
  // 徽标下面的两行字
  ctx.fillStyle = '#000';
  ctx.font = `bold ${mm(STICKER.text.size)}px ${TEXT_FAMILY}`;
  STICKER.text.lines.forEach((line, index) => ctx.fillText(line, mm(STICKER.text.x), mm(STICKER.text.y + index * STICKER.text.lineHeight)));
}
