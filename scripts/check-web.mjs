/**
 * scripts/check-web.mjs —— 静态托管检查。
 *
 * 为什么单独检查这一层：前端出错时的表现往往是"白屏"，而原因通常是
 * **MIME 类型不对**（浏览器会拒绝执行 content-type 不是 text/javascript 的 ES 模块）、
 * 路径算错、或者文件根本没被托管。这些都不会有报错提示，只能主动验。
 *
 * 用法：node scripts/check-web.mjs
 * 退出码：0 全通过；1 有失败。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 5200;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 期望的 MIME 前缀（浏览器对 ES 模块的要求最严格）。 */
const EXPECTED = [
  ['/', 'text/html'],
  ['/index.html', 'text/html'],
  ['/css/app.css', 'text/css'],
  ['/js/app.js', 'text/javascript'],
  ['/js/dom.js', 'text/javascript'],
  ['/js/api.js', 'text/javascript'],
  ['/js/state.js', 'text/javascript'],
  ['/js/sidebar.js', 'text/javascript'],
  ['/js/import.js', 'text/javascript'],
  ['/js/viewer.js', 'text/javascript'],
  ['/js/analysis.js', 'text/javascript'],
  ['/js/chat.js', 'text/javascript'],
  ['/js/settings.js', 'text/javascript'],
  ['/js/pdf-extract.js', 'text/javascript'],
];

console.log('');
console.log('═'.repeat(62));
console.log('  静态托管检查');
console.log('═'.repeat(62));
console.log(`  端口 ${PORT}   根目录 web/`);
console.log('');

const server = spawn(process.execPath, ['server.js', '--port', String(PORT)], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => {
  log += d.toString();
});
server.stderr.on('data', (d) => {
  log += d.toString();
});

let failed = 0;

try {
  // 等就绪
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(300);
  }
  if (!ready) {
    console.log('❌ 服务没有在 30 秒内就绪');
    console.log(log.slice(-2000));
    failed += 1;
    throw new Error('服务未就绪');
  }

  console.log('▶ 逐个检查前端资源');
  for (const [urlPath, expectedType] of EXPECTED) {
    let res;
    try {
      res = await fetch(`${BASE}${urlPath}`);
    } catch (err) {
      record(urlPath, false, `请求失败：${err.message}`);
      failed += 1;
      continue;
    }
    if (!res.ok) {
      record(urlPath, false, `HTTP ${res.status}`);
      failed += 1;
      continue;
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    const body = await res.text();
    if (!type.startsWith(expectedType)) {
      record(urlPath, false, `content-type 是 ${type}，期望 ${expectedType}`);
      failed += 1;
    } else if (!body.length) {
      record(urlPath, false, '响应体为空');
      failed += 1;
    } else {
      record(urlPath, true, `${type} · ${(body.length / 1024).toFixed(1)} KB`);
    }
  }

  console.log('');
  console.log('▶ 内容与回落行为');

  // index.html 必须真的引用了入口模块
  const html = await (await fetch(`${BASE}/`)).text();
  record(
    'index.html 引用了 /js/app.js',
    html.includes('/js/app.js') && html.includes('type="module"'),
    '',
  );
  record('index.html 引用了 /css/app.css', html.includes('/css/app.css'), '');

  // 未知路径应回落 index.html（前端自己做视图切换）
  const spa = await fetch(`${BASE}/some/unknown/view`);
  record('未知路径回落 index.html', spa.ok && (await spa.text()).includes('<div class="app"'), `HTTP ${spa.status}`);

  // 带扩展名的不存在文件应 404，而不是回落成 html
  const missing = await fetch(`${BASE}/js/nope.js`);
  record('不存在的 .js 返回 404', missing.status === 404, `HTTP ${missing.status}`);

  // 目录穿越必须被挡住
  const traversal = await fetch(`${BASE}/../package.json`);
  record(
    '目录穿越被拦截',
    traversal.status === 403 || traversal.status === 404,
    `HTTP ${traversal.status}`,
  );

  // 前端模块之间的 import 路径必须真实存在（浏览器不会告诉我们，只能这里查）
  console.log('');
  console.log('▶ 前端模块 import 路径存在性');
  const jsDir = path.join(ROOT, 'web', 'js');
  const files = (await fs.readdir(jsDir)).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    const src = await fs.readFile(path.join(jsDir, file), 'utf8');
    const imports = [...src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
    const dynamicImports = [...src.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    const targets = [...new Set([...imports, ...dynamicImports])];
    const bad = [];
    for (const spec of targets) {
      const resolved = path.resolve(jsDir, spec);
      try {
        await fs.access(resolved);
      } catch {
        bad.push(spec);
      }
    }
    if (targets.length === 0) continue;
    record(`${file} → ${targets.length} 个相对导入`, bad.length === 0, bad.length ? `找不到：${bad.join(', ')}` : '');
    if (bad.length) failed += 1;
  }
} catch (err) {
  console.log('');
  console.log(`检查中断：${err.message}`);
  failed += 1;
} finally {
  server.kill();
}

console.log('');
console.log('═'.repeat(62));
const pass = results.filter((r) => r.ok).length;
console.log(`  通过 ${pass}　失败 ${failed || results.filter((r) => !r.ok).length}`);
console.log('═'.repeat(62));
if (failed > 0) {
  console.log('');
  console.log('  服务端输出（末尾 1500 字）：');
  console.log(log.slice(-1500));
}
console.log('');

process.exitCode = failed > 0 ? 1 : 0;
