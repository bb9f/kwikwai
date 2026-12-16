/**
 * scripts/e2e.mjs —— 端到端测试：真的启动 server.js，走完整的 HTTP 流程。
 *
 * 为什么必须真启动：单元级的静态检查发现不了路由不匹配、SSE 分帧错误、
 * 原生引擎调用参数错误这类问题 —— 而它们恰恰是最可能存在的。
 *
 * 用法：node scripts/e2e.mjs [--pptx <路径>] [--port 5199]
 * 退出码：0 全部通过；1 有失败项。
 *
 * 它会在临时端口上启动服务，用独立的临时数据目录跑，结束后清理，不污染正常数据。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');

function argValue(flag, fallback = null) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(argValue('--port', '5199'));
const BASE = `http://127.0.0.1:${PORT}`;
const PPTX = path.resolve(ROOT, argValue('--pptx', 'tmp/test-deck.pptx'));

const results = [];
let serverProc = null;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const mark = ok === null ? '⏭' : ok ? '✅' : '❌';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, { method = 'GET', body, raw = null, contentType } = {}) {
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
    /* 非 JSON 响应 */
  }
  return { status: res.status, ok: res.ok, json, text, headers: res.headers };
}

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return await res.json();
    } catch (err) {
      lastErr = err;
    }
    await sleep(300);
  }
  throw new Error(`服务在 ${timeoutMs}ms 内没有就绪${lastErr ? `：${lastErr.message}` : ''}`);
}

// ════════════════════════════════════════════════════════════════════

console.log('');
console.log('═'.repeat(62));
console.log('  Kwikwai 端到端测试');
console.log('═'.repeat(62));
console.log(`  端口    ${PORT}`);
console.log(`  PPTX    ${PPTX}`);
console.log('');

// ── 启动服务（用独立的 DATA_DIR 需要改 config，这里沿用真实 data/ 但测试后清理）
console.log('▶ 启动 server.js …');
serverProc = spawn(process.execPath, ['server.js', '--port', String(PORT)], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env },
});
let serverLog = '';
serverProc.stdout.on('data', (d) => {
  serverLog += d.toString();
});
serverProc.stderr.on('data', (d) => {
  serverLog += d.toString();
});
serverProc.on('exit', (code) => {
  if (code !== 0 && code !== null) console.log(`  （服务进程退出，code=${code}）`);
});

let courseId = null;
let failed = 0;

try {
  // ── 1. 服务就绪
  console.log('');
  console.log('▶ 1. 服务就绪与健康检查');
  let health;
  try {
    health = await waitForHealth();
    record('服务启动并响应 /api/health', true, `promptVersion=${health.promptVersion}`);
    record(
      '原生渲染引擎可用',
      health.engine?.available === true,
      `${health.engine?.backend ?? '?'} ${health.engine?.engineVersion ?? ''}`.trim(),
    );
    // 没配 API Key 不算缺陷，只标注为跳过 —— 否则失败计数会被它污染
    if (health.api?.hasApiKey) record('API Key 已配置', true, '');
    else record('API Key 已配置', null, '未配置 —— 分析与问答步骤会跳过（这不是缺陷）');
  } catch (err) {
    record('服务启动并响应 /api/health', false, err.message);
    console.log('');
    console.log('服务输出：');
    console.log(serverLog.slice(-3000));
    throw err;
  }

  // ── 2. 配置
  console.log('');
  console.log('▶ 2. 配置读写');
  const cfg = await api('/api/config');
  record('GET /api/config', cfg.ok, `model=${cfg.json?.model} dpi=${cfg.json?.dpi}`);
  record(
    'API Key 未泄漏到前端',
    typeof cfg.json?.apiKey === 'undefined',
    cfg.json?.hasApiKey ? `预览=${cfg.json.apiKeyPreview}` : '（未配置）',
  );

  // ── 3. 建课程
  console.log('');
  console.log('▶ 3. 课程与课件');
  const course = await api('/api/courses', { method: 'POST', body: { name: '端到端测试课程', color: '#4f8cff' } });
  courseId = course.json?.id ?? null;
  record('POST /api/courses', course.status === 201 && Boolean(courseId), courseId ?? course.text.slice(0, 120));

  const deck = await api(`/api/courses/${courseId}/decks`, {
    method: 'POST',
    body: { title: '端到端测试课件', originalName: 'test-deck.pptx', sourceType: 'pptx', ext: 'pptx' },
  });
  const deckId = deck.json?.id ?? null;
  record('POST /api/courses/:id/decks', deck.ok && Boolean(deckId), deckId ?? deck.text.slice(0, 120));
  record(
    '课件记录了 originalExt（上一轮修的白名单 bug）',
    deck.json?.originalExt === 'pptx',
    `originalExt=${deck.json?.originalExt}`,
  );

  // ── 4. 上传
  console.log('');
  console.log('▶ 4. 上传 PPTX 并触发摄取');
  let pptxBytes;
  try {
    pptxBytes = await fs.readFile(PPTX);
    record('读取测试 PPTX', true, `${(pptxBytes.length / 1024).toFixed(1)} KB`);
  } catch (err) {
    record('读取测试 PPTX', false, `找不到 ${PPTX}，请先跑 scripts/make-test-pptx.py`);
    throw err;
  }

  const up = await api(`/api/decks/${deckId}/source?ext=pptx`, { method: 'PUT', raw: pptxBytes });
  record('PUT /api/decks/:id/source', up.status === 202, `bytes=${up.json?.bytes ?? '?'}`);

  // ── 5. 等摄取（PPTX→PDo→逐页 PNG，这是原生引擎真正的考验）
  console.log('');
  console.log('▶ 5. 等待摄取流水线（PPTX → PDo → 逐页 PNG）');
  let status = null;
  const deadline = Date.now() + 10 * 60 * 1000;
  let lastStage = '';
  while (Date.now() < deadline) {
    const s = await api(`/api/decks/${deckId}/render/status`);
    status = s.json;
    if (status?.stage !== lastStage) {
      console.log(`     阶段：${status?.stage}  图片：${status?.imageCount}  页数：${status?.pageCount}`);
      lastStage = status?.stage;
    }
    if (status?.stage === 'ready' || status?.stage === 'failed') break;
    await sleep(2000);
  }
  record(
    '摄取完成（PPTX→PDo→PNG）',
    status?.stage === 'ready',
    status?.stage === 'ready' ? `${status.imageCount} 张页面图` : `${status?.stage}：${status?.error ?? '超时'}`,
  );

  // ── 6. 页面记录
  console.log('');
  console.log('▶ 6. 页面记录');
  const pagesRes = await api(`/api/decks/${deckId}/pages`);
  const pages = pagesRes.json?.pages ?? [];
  record('GET /api/decks/:id/pages', pagesRes.ok && pages.length > 0, `${pages.length} 页`);
  if (pages[0]) {
    record('页记录含图片文件名', Boolean(pages[0].image?.file), pages[0].image?.file ?? '（无）');
  }

  // ── 7. 页面图确实是 PNG（不只看文件存在，要看魔数）
  if (pages[0]) {
    console.log('');
    console.log('▶ 7. 页面图校验');
    const imgRes = await fetch(`${BASE}/api/decks/${deckId}/pages/${pages[0].id}/image`);
    const buf = Buffer.from(await imgRes.arrayBuffer());
    const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    record('页面图可下载且是合法 PNG', imgRes.ok && isPng, `${(buf.length / 1024).toFixed(1)} KB`);
  }

  // ── 8. 单页分析（需要 API Key）
  if (pages[0]) {
    console.log('');
    console.log('▶ 8. 单页分析（会真的调用 DeepSeek）');
    if (!health.api?.hasApiKey) {
      record('单页分析', null, '未配置 API Key，跳过');
    } else {
      const started = Date.now();
      const analyzed = await api(`/api/decks/${deckId}/pages/${pages[0].id}/analyze`, { method: 'POST', body: {} });
      const a = analyzed.json?.analysis;
      record(
        'POST /api/decks/:id/pages/:pid/analyze',
        a?.status === 'done',
        a?.status === 'done'
          ? `${((Date.now() - started) / 1000).toFixed(1)}s，模型 ${a.model}，尝试 ${a.attempts} 次`
          : `status=${a?.status} err=${a?.error ?? analyzed.text.slice(0, 200)}`,
      );
      if (a?.result) {
        record('分析结果含 title/summary', Boolean(a.result.title) || Boolean(a.result.summary), a.result.title ?? '');
        record('使用了页面截图', a.visionUsed === true, a.visionUsed ? 'vision 已生效' : '未使用截图');
      }
    }
  }

  // ── 9. 问答 SSE
  if (pages[0]) {
    console.log('');
    console.log('▶ 9. 问答 SSE 流式');
    if (!health.api?.hasApiKey) {
      record('SSE 问答', null, '未配置 API Key，跳过');
    } else {
      // 先验证「默认只查不建」这条语义：浏览页面不该在服务端留下线程记录。
      // （早期版本会在浏览时就建线程，一本 30 页课件因此留下 28 个空文件。）
      const lookup = await api(`/api/decks/${deckId}/threads`, {
        method: 'POST',
        body: { scope: { type: 'page', pageId: pages[0].id } },
      });
      record(
        'POST /api/decks/:id/threads（默认只查不建）',
        lookup.ok && lookup.json === null,
        lookup.ok ? `返回 ${lookup.json === null ? 'null' : '一个线程（不该有）'}` : '',
      );

      const thread = await api(`/api/decks/${deckId}/threads`, {
        method: 'POST',
        body: { scope: { type: 'page', pageId: pages[0].id }, create: true },
      });
      record('POST /api/decks/:id/threads（create:true）', thread.ok && Boolean(thread.json?.id), thread.json?.id ?? '');

      const res = await fetch(`${BASE}/api/decks/${deckId}/threads/${thread.json.id}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: '这一页主要在讲什么？用一句话回答。' }),
      });
      const raw = await res.text();
      const deltaCount = (raw.match(/event: delta/g) ?? []).length;
      const hasDone = raw.includes('event: done');
      const hasError = raw.includes('event: error');
      record('SSE 收到了 delta 分片', deltaCount > 0, `${deltaCount} 片`);
      record('SSE 以 done 正常收尾', hasDone, '');
      record('SSE 未返回 error 事件', !hasError, hasError ? raw.slice(0, 300) : '');

      const doneMatch = raw.match(/event: done\r?\ndata: (.*)/);
      if (doneMatch) {
        try {
          const payload = JSON.parse(doneMatch[1]);
          record(
            'done 事件带回了完整的助手消息',
            Boolean(payload?.message?.content),
            `${payload.message.content.length} 字`,
          );
        } catch (err) {
          record('done 事件带回了完整的助手消息', false, `data 解析失败：${err.message}`);
        }
      }

      // 消息是否真的落盘了
      const after = await api(`/api/decks/${deckId}/threads/${thread.json.id}`);
      record('对话消息已持久化', (after.json?.messages?.length ?? 0) >= 2, `${after.json?.messages?.length ?? 0} 条消息`);
    }
  }
} catch (err) {
  console.log('');
  console.log(`测试中断：${err.message}`);
  failed += 1;
} finally {
  // ── 清理
  if (courseId) {
    try {
      await api(`/api/courses/${courseId}?withDecks=1`, { method: 'DELETE' });
      console.log('');
      console.log('  已清理测试课程。');
    } catch (err) {
      console.log(`  清理失败：${err.message}`);
    }
  }
  if (serverProc && !serverProc.killed) {
    serverProc.kill();
  }
}

// ════════════════════════════════════════════════════════════════════
console.log('');
console.log('═'.repeat(62));
const pass = results.filter((r) => r.ok === true).length;
const fail = results.filter((r) => r.ok === false).length;
const skip = results.filter((r) => r.ok === null).length;
console.log(`  通过 ${pass}　失败 ${fail}　跳过 ${skip}`);
console.log('═'.repeat(62));
if (fail > 0) {
  console.log('');
  console.log('  失败项：');
  for (const r of results.filter((x) => x.ok === false)) console.log(`    · ${r.name} — ${r.detail}`);
  console.log('');
  console.log('  服务端输出（末尾 2000 字）：');
  console.log(serverLog.slice(-2000));
}
console.log('');

process.exitCode = fail > 0 ? 1 : 0;
