import { drawWatermarkTile, renderSealDataUrl } from './graphics.js';

const $ = (id) => document.getElementById(id);
// 两个图标取自对方页面用的图标库：出错提示的红色圆叉、预览右上角的关闭
const ERROR_ICON = 'M512 64a448 448 0 1 1 0 896 448 448 0 0 1 0-896zm0 393.664L407.936 353.6a38.4 38.4 0 1 0-54.336 54.336L457.664 512 353.6 616.064a38.4 38.4 0 1 0 54.336 54.336L512 566.336 616.064 670.4a38.4 38.4 0 1 0 54.336-54.336L566.336 512 670.4 407.936a38.4 38.4 0 1 0-54.336-54.336L512 457.664z';
const CLOSE_ICON = 'M764.288 214.592 512 466.88 259.712 214.592a31.936 31.936 0 0 0-45.12 45.12L466.752 512 214.528 764.224a31.936 31.936 0 1 0 45.12 45.184L512 557.184l252.288 252.288a31.936 31.936 0 0 0 45.12-45.12L557.12 512.064l252.288-252.352a31.936 31.936 0 1 0-45.12-45.184z';

const pad = (n) => String(n).padStart(2, '0');
const MIN_SCALE = 1;
const MAX_SCALE = 5;

function nowText(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// 地址里的标签编号。官方写法是 /#/mobile/rfidInfo?uuid=编号；以前印出去的二维码是 /?t=编号，继续认
function tokenFromUrl() {
  const question = location.hash.indexOf('?');
  if (question !== -1) {
    const uuid = new URLSearchParams(location.hash.slice(question + 1)).get('uuid');
    if (uuid) return uuid;
  }
  const search = new URLSearchParams(location.search);
  return search.get('uuid') || search.get('t');
}

// 顶上居中的红色提示条：从上面滑下来，3 秒后滑走
function toast(message) {
  document.querySelector('.el-message')?.remove();
  const el = document.createElement('div');
  el.className = 'el-message el-message--error el-message-fade-enter-from';
  el.setAttribute('role', 'alert');
  el.style.top = '16px';
  el.style.zIndex = '2002';
  el.innerHTML = `<i class="el-icon el-message__icon"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><path fill="currentColor" d="${ERROR_ICON}"/></svg></i><p class="el-message__content"></p>`;
  el.querySelector('p').textContent = message;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.remove('el-message-fade-enter-from'));
  setTimeout(() => {
    el.classList.add('el-message-fade-leave-to');
    setTimeout(() => el.remove(), 300);
  }, 3000);
}

// 全页平铺的水印：铺满视口并随横竖屏/微信工具栏伸缩自适应，不挡点击
function showWatermark(text) {
  $('watermark')?.remove();
  const url = drawWatermarkTile(document.createElement('canvas'), text);
  const layer = document.createElement('div');
  layer.id = 'watermark';
  layer.style.pointerEvents = 'none';
  layer.style.position = 'fixed';
  layer.style.inset = '0';
  layer.style.width = '100%';
  layer.style.height = '100%';
  layer.style.zIndex = '10000000';
  layer.style.background = `url(${url}) left top repeat`;
  document.body.appendChild(layer);
}

function clearVehicle() {
  $('watermark')?.remove();
  $('plate').textContent = '';
  $('owner').textContent = '';
  $('time').textContent = '';
  $('seal').replaceChildren();
}

function touchDistance(touches) {
  const dx = touches[0].pageX - touches[1].pageX;
  const dy = touches[0].pageY - touches[1].pageY;
  return Math.hypot(dx, dy);
}

// 点开防伪图后的全屏预览：滚轮/双指缩放、单指/鼠标拖动、双击复位、右上角关闭、Esc 也关
function openViewer(src) {
  document.querySelector('.el-image-viewer__wrapper')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'el-image-viewer__wrapper';
  wrap.style.zIndex = '999';
  wrap.innerHTML = `
    <div class="el-image-viewer__mask"></div>
    <span class="el-image-viewer__btn el-image-viewer__close" role="button" aria-label="关闭"><i class="el-icon"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><path fill="currentColor" d="${CLOSE_ICON}"/></svg></i></span>
    <div class="el-image-viewer__canvas"><img class="el-image-viewer__img" alt=""></div>`;
  const img = wrap.querySelector('img');
  const transform = { scale: 1, x: 0, y: 0, transition: false };
  const clampScale = (value) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(value.toFixed(3))));
  const apply = () => {
    const { scale, x, y, transition } = transform;
    img.style.transition = transition ? 'transform .25s ease' : '';
    img.style.transform = `scale(${scale}) translate(${x / scale}px, ${y / scale}px)`;
  };
  const reset = () => {
    transform.scale = 1;
    transform.x = 0;
    transform.y = 0;
    transform.transition = true;
    apply();
  };
  img.src = src;
  apply();
  document.body.appendChild(wrap);

  let drag = null;
  let pinch = null;
  let lastTap = 0;
  const startDrag = (x, y) => { drag = { x, y, offsetX: transform.x, offsetY: transform.y }; pinch = null; transform.transition = false; };
  const moveDrag = (x, y) => { if (!drag) return; transform.x = drag.offsetX + x - drag.x; transform.y = drag.offsetY + y - drag.y; apply(); };
  const onMouseDown = (event) => { if (event.button === 0) { event.preventDefault(); startDrag(event.pageX, event.pageY); } };
  const onMouseMove = (event) => moveDrag(event.pageX, event.pageY);
  const onMouseUp = () => { drag = null; pinch = null; };
  const onTouchStart = (event) => {
    if (event.touches.length === 2) {
      drag = null;
      pinch = { distance: Math.max(1, touchDistance(event.touches)), scale: transform.scale };
      transform.transition = false;
      return;
    }
    if (event.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 280) {
        lastTap = 0;
        reset();
        return;
      }
      lastTap = now;
      startDrag(event.touches[0].pageX, event.touches[0].pageY);
    }
  };
  const onTouchMove = (event) => {
    event.preventDefault();
    if (event.touches.length === 2 && pinch) {
      const factor = touchDistance(event.touches) / pinch.distance;
      transform.scale = clampScale(pinch.scale * factor);
      apply();
      return;
    }
    if (event.touches.length === 1 && drag) {
      moveDrag(event.touches[0].pageX, event.touches[0].pageY);
    }
  };
  const onTouchEnd = (event) => {
    if (event.touches.length === 1) {
      startDrag(event.touches[0].pageX, event.touches[0].pageY);
    } else if (event.touches.length === 0) {
      drag = null;
      pinch = null;
    }
  };
  const onWheel = (event) => {
    if (event.ctrlKey) return;
    transform.scale = clampScale(transform.scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2));
    transform.transition = false;
    apply();
  };
  const close = () => {
    wrap.remove();
    for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
  };
  const onKey = (event) => { if (event.key === 'Escape') close(); };
  // 触摸移动需要 preventDefault 防止微信/Safari 下拉回弹穿透
  const listeners = [
    [wrap.querySelector('.el-image-viewer__close'), 'click', close, false],
    [img, 'dblclick', reset, false],
    [img, 'mousedown', onMouseDown, false], [document, 'mousemove', onMouseMove, false], [document, 'mouseup', onMouseUp, false],
    [wrap, 'touchstart', onTouchStart, false], [wrap, 'touchmove', onTouchMove, false], [wrap, 'touchend', onTouchEnd, false],
    [document, 'keydown', onKey, false], [document, 'wheel', onWheel, true],
  ];
  for (const [target, type, listener, passive] of listeners) target.addEventListener(type, listener, { passive });
}

let loadSeq = 0;

async function main() {
  const seq = ++loadSeq;
  clearVehicle();
  const token = tokenFromUrl();
  if (!token) return toast('未指定车辆');

  let response;
  let vehicle = null;
  try {
    response = await fetch(`/api/vehicle?t=${encodeURIComponent(token)}`);
    // 回包要读完：不读的话浏览器会把这次请求一直挂着
    const body = await response.text();
    if (response.ok) vehicle = JSON.parse(body);
  } catch {
    if (seq === loadSeq) toast('查询失败，请稍后重试');
    return;
  }
  if (seq !== loadSeq) return;
  if (response.status === 404) return toast('未查询到车辆信息');
  if (!vehicle) return toast('查询失败，请稍后重试');

  const sealUrl = renderSealDataUrl(vehicle.plate, vehicle.token);
  showWatermark(`${vehicle.plate}#${nowText()}`);
  $('plate').textContent = vehicle.plate;
  $('owner').textContent = vehicle.owner;
  $('time').textContent = vehicle.registeredAt;
  $('seal').innerHTML = '<div class="el-image"><img class="el-image__inner el-image__preview" alt=""></div>';
  const image = $('seal').querySelector('img');
  image.addEventListener('click', () => openViewer(sealUrl));
  image.src = sealUrl;
}

window.addEventListener('hashchange', main);
main();
