/**
 * scripts/shot.mjs —— 用 Chrome DevTools Protocol 给界面截图。
 *
 * 为什么不用 `--screenshot` 那条简单路子：
 *   `--screenshot` + `--virtual-time-budget` 会在页面 load 之后立刻拍，
 *   而本应用的界面是「加载完 → 再异步取课程/课件 → 再渲染」的，
 *   结果永远拍到空状态（实测三张图字节数完全一样，就是这个原因）。
 *
 * CDP 能等到**条件成立**再拍，还能模拟点击 —— 于是「点分析本页有没有反馈」
 * 这类交互也能自动验，而不是只能靠人看。
 *
 * 用法：
 *   node scripts/shot.mjs --url "http://127.0.0.1:5178/#deck=xxx" \
 *        --wait "document.querySelectorAll('.page-thumb').length>0" \
 *        --click "#v-analyze" --settle 1500 \
 *        --out tmp/shots/ui.png
 *
 * 参数：
 *   --url    要打开的地址（必填）
 *   --out    输出 png 路径（必填）
 *   --wait   等到这个 JS 表达式为真再拍（默认：document.readyState==='complete'）
 *   --click  点击这个选择器（可重复；每次点击后等 --settle 毫秒）
 *   --settle 点击后额外等待毫秒（默认 800）
 *   --timeout 等待条件的最长时间毫秒（默认 30000）
 *   --width/--height 视口尺寸（默认 1680x1000）
 *   --color-scheme 仿真系统配色偏好（light 或 dark；默认跟随系统）
 *   也支持 --dump <path>：把最终 DOM 写到文件，便于用文本检查内容
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
function argAll(name) {
  const out = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === `--${name}` && process.argv[i + 1] !== undefined) out.push(process.argv[i + 1]);
  }
  return out;
}

const URL_TO_OPEN = arg('url');
const OUT = arg('out');
if (!URL_TO_OPEN || !OUT) {
  console.error('用法：node scripts/shot.mjs --url <地址> --out <png 路径> [--wait <js>] [--click <选择器>]');
  process.exit(2);
}

const WAIT_EXPR = arg('wait', "document.readyState==='complete'");
const CLICKS = argAll('click');
const SETTLE = Number(arg('settle', '800'));
const TIMEOUT = Number(arg('timeout', '30000'));
const WIDTH = Number(arg('width', '1680'));
const HEIGHT = Number(arg('height', '1000'));
const COLOR_SCHEME = arg('color-scheme', null);
const DUMP = arg('dump', null);
const EVALS = argAll('eval');
const PORT = Number(arg('debug-port', '9333'));

if (COLOR_SCHEME && !['light', 'dark'].includes(COLOR_SCHEME)) {
  console.error('--color-scheme 只接受 light 或 dark');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** 极简 CDP 客户端：只实现本脚本需要的 send / on。 */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${msg.error.message} (${entry.method})`));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(fn);
  }

  /** 在页面里执行 JS 并取回值（异常会被转成 reject）。 */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? '页面脚本抛错');
    }
    return result.result?.value;
  }
}

const exe = findBrowser();
if (!exe) {
  console.error('找不到 Edge 或 Chrome。');
  process.exit(1);
}

const userDataDir = path.join(os.tmpdir(), `forlecture-cdp-${Date.now()}`);
const consoleErrors = [];

const browser = spawn(
  exe,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws = null;
try {
  // ── 等调试端口就绪
  let target = null;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch {
      /* 端口还没起来 */
    }
    await sleep(300);
  }
  if (!target) throw new Error('浏览器调试端口没有就绪');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true });
  });

  const cdp = new CDP(ws);
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      consoleErrors.push((p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    consoleErrors.push(p.exceptionDetails?.exception?.description ?? '未捕获异常');
  });
  // 自动接受 confirm/alert，否则页面里一个 window.confirm 就会把脚本挂死在对话框上
  cdp.on('Page.javascriptDialogOpening', () => {
    cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });
  if (COLOR_SCHEME) {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: COLOR_SCHEME }],
    });
  }

  // ── 打开页面
  await cdp.send('Page.navigate', { url: URL_TO_OPEN });

  // ── 等条件成立
  const waitDeadline = Date.now() + TIMEOUT;
  let satisfied = false;
  while (Date.now() < waitDeadline) {
    try {
      if (await cdp.evaluate(`Boolean(${WAIT_EXPR})`)) {
        satisfied = true;
        break;
      }
    } catch {
      /* 页面还在导航中，evaluate 可能失败 */
    }
    await sleep(250);
  }
  if (!satisfied) console.error(`⚠ 等待条件超时，仍继续截图：${WAIT_EXPR}`);
  await sleep(400); // 让 CSS 过渡与图片解码收尾

  // ── 依次点击
  for (const selector of CLICKS) {
    const hit = await cdp.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});
         if (!el) return false; el.click(); return true; })()`,
    );
    if (!hit) console.error(`⚠ 找不到要点击的元素：${selector}`);
    await sleep(SETTLE);
  }

  // ── 截图
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, Buffer.from(shot.data, 'base64'));
  const stat = await fs.stat(OUT);
  console.log(`已保存 ${OUT}（${(stat.size / 1024).toFixed(1)} KB，${WIDTH}x${HEIGHT}）`);

  // ── 可选：导出 DOM 与错误
  if (DUMP) {
    const html = await cdp.evaluate('document.documentElement.outerHTML');
    await fs.mkdir(path.dirname(DUMP), { recursive: true });
    await fs.writeFile(DUMP, html ?? '', 'utf8');
    console.log(`已保存 DOM ${DUMP}（${(html ?? '').length} 字符）`);
  }

  // ── 可选：在页面里求值并打印
  // 用途：DOM 文本里看不出「计算后的真实尺寸/样式」，而这恰恰是验证布局改动的关键。
  for (const expr of EVALS) {
    try {
      const value = await cdp.evaluate(expr);
      console.log(`eval  ${expr}\n  => ${JSON.stringify(value)}`);
    } catch (err) {
      console.error(`eval  ${expr} 失败：${err.message}`);
    }
  }

  // ── 报告页面上的自定义错误标记与空白检查
  try {
    const lastError = await cdp.evaluate('document.documentElement.dataset.lastError || ""');
    if (lastError) console.error(`⚠ 页面记录了错误：${lastError}`);
  } catch {
    /* 忽略 */
  }

  if (consoleErrors.length) {
    console.error('');
    console.error(`⚠ 控制台里有 ${consoleErrors.length} 条错误：`);
    for (const e of consoleErrors.slice(0, 10)) console.error(`   · ${String(e).split('\n')[0]}`);
  } else {
    console.log('控制台无错误。');
  }
} catch (err) {
  console.error(`截图失败：${err.message}`);
  process.exitCode = 1;
} finally {
  try {
    ws?.close();
  } catch {
    /* 忽略 */
  }
  browser.kill();
  await sleep(400);
  await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
