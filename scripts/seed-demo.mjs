/**
 * scripts/seed-demo.mjs —— 往正在运行的服务里灌一份演示数据。
 *
 * 用途：让界面有真实内容可看/可截图，而不是空状态。
 * 它会：建课程 → 导入测试 PPTX → 等摄取 → 分析第 1 页 → 建线程问一句 → 再分析第 2 页。
 *
 * 前置：已经跑着 node server.js（默认 5178），且 tmp/test-deck.pptx 存在。
 * 用法：node scripts/seed-demo.mjs [--base http://127.0.0.1:5178]
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const BASE = argValue('--base', 'http://127.0.0.1:5178');
const PPTX = path.join(ROOT, 'tmp', 'test-deck.pptx');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, { method = 'GET', body, raw, contentType } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (raw) {
    init.body = raw;
    init.headers['content-type'] = contentType ?? 'application/octet-stream';
  }
  const res = await fetch(`${BASE}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  if (!res.ok) throw new Error(`${method} ${pathname} → ${res.status} ${text.slice(0, 200)}`);
  return json;
}

const health = await api('/api/health');
if (!health?.api?.hasApiKey) {
  console.error('服务未配置 API Key，无法生成分析结果。请先在设置页配置。');
  process.exit(1);
}

console.log('建课程…');
let course = await api('/api/courses', { method: 'POST', body: { name: '机器学习', color: '#4f8cff' } });
// 再建一个空课程，让侧栏看起来更像真实使用
await api('/api/courses', { method: 'POST', body: { name: '算法设计与分析', color: '#e0803c' } });

console.log('建课件…');
const deck = await api(`/api/courses/${course.id}/decks`, {
  method: 'POST',
  body: { title: '第3讲 卷积神经网络', originalName: 'lecture03.pptx', sourceType: 'pptx', ext: 'pptx' },
});

console.log('上传并等待服务端渲染…');
const bytes = await fs.readFile(PPTX);
await api(`/api/decks/${deck.id}/source?ext=pptx`, { method: 'PUT', raw: bytes });
for (let i = 0; i < 300; i += 1) {
  const s = await api(`/api/decks/${deck.id}/render/status`);
  if (s.stage === 'ready') {
    console.log(`  渲染完成：${s.imageCount} 页`);
    break;
  }
  if (s.stage === 'failed') throw new Error(`渲染失败：${s.error}`);
  await sleep(1000);
}

const pages = (await api(`/api/decks/${deck.id}/pages`)).pages;
console.log(`共 ${pages.length} 页`);

console.log('分析第 1 页…');
const p1 = await api(`/api/decks/${deck.id}/pages/${pages[0].id}/analyze`, { method: 'POST', body: {} });
console.log(`  状态 ${p1.analysis.status}，标题「${p1.analysis.result?.title ?? '（无）'}」`);

console.log('分析第 2 页…');
await api(`/api/decks/${deck.id}/pages/${pages[1].id}/analyze`, { method: 'POST', body: {} });

console.log('建对话并提问…');
const thread = await api(`/api/decks/${deck.id}/threads`, {
  method: 'POST',
  body: { scope: { type: 'page', pageId: pages[0].id } },
});
const res = await fetch(`${BASE}/api/decks/${deck.id}/threads/${thread.id}/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ question: '这一页的标题是什么意思？用两句话说明。' }),
});
await res.text();

console.log('');
console.log('完成。演示数据：');
console.log(`  课程 id  ${course.id}（机器学习）`);
console.log(`  课件 id  ${deck.id}（第3讲 卷积神经网络，${pages.length} 页）`);
console.log('');
console.log(`打开 ${BASE} 查看。`);
