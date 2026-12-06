// 无界面浏览器截图，可选输出页面布局测量；只结束自己启动的浏览器实例
// 用法: node tools/shot.mjs <url> <out.png> [--width=375] [--height=812] [--scale=2.16] [--mobile] [--full] [--probe=<js 文件>] [--cookie=<name=value; ...>]
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const [url, out] = args.filter((a) => !a.startsWith('--'));
const opt = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const viewport = { width: Number(opt('width', 375)), height: Number(opt('height', 812)), deviceScaleFactor: Number(opt('scale', 2.16)), mobile: args.includes('--mobile') };
const probePath = opt('probe', '');
const cookieHeader = opt('cookie', '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!url || !out) {
  console.error('用法: node tools/shot.mjs <url> <out.png> [--width=375] [--height=812] [--scale=2.16] [--mobile] [--full] [--probe=<js 文件>] [--cookie=<name=value; ...>]');
  process.exit(1);
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error('未找到 Chrome 或 Edge，可用环境变量 CHROME_PATH 指定');
  return found;
}

async function main() {
  const profile = await mkdtemp(join(tmpdir(), 'rfid-vehicle-lookup-shot-'));
  const browser = spawn(findBrowser(), [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const exited = new Promise((resolve) => browser.once('exit', resolve));
  const guard = setTimeout(() => { browser.kill(); process.exit(2); }, 60000);

  try {
    // 端口选 0 时，浏览器把实际端口写在 profile 下的 DevToolsActivePort
    const portFile = join(profile, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(100);
      port = existsSync(portFile) ? Number((await readFile(portFile, 'utf8')).split('\n')[0]) : 0;
    }
    if (!port) throw new Error('浏览器调试端口未就绪');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find((item) => item.type === 'page');

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

    let nextId = 1;
    let inflight = 0;
    let lastChange = Date.now();
    const pending = new Map();
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message));
        else waiter.resolve(msg.result);
      } else if (msg.method === 'Network.requestWillBeSent') {
        inflight++;
        lastChange = Date.now();
      } else if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') {
        inflight--;
        lastChange = Date.now();
      }
    };

    await send('Network.enable');
    await send('Page.enable');
    // 打开页面前先放上 cookie，用于带着登录态截图
    for (const pair of cookieHeader.split(';')) {
      const at = pair.indexOf('=');
      if (at < 0) continue;
      await send('Network.setCookie', { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), url });
    }
    await send('Emulation.setDeviceMetricsOverride', viewport);
    await send('Page.navigate', { url });
    // 等页面发起的请求全部结束并留出渲染时间
    for (let i = 0; i < 150; i++) {
      await sleep(100);
      if (inflight === 0 && Date.now() - lastChange > 400) break;
    }

    if (probePath) {
      const { result } = await send('Runtime.evaluate', { expression: await readFile(probePath, 'utf8'), returnByValue: true, awaitPromise: true });
      console.log(JSON.stringify(result.value ?? result, null, 1));
    }

    if (args.includes('--full')) {
      const { cssContentSize } = await send('Page.getLayoutMetrics');
      await send('Emulation.setDeviceMetricsOverride', { ...viewport, height: Math.ceil(cssContentSize.height) });
    }
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(out, Buffer.from(data, 'base64'));
    console.log(`saved ${out}`);
    ws.close();
  } finally {
    clearTimeout(guard);
    // 结束自己启动的浏览器进程并等它退出，再清理临时 profile
    browser.kill();
    await Promise.race([exited, sleep(3000)]);
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
