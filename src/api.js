/**
 * src/api.js — 全部 HTTP 接口。
 *
 * 对外只暴露一个函数：handleApi(req, res, url) → Promise<boolean>
 *   返回 true 表示已处理；false 表示没有匹配的路由（由 server.js 回 404）。
 *
 * 线程相关路由刻意做成嵌套形式 `/api/decks/:deckId/threads/:threadId`，
 * 而不是总纲里写的扁平 `/api/threads/:id` —— 因为 store 是按课件目录组织线程文件的，
 * 扁平路由必须额外带 deckId 查询参数，很容易漏传。这是对总纲的一处小改进。
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { getConfig, updateConfig, publicConfig } from './config.js';
import {
  uid,
  nowIso,
  readBody,
  readJsonBody,
  sendJson,
  openSse,
  HttpError,
  log,
  logError,
  trimHistory,
  mapLimit,
} from './util.js';
import { sendFile } from './files.js';
import * as store from './store.js';
import {
  pageAnalysisMessages,
  explanationMessages,
  qaMessages,
  digestMessages,
  partSplitMessages,
  sectionSummaryMessages,
} from './prompts.js';
import { PROMPT_VERSION } from './prompts-version.js';
import { chat, chatJson, chatStream, uploadFile, testConnection, readiness, fixLatexString } from './deepseek.js';
import { probe } from './render.js';
import { runIngest, ingestStatus, sourcePdfPath, originalFilePath } from './ingest.js';

// ════════════════════════════════════════════════════════════ 极简路由

/** @type {Array<{method:string, parts:string[], handler:Function}>} */
const routes = [];

function on(method, pattern, handler) {
  routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
}

function matchRoute(method, pathname) {
  const segs = pathname.split('/').filter(Boolean);
  for (const route of routes) {
    if (route.method !== method) continue;
    if (route.parts.length !== segs.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < route.parts.length; i += 1) {
      const part = route.parts[i];
      if (part.startsWith(':')) params[part.slice(1)] = decodeURIComponent(segs[i]);
      else if (part !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @returns {Promise<boolean>}
 */
export async function handleApi(req, res, url) {
  const found = matchRoute(req.method, url.pathname);
  if (!found) return false;
  await found.route.handler({ req, res, url, params: found.params });
  return true;
}

// ════════════════════════════════════════════════════════════ 小工具

/** 页面图的绝对路径。 */
function pageImagePath(deckId, page) {
  if (!page?.image?.file) return null;
  return path.join(store.deckPaths(deckId).dir, page.image.file);
}

/**
 * 确保页面图已上传到 Files API，返回 file_id。
 * 上传一次之后每轮提问只引用 id，避免反复重传几 MB 的 PNG。
 */
async function ensureVisionFile(deckId, page) {
  if (page.vision?.providerFileId) return page.vision.providerFileId;
  const abs = pageImagePath(deckId, page);
  if (!abs) return null;
  let buffer;
  try {
    buffer = await fs.readFile(abs);
  } catch {
    return null;
  }
  const uploaded = await uploadFile(buffer, `${page.label || 'page'}.png`, 'image/png');
  page.vision = {
    providerFileId: uploaded.id,
    status: 'uploaded',
    uploadedAt: nowIso(),
    bytes: uploaded.bytes,
  };
  return uploaded.id;
}

/**
 * 生成单页讲解（v0.9 起独立一次调用，输出 Markdown 正文）。
 * 空响应最多重试一次；返回 { text, usage, model, error }，error 不为空表示讲解不完整。
 */
async function generateExplanation(messages, cfg, onEvent = null) {
  const opts = {
    model: cfg.model,
    thinking: cfg.thinkingForAnalysis,
    reasoningEffort: cfg.reasoningEffort,
    maxTokens: cfg.maxTokens,
  };
  let last = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (onEvent) {
      // 流式：讲解正文逐段推给前端；思考阶段只推"已思考多少字"，让用户知道模型在干活
      if (attempt > 1) onEvent('reset', {});
      last = await chatStream(messages, opts, {
        onDelta: (text) => onEvent('delta', { text }),
        onReasoning: (text) => onEvent('reason', { chars: text.length }),
      });
    } else {
      last = await chat(messages, opts);
    }
    if ((last.content ?? '').trim()) break;
    logError(`讲解调用返回空内容（第 ${attempt}/2 次）`);
  }
  const text = stripMarkdownFence(last?.content ?? '');
  let error = null;
  if (!text) error = '讲解调用两次都返回空内容';
  else if (last?.finishReason === 'length') error = '讲解达到输出长度上限，末尾可能不完整';
  return { text, usage: last?.usage ?? null, model: last?.model ?? '', error };
}

/** 模型偶尔会用 ```markdown … ``` 把整篇包起来，这里剥掉最外层。 */
function stripMarkdownFence(text) {
  const t = String(text ?? '').trim();
  const m = t.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i);
  return (m ? m[1] : t).trim();
}

/** 把两次调用的用量加起来，保持前端认识的形状。 */
function sumUsage(a, b) {
  if (!a && !b) return null;
  const keys = ['promptTokens', 'completionTokens', 'totalTokens', 'cacheHit', 'cacheMiss'];
  const out = {};
  for (const k of keys) out[k] = (a?.[k] ?? 0) + (b?.[k] ?? 0);
  return out;
}

/** 规整模型输出用的小工具。 */
const asArray = (v) => (Array.isArray(v) ? v : []);
const asString = (v) => (v === null || v === undefined ? '' : String(v));

/**
 * translation 规整。
 *
 * v0.3 起模型返回 `[{source, translated}]`。必须兜住两种退化情况：
 *   1. 模型偶尔丢掉数组结构，直接给一段字符串；
 *   2. 旧版本（v0.2 及更早）的分析结果里本来就是字符串。
 * 两种都退化成「无原文的单段译文」—— 渲染层两种形状都认，所以旧结果不需要重新生成。
 */
function normalizeTranslation(value) {
  if (Array.isArray(value)) {
    return value
      .map((p) => ({
        source: asString(p?.source),
        translated: asString(p?.translated ?? p?.translation),
      }))
      .filter((p) => p.source || p.translated);
  }
  const text = asString(value).trim();
  return text ? [{ source: '', translated: text }] : [];
}

/** 把模型返回的对象规整成固定形状。模型输出不可全信，所有字段都要兜。 */
function normalizeAnalysis(data) {
  return {
    title: asString(data?.title),
    translation: normalizeTranslation(data?.translation),
    explanation: asString(data?.explanation),
    summary: asString(data?.summary),
    keyPoints: asArray(data?.keyPoints).map((v) => asString(v)).filter(Boolean),
    // v0.3 把 terms[].zh 改名为 terms[].translation。两个名字都读，落盘统一写 translation，
    // 这样渲染层只需要认一个字段名，旧数据由这里在读取时就地升级。
    terms: asArray(data?.terms)
      .map((t) => ({
        term: asString(t?.term),
        translation: asString(t?.translation ?? t?.zh),
        note: asString(t?.note),
      }))
      .filter((t) => t.term),
    formulas: asArray(data?.formulas)
      .map((f) => ({
        // 模型漏转义时，LaTeX 的 \frac 会被 JSON 当作换页符吃掉、\nabla 被当作换行吃掉，
        // 解析不会报错但公式被静默毁掉，这里还原回来。
        latex: fixLatexString(asString(f?.latex)),
        explain: asString(f?.explain),
      }))
      .filter((f) => f.latex),
    difficulty: asString(data?.difficulty),
  };
}

/**
 * 规整对话整理卡片。
 *
 * `confusions`（仍然没搞清的疑问）是这张卡片里最有价值的一栏 ——
 * 提示词里明确要求"宁可多留一条存疑，也不要漏"，所以这里**不做任何过滤**，
 * 哪怕只有一条也要原样留下。
 */
function normalizeDigest(data) {
  const list = (v) => asArray(v).map((x) => asString(x)).filter(Boolean);
  return {
    title: asString(data?.title),
    summary: asString(data?.summary),
    conclusions: list(data?.conclusions),
    confusions: list(data?.confusions),
    actions: list(data?.actions),
    terms: asArray(data?.terms)
      .map((t) => ({
        term: asString(t?.term),
        translation: asString(t?.translation ?? t?.zh),
        note: asString(t?.note),
      }))
      .filter((t) => t.term),
  };
}

/**
 * 解析对话线程的 scope，得到本轮要喂给模型的页面集合。
 *
 * @param {string[]|null} contextPageIds 用户在追问区手动选定的页。
 *   它**优先于** scope 派生出来的范围，所以必须放在最前面判断 ——
 *   否则选了范围却仍按原 scope 取页，是这一功能最容易出的错。
 */
async function resolveScopePages(deckId, scope = {}, cfg, contextPageIds = null) {
  const pages = await store.getPages(deckId);

  if (Array.isArray(contextPageIds) && contextPageIds.length) {
    const list = contextPageIds
      .map((id) => pages.find((p) => p.id === id))
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);
    if (list.length) {
      // 只选一页时直接给页码，比"选定 1 页"有用
      const label =
        list.length === 1
          ? `${list[0].label}（第 ${list[0].index + 1} 页）`
          : `选定 ${list.length} 页（${list[0].label}–${list[list.length - 1].label}）`;
      return { pages: list, label };
    }
  }

  if (scope.type === 'page') {
    const page = pages.find((p) => p.id === scope.pageId);
    if (!page) throw new HttpError(404, '页面不存在');
    let list = [page];
    // 可选：把前后相邻页也带进来做对照
    if (cfg.qaIncludeNeighborPages) {
      const idx = pages.findIndex((p) => p.id === page.id);
      list = [pages[idx - 1], page, pages[idx + 1]].filter(Boolean);
    }
    return { pages: list, label: `${page.label}（第 ${page.index + 1} 页，共 ${pages.length} 页）` };
  }

  if (scope.type === 'section') {
    const deck = await store.getDeck(deckId);
    const section = (deck.sections ?? []).find((s) => s.id === scope.sectionId);
    if (!section) throw new HttpError(404, '联动组不存在');
    const list = section.pageIds
      .map((id) => pages.find((p) => p.id === id))
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);
    const first = list[0]?.label ?? '?';
    const last = list[list.length - 1]?.label ?? '?';
    const kind = section.source === 'auto' ? '部分' : '联动组';
    return { pages: list, label: `${kind}「${section.title}」共 ${list.length} 页（${first}–${last}）` };
  }

  return { pages, label: `整个课件，共 ${pages.length} 页` };
}

// ════════════════════════════════════════════════════════════ 健康检查与配置

on('GET', '/api/health', async ({ res }) => {
  const engine = await probe({ startEngine: false });
  const api = await readiness();
  sendJson(res, 200, { ok: true, engine, api, promptVersion: PROMPT_VERSION });
});

on('GET', '/api/config', async ({ res }) => {
  const cfg = await getConfig();
  sendJson(res, 200, publicConfig(cfg));
});

on('PATCH', '/api/config', async ({ req, res }) => {
  const patch = await readJsonBody(req);
  // 前端不能把脱敏后的预览值当成真 Key 写回去
  if (typeof patch.apiKey === 'string' && patch.apiKey.includes('…')) delete patch.apiKey;
  const cfg = await updateConfig(patch);
  sendJson(res, 200, publicConfig(cfg));
});

on('POST', '/api/config/test', async ({ res }) => {
  const result = await testConnection();
  sendJson(res, result.ok ? 200 : 502, result);
});

// ════════════════════════════════════════════════════════════ 课程

on('GET', '/api/courses', async ({ res }) => {
  sendJson(res, 200, { courses: await store.listCourses() });
});

on('POST', '/api/courses', async ({ req, res }) => {
  const body = await readJsonBody(req);
  const course = await store.createCourse(body);
  sendJson(res, 201, course);
});

on('PATCH', '/api/courses/:courseId', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  sendJson(res, 200, await store.updateCourse(params.courseId, body));
});

on('DELETE', '/api/courses/:courseId', async ({ res, params, url }) => {
  const withDecks = url.searchParams.get('withDecks') !== '0';
  sendJson(res, 200, await store.deleteCourse(params.courseId, { withDecks }));
});

// 课程内部课件重排：只改 course.decks 的顺序；缺失项由 store 追加到末尾，跨课程 id 被忽略。
on('POST', '/api/courses/:courseId/decks/reorder', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== 'string')) {
    throw new HttpError(400, 'ids 必须是字符串数组');
  }
  const course = await store.reorderDecks(params.courseId, body.ids);
  sendJson(res, 200, course);
});

// ════════════════════════════════════════════════════════════ 课件

on('POST', '/api/courses/:courseId/decks', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  const deck = await store.createDeck({ courseId: params.courseId, ...body });
  sendJson(res, 201, deck);
});

on('GET', '/api/decks/:deckId', async ({ res, params }) => {
  const deck = await store.getDeck(params.deckId);
  sendJson(res, 200, { ...deck, ingestStatus: await ingestStatus(params.deckId) });
});

on('PATCH', '/api/decks/:deckId', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  sendJson(res, 200, await store.updateDeck(params.deckId, body));
});

on('DELETE', '/api/decks/:deckId', async ({ res, params }) => {
  sendJson(res, 200, await store.deleteDeck(params.deckId));
});

/**
 * 上传原始文件。裸字节 + 查询参数传元信息 —— 刻意不用 multipart，
 * 免得手写一个 multipart **解析**器（编码器已经为 Files API 写过了，解析器更麻烦）。
 */
on('PUT', '/api/decks/:deckId/source', async ({ req, res, params, url }) => {
  const deck = await store.getDeck(params.deckId);
  const ext = String(url.searchParams.get('ext') || deck.originalExt || 'pdf').toLowerCase();
  if (!['pdf', 'pptx', 'ppt', 'odp'].includes(ext)) {
    throw new HttpError(400, `不支持的扩展名：${ext}`);
  }
  const buffer = await readBody(req, 512 * 1024 * 1024);
  if (!buffer.length) throw new HttpError(400, '上传内容为空');

  const paths = store.deckPaths(deck.id);
  await fs.mkdir(paths.dir, { recursive: true });
  const target = paths.original(ext);
  await fs.writeFile(target, buffer);

  await store.updateDeck(deck.id, { originalExt: ext, ingest: { stage: 'uploaded', error: null, updatedAt: nowIso() } });

  // 摄取在后台跑，前端轮询 /render/status
  runIngest(deck.id);

  sendJson(res, 202, { ok: true, bytes: buffer.length, ext, ingestStarted: true });
});

/** 源文件（始终是 PDF，PPTX 已被转换过）。pdf.js 靠它抽文本、预览靠它翻页。 */
on('GET', '/api/decks/:deckId/source', async ({ req, res, params }) => {
  await store.getDeck(params.deckId); // 校验存在
  const abs = sourcePdfPath(params.deckId);
  await sendFile(req, res, abs, { contentType: 'application/pdf', cache: 'no-store' });
});

/** 用户最初上传的原始文件，供下载留档。 */
on('GET', '/api/decks/:deckId/original', async ({ req, res, params }) => {
  const deck = await store.getDeck(params.deckId);
  const abs = originalFilePath(deck);
  await sendFile(req, res, abs, { downloadName: deck.originalName || `original.${deck.originalExt}`, cache: 'no-store' });
});

on('POST', '/api/decks/:deckId/render', async ({ res, params, url }) => {
  const dpi = Number(url.searchParams.get('dpi')) || undefined;
  runIngest(params.deckId, { dpi });
  sendJson(res, 202, { ok: true, started: true });
});

on('GET', '/api/decks/:deckId/render/status', async ({ res, params }) => {
  sendJson(res, 200, await ingestStatus(params.deckId));
});

// ════════════════════════════════════════════════════════════ 页面

on('GET', '/api/decks/:deckId/pages', async ({ res, params, url }) => {
  const includeAnalysis = url.searchParams.get('withAnalysis') !== '0';
  const pages = await store.getPages(params.deckId);
  const out = includeAnalysis
    ? pages
    : pages.map(({ analysis, ...rest }) => ({ ...rest, analysisStatus: analysis?.status ?? 'pending' }));
  sendJson(res, 200, { pages: out });
});

/** 浏览器端 pdf.js 抽好的文本批量回填。 */
on('PUT', '/api/decks/:deckId/pages/bulk', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  const items = Array.isArray(body?.pages) ? body.pages : Array.isArray(body) ? body : [];
  const result = await store.applyPageTexts(params.deckId, items);
  sendJson(res, 200, result);
});

on('PATCH', '/api/decks/:deckId/pages/:pageId', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  sendJson(res, 200, await store.updatePage(params.deckId, params.pageId, body));
});

on('GET', '/api/decks/:deckId/pages/:pageId/image', async ({ req, res, params }) => {
  const page = await store.getPage(params.deckId, params.pageId);
  const abs = pageImagePath(params.deckId, page);
  if (!abs) throw new HttpError(404, '该页没有渲染图');
  await sendFile(req, res, abs, { contentType: page.image.contentType || 'image/png', cache: 'public, max-age=3600' });
});

/**
 * 降级路径专用：浏览器渲染好的页面图回传。
 * 服务端引擎可用时不会走到这里，但保留它是为了让降级方案不必改路由。
 */
on('PUT', '/api/decks/:deckId/pages/:pageId/image', async ({ req, res, params, url }) => {
  const page = await store.getPage(params.deckId, params.pageId);
  const buffer = await readBody(req, 64 * 1024 * 1024);
  if (!buffer.length) throw new HttpError(400, '上传内容为空');

  const ext = String(url.searchParams.get('ext') || 'webp').toLowerCase();
  const contentType = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/webp';
  const dir = store.deckPaths(params.deckId).imagesDir;
  await fs.mkdir(dir, { recursive: true });
  const file = `p${String((page.index ?? 0) + 1).padStart(4, '0')}.${ext}`;
  await fs.writeFile(path.join(dir, file), buffer);

  const updated = await store.updatePage(params.deckId, page.id, {
    image: { file: `images/${file}`, bytes: buffer.length, contentType, width: null, height: null },
  });
  sendJson(res, 200, updated);
});

// ════════════════════════════════════════════════════════════ 单页分析（同步）

on('POST', '/api/decks/:deckId/pages/:pageId/analyze', async ({ req, res, params, url }) => {
  const force = url.searchParams.get('force') === '1';
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {};
  }
  const page = await analyzePage(params.deckId, params.pageId, { force: force || body.force === true });
  sendJson(res, 200, page);
});

/**
 * 单页分析（流式）：讲解正文边生成边推给前端（SSE）。
 * 事件：reason {chars}（思考中）、delta {text}（讲解正文）、reset（空响应重试，前端清空已收内容）、
 *       structured {ok}（翻译/术语/公式那一路完成）、done {page}、error {message}。
 * 浏览器中途断开（切页、关标签）**不中止**：后台照样跑完并落盘，回来就能看到结果。
 */
on('POST', '/api/decks/:deckId/pages/:pageId/analyze-stream', async ({ req, res, params }) => {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {};
  }
  const sse = openSse(res);
  const heartbeat = setInterval(() => sse.comment('ping'), 15000);
  try {
    const page = await analyzePage(params.deckId, params.pageId, {
      force: body.force === true,
      onEvent: (event, data) => sse.send(event, data),
    });
    sse.send('done', { page });
  } catch (err) {
    logError('单页流式分析失败:', err?.message ?? err);
    sse.send('error', { message: err?.message ?? String(err) });
  } finally {
    clearInterval(heartbeat);
    sse.end();
  }
});

/**
 * 分析单页。这是 M3 批量队列的"单页版"，共用同一套提示词与落盘结构。
 */
async function analyzePage(deckId, pageId, { force = false, onEvent = null } = {}) {
  const cfg = await getConfig();
  const deck = await store.getDeck(deckId);
  const course = await store.getCourse(deck.courseId);
  const pages = await store.getPages(deckId);
  const page = pages.find((p) => p.id === pageId);
  if (!page) throw new HttpError(404, '页面不存在');

  if (page.analysis?.status === 'done' && !force) {
    return page; // 已有结果且未要求强制重跑
  }

  page.analysis = { ...(page.analysis ?? {}), status: 'running', error: null };
  await store.savePages(deckId, pages);

  try {
    // 先把页面图传到 Files API（失败不致命，退化为纯文本分析）
    if (cfg.visionEnabled !== false) {
      try {
        await ensureVisionFile(deckId, page);
      } catch (err) {
        logError(`第 ${page.index + 1} 页图片上传失败，退化为纯文本分析：${err?.message ?? err}`);
        page.vision = { providerFileId: null, status: 'failed', uploadedAt: nowIso() };
      }
    }

    const ctx = {
      course,
      deck,
      page,
      // 所属 part：讲解可以在同一部分内酌情前后关联（v1.0）
      part: partContextFor(deck, pages, page),
      // 概念进度：前面已讲过的只简略带过，本页首讲的讲透（v1.0，解决各页重复详解）
      concepts: conceptContextFor(deck, pages, page),
      // pages 已在作用域内（上面查过一次），按 index 定位前后相邻页
      pages,
      neighborPages: cfg.analysisNeighborPages,
      targetLanguage: cfg.targetLanguage,
      sourceLanguage: cfg.sourceLanguage,
    };

    // v0.9：翻译/结构化（JSON）与讲解（Markdown）拆成两次调用，**并行**发出。
    //   - JSON 那次只做读取与翻译，固定关闭思考 —— 这是提速的主要来源之一；
    //   - 讲解那次按 thinkingForAnalysis，输出 Markdown，不再受 JSON 转义之苦。
    // 用 allSettled：讲解失败不该连累已经拿到的翻译，反之亦然。
    const [jsonRes, explRes] = await Promise.allSettled([
      chatJson(pageAnalysisMessages(ctx), {
        model: cfg.model,
        thinking: false,
        maxTokens: cfg.maxTokens,
      }).then((r) => {
        onEvent?.('structured', { ok: r.ok });
        return r;
      }),
      generateExplanation(explanationMessages(ctx), cfg, onEvent),
    ]);

    const json = jsonRes.status === 'fulfilled' ? jsonRes.value : null;
    const expl = explRes.status === 'fulfilled' ? explRes.value : null;
    const explanationError =
      explRes.status === 'rejected' ? explRes.reason?.message ?? String(explRes.reason) : expl?.error ?? null;

    const jsonError = !json
      ? `翻译与结构化调用失败：${jsonRes.reason?.message ?? jsonRes.reason}`
      : !json.ok
        ? `模型未返回可解析的 json（尝试 ${json.attempts} 次，其中空响应 ${json.emptyCount} 次）`
        : null;

    const result = normalizeAnalysis(json?.ok ? json.data : {});
    result.explanation = expl?.text ?? '';

    if (jsonError && !result.explanation) {
      // 两次都失败：按原来的方式记为失败
      throw new Error(`${jsonError}${explanationError ? `；讲解调用也失败：${explanationError}` : ''}`);
    }

    page.analysis = {
      // 翻译那次失败但讲解成功：保留讲解，状态记为失败，提示用户重新分析补齐其余标签
      status: jsonError ? 'failed' : 'done',
      attempts: json?.attempts ?? 0,
      error: jsonError,
      explanationError,
      model: json?.model || expl?.model || cfg.model,
      thinking: cfg.thinkingForAnalysis,
      visionUsed: Boolean(page.vision?.providerFileId),
      promptVersion: PROMPT_VERSION,
      at: nowIso(),
      usage: sumUsage(json?.usage, expl?.usage),
      usageDetail: { json: json?.usage ?? null, explanation: expl?.usage ?? null },
      result,
    };
  } catch (err) {
    page.analysis = {
      ...(page.analysis ?? {}),
      status: 'failed',
      error: err?.message ?? String(err),
      at: nowIso(),
    };
  }

  await store.savePages(deckId, pages);
  await store.refreshDeckStats(deckId);
  return page;
}

// ════════════════════════════════════════════════════════════ 批量分析

/**
 * 内存中的批量分析任务表。
 *
 * 为什么放服务端而不是让浏览器循环：关掉浏览器不该中断整本分析，而且能直接复用
 * 已经端到端验证过的 analyzePage()。
 *
 * 已知限制：服务重启会丢掉进行中的任务。未完成的页仍是 pending，再次触发即可续跑。
 * 持久化队列留到 M3。
 *
 * @type {Map<string, {running:boolean, cancelled:boolean, total:number, done:number,
 *   failed:number, currentPage:string|null, startedAt:string, concurrency:number}>}
 */
const analysisJobs = new Map();

function jobSnapshot(deckId) {
  const job = analysisJobs.get(deckId);
  if (!job) {
    return { running: false, cancelled: false, total: 0, done: 0, failed: 0, currentPage: null, startedAt: null };
  }
  return {
    running: job.running,
    cancelled: job.cancelled,
    total: job.total,
    done: job.done,
    failed: job.failed,
    currentPage: job.currentPage,
    startedAt: job.startedAt,
    concurrency: job.concurrency,
  };
}

on('GET', '/api/decks/:deckId/analyze-status', async ({ res, params }) => {
  sendJson(res, 200, jobSnapshot(params.deckId));
});

on('POST', '/api/decks/:deckId/analyze-cancel', async ({ res, params }) => {
  const job = analysisJobs.get(params.deckId);
  if (job) job.cancelled = true;
  sendJson(res, 200, { ok: true, cancelled: Boolean(job) });
});

/**
 * 批量分析整本课件。立刻返回 202，实际工作在后台跑，前端轮询 analyze-status。
 * body: { mode: 'missing' | 'force', limit?: number, concurrency?: number }
 */
on('POST', '/api/decks/:deckId/analyze-all', async ({ req, res, params }) => {
  const { deckId } = params;
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {};
  }

  const existing = analysisJobs.get(deckId);
  if (existing?.running) {
    sendJson(res, 200, { ok: true, alreadyRunning: true, ...jobSnapshot(deckId) });
    return;
  }

  const cfg = await getConfig();
  await store.getDeck(deckId); // 校验课件存在

  const force = body?.mode === 'force';
  const rawLimit = Number(body?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : null;
  const concurrency = Math.min(Math.max(Number(body?.concurrency) || cfg.analysisConcurrency, 1), 16);

  const pages = await store.getPages(deckId);
  let targets = pages.filter((p) => (force ? true : p.analysis?.status !== 'done'));
  if (limit) targets = targets.slice(0, limit);

  if (!targets.length) {
    sendJson(res, 200, { ok: true, nothingToDo: true, total: 0 });
    return;
  }

  const job = {
    running: true,
    cancelled: false,
    total: targets.length,
    done: 0,
    failed: 0,
    currentPage: null,
    startedAt: nowIso(),
    concurrency,
  };
  analysisJobs.set(deckId, job);

  // 后台执行，刻意不 await —— 立刻把 202 返回，否则请求会挂到整本跑完
  (async () => {
    try {
      // 先分 part（已有就直接跳过；导入时触发的那次还在跑就等它），
      // 这样每一页的讲解都能拿到所属部分的信息。分 part 失败不影响逐页分析。
      if (cfg.autoPartOnImport !== false) {
        job.currentPage = '正在分 part';
        await ensureParts(deckId).catch((err) => logError(`自动分 part 失败（不影响逐页分析）：${err?.message ?? err}`));
        job.currentPage = null;
      }
      await mapLimit(targets, concurrency, async (page) => {
        if (job.cancelled) return null;
        job.currentPage = page.label ?? page.id;
        try {
          const result = await analyzePage(deckId, page.id, { force });
          if (result?.analysis?.status === 'done') job.done += 1;
          else job.failed += 1;
        } catch (err) {
          // 单页失败不该拖垮整批，记下来继续
          job.failed += 1;
          logError(`批量分析第 ${(page.index ?? 0) + 1} 页失败：${err?.message ?? err}`);
        }
        return null;
      });
    } catch (err) {
      logError(`批量分析中断 ${deckId}:`, err?.message ?? err);
    } finally {
      job.running = false;
      job.currentPage = null;
      await store.refreshDeckStats(deckId).catch(() => {});
      log(
        `批量分析结束 ${deckId}：成功 ${job.done}，失败 ${job.failed}${job.cancelled ? '（已取消）' : ''}`,
      );
    }
  })();

  sendJson(res, 202, { ok: true, started: true, ...jobSnapshot(deckId) });
});

// ════════════════════════════════════════════════════════════ 自动分 part

/** 少于这个页数的课件不自动分 part（手动点按钮仍然可以分）。 */
const PART_MIN_PAGES = 8;

/** 进行中的分 part 任务：同一本课件同一时间只跑一次，后来的调用直接等它。 */
const partJobs = new Map();

/**
 * 确保课件已经分好 part。
 *   - 已有 auto 组且不强制：直接返回；
 *   - 页数太少且不强制：跳过；
 *   - 同一本课件已经在分：返回那一次的 Promise（导入触发 + 整本分析触发不会重复调用模型）。
 */
function ensureParts(deckId, { force = false } = {}) {
  if (partJobs.has(deckId)) return partJobs.get(deckId);
  const job = (async () => {
    const existing = await store.getParts(deckId);
    if (existing.length && !force) return existing;
    const pages = await store.getPages(deckId);
    if (!pages.length) return [];
    if (pages.length < PART_MIN_PAGES && !force) {
      await store.setPartsMeta(deckId, { status: 'skipped', reason: `少于 ${PART_MIN_PAGES} 页`, at: nowIso() });
      return [];
    }
    return splitDeckIntoParts(deckId, pages);
  })().finally(() => partJobs.delete(deckId));
  partJobs.set(deckId, job);
  return job;
}

async function splitDeckIntoParts(deckId, pages) {
  const cfg = await getConfig();
  const deck = await store.getDeck(deckId);
  const course = await store.getCourse(deck.courseId).catch(() => null);
  await store.setPartsMeta(deckId, { status: 'running', error: null, startedAt: nowIso() });
  log(`自动分 part：${deck.title}（${pages.length} 页）`);
  try {
    // 只看文字、需要通读比较 → 用推理模型并开启思考；一本课件只调用一次
    const result = await chatJson(
      partSplitMessages({ course, deck, pages, targetLanguage: cfg.targetLanguage, sourceLanguage: cfg.sourceLanguage }),
      {
        model: cfg.reasoningModel || cfg.model,
        thinking: true,
        reasoningEffort: cfg.reasoningEffort,
        maxTokens: Math.min(cfg.maxTokens, 16000),
      },
    );
    if (!result.ok) throw new Error(`模型未返回可解析的 json（尝试 ${result.attempts} 次）`);
    const ranges = normalizeParts(result.data, pages.length);
    const parts = ranges.map((r) => ({
      title: r.title,
      summaryLine: r.summary,
      pageIds: pages.slice(r.start - 1, r.end).map((p) => p.id),
      concepts: (r.concepts ?? []).map((c) => ({ name: c.name, pageId: pages[c.page - 1]?.id })).filter((c) => c.pageId),
    }));
    const created = await store.replaceAutoSections(deckId, parts, {
      status: 'done',
      error: null,
      at: nowIso(),
      model: result.model,
      promptVersion: PROMPT_VERSION,
      usage: result.usage,
    });
    log(`自动分 part 完成：${deck.title} → ${created.length} 个部分`);
    return created;
  } catch (err) {
    await store.setPartsMeta(deckId, { status: 'failed', error: err?.message ?? String(err), at: nowIso() });
    throw err;
  }
}

/**
 * 把模型给的切分修成"连续、全覆盖、不重叠"的页段，**不依赖模型守规矩**：
 * 排序 → 夹紧越界页码 → 补洞（并入前一段）→ 去重叠（后一段让位）→ 单页段并入相邻段（开头那段除外）。
 * @returns {Array<{title:string, summary:string, start:number, end:number}>} 1 起始、含两端
 */
export function normalizeParts(data, pageCount) {
  const n = Math.max(0, Math.floor(pageCount));
  if (!n) return [];
  const toInt = (v) => {
    const x = Math.round(Number(v));
    return Number.isFinite(x) ? Math.min(Math.max(x, 1), n) : null;
  };
  const raw = asArray(data?.parts)
    .map((p) => {
      let start = toInt(p?.start);
      let end = toInt(p?.end);
      if (start === null && end === null) return null;
      if (start === null) start = end;
      if (end === null) end = start;
      if (start > end) [start, end] = [end, start];
      const concepts = asArray(p?.concepts)
        .map((c) => ({ name: asString(c?.name).trim(), page: toInt(c?.page) }))
        .filter((c) => c.name);
      return { title: asString(p?.title).trim(), summary: asString(p?.summary).trim(), start, end, concepts };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const out = [];
  let cursor = 1;
  for (const p of raw) {
    if (p.end < cursor) continue; // 完全被前面覆盖
    if (p.start > cursor) {
      // 中间漏了几页：并入前一段；还没有前一段就让这一段从 cursor 开始
      if (out.length) out[out.length - 1].end = p.start - 1;
      else p.start = cursor;
    }
    const start = Math.max(p.start, cursor);
    out.push({ ...p, start });
    cursor = p.end + 1;
  }
  if (!out.length) {
    const concepts = raw.flatMap((p) => p.concepts ?? []);
    return [{ title: '全部内容', summary: '', start: 1, end: n, concepts }];
  }
  if (cursor <= n) out[out.length - 1].end = n;

  // 单页段并入相邻段：开头的单页（通常是封面"导言"）保留
  for (let i = out.length - 1; i >= 1; i -= 1) {
    if (out[i].end - out[i].start + 1 > 1) continue;
    const into = i < out.length - 1 && out[i + 1] ? out[i + 1] : out[i - 1];
    if (into === out[i + 1]) into.start = out[i].start;
    else into.end = out[i].end;
    into.concepts = [...(into.concepts ?? []), ...(out[i].concepts ?? [])];
    out.splice(i, 1);
  }

  // 概念首讲页：夹进所在部分的范围；同名概念全书只保留最早的一次
  const seen = new Set();
  const allConcepts = out
    .flatMap((p) => (p.concepts ?? []).map((c) => ({ ...c, page: c.page ?? p.start })))
    .sort((x, y) => x.page - y.page);
  const keep = new Set();
  for (const c of allConcepts) {
    const key = c.name.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    keep.add(c);
  }
  return out.map((p, i) => ({
    ...p,
    title: p.title || `第 ${i + 1} 部分`,
    concepts: allConcepts
      .filter((c) => keep.has(c) && c.page >= p.start && c.page <= p.end)
      .map((c) => ({ name: c.name, page: c.page })),
  }));
}

/**
 * 某一页所属 part 的上下文，交给逐页调用。没有 part 时返回 null。
 * 各页标题：已分析的用分析结果的标题，否则用抽取文字的第一行。
 */
function partContextFor(deck, pages, page) {
  const part = (deck.sections ?? []).find((s) => s.source === 'auto' && (s.pageIds ?? []).includes(page.id));
  if (!part) return null;
  const byId = new Map(pages.map((p) => [p.id, p]));
  const items = part.pageIds
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((p) => {
      const t = p.analysis?.result?.title;
      const firstLine = String(p.text ?? '').split('\n').map((l) => l.trim()).find((l) => l && !/^\d+$/.test(l)) ?? '';
      return { id: p.id, label: p.label ?? `P${(p.index ?? 0) + 1}`, title: String(t || firstLine).slice(0, 60) };
    });
  return { title: part.title, summaryLine: part.summaryLine ?? '', items };
}

/** 前面讲过上限：只带最近的若干个，避免长课件后几页的提示过长。 */
const CONCEPTS_BEFORE_LIMIT = 40;

/**
 * 概念进度：在本页之前首次详细讲解过的概念、本页首次讲解的概念。来自自动分 part 时整理的概念首讲页。
 */
function conceptContextFor(deck, pages, page) {
  const order = new Map(pages.map((p) => [p.id, p.index ?? 0]));
  const labelOf = new Map(pages.map((p) => [p.id, p.label ?? `P${(p.index ?? 0) + 1}`]));
  const all = (deck.sections ?? [])
    .filter((s) => s.source === 'auto')
    .flatMap((s) => s.concepts ?? [])
    .filter((c) => order.has(c.pageId));
  if (!all.length) return null;
  const me = order.get(page.id) ?? 0;
  const before = all
    .filter((c) => order.get(c.pageId) < me)
    .sort((x, y) => order.get(x.pageId) - order.get(y.pageId))
    .slice(-CONCEPTS_BEFORE_LIMIT)
    .map((c) => ({ name: c.name, label: labelOf.get(c.pageId) }));
  const here = all.filter((c) => c.pageId === page.id).map((c) => c.name);
  return { before, here };
}

/**
 * 触发自动分 part。
 *   body.background = true：导入流程调用，立刻返回 202，后台去分（受 autoPartOnImport 控制）；
 *   否则：界面上的「重新自动分 part」按钮，同步等结果（强制重分，覆盖全部 auto 组）。
 */
on('POST', '/api/decks/:deckId/parts/auto', async ({ req, res, params }) => {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    body = {};
  }
  const cfg = await getConfig();
  await store.getDeck(params.deckId); // 校验存在
  if (body.background) {
    if (cfg.autoPartOnImport === false) {
      sendJson(res, 200, { ok: true, skipped: true, reason: '已在设置中关闭导入后自动分 part' });
      return;
    }
    ensureParts(params.deckId).catch((err) => logError(`自动分 part 失败：${err?.message ?? err}`));
    sendJson(res, 202, { ok: true, started: true });
    return;
  }
  const parts = await ensureParts(params.deckId, { force: true });
  sendJson(res, 200, { ok: true, parts, deck: await store.getDeck(params.deckId) });
});

on('PATCH', '/api/decks/:deckId/sections/:sectionId', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  const patch = {};
  if (body?.title !== undefined) patch.title = String(body.title).trim() || '未命名部分';
  const section = await store.updateSection(params.deckId, params.sectionId, patch);
  sendJson(res, 200, { section, deck: await store.getDeck(params.deckId) });
});

on('DELETE', '/api/decks/:deckId/sections/:sectionId', async ({ res, params }) => {
  await store.deleteSection(params.deckId, params.sectionId);
  sendJson(res, 200, { ok: true, deck: await store.getDeck(params.deckId) });
});

on('POST', '/api/decks/:deckId/sections/:sectionId/merge-next', async ({ res, params }) => {
  await store.mergePartWithNext(params.deckId, params.sectionId);
  sendJson(res, 200, { ok: true, deck: await store.getDeck(params.deckId) });
});

on('POST', '/api/decks/:deckId/sections/:sectionId/split', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  await store.splitPartAt(params.deckId, params.sectionId, String(body?.pageId ?? ''));
  sendJson(res, 200, { ok: true, deck: await store.getDeck(params.deckId) });
});

/**
 * 整段总结：把这一部分的所有页（文字 + 截图）交给模型，输出知识框架、概念关系、易错点、考点。
 * 用 cfg.model（能看图）并开启思考 —— 需要跨页综合。
 */
on('POST', '/api/decks/:deckId/sections/:sectionId/summarize', async ({ res, params }) => {
  const cfg = await getConfig();
  const deck = await store.getDeck(params.deckId);
  const section = (deck.sections ?? []).find((s) => s.id === params.sectionId);
  if (!section) throw new HttpError(404, '这个部分不存在');
  const course = await store.getCourse(deck.courseId).catch(() => null);
  const all = await store.getPages(params.deckId);
  const pages = section.pageIds.map((id) => all.find((p) => p.id === id)).filter(Boolean);

  await store.updateSection(params.deckId, section.id, {
    summary: { ...(section.summary ?? {}), status: 'running', error: null },
  });
  try {
    const result = await chatJson(
      sectionSummaryMessages({
        course,
        deck,
        pages,
        section,
        targetLanguage: cfg.targetLanguage,
        sourceLanguage: cfg.sourceLanguage,
      }),
      { model: cfg.model, thinking: true, reasoningEffort: cfg.reasoningEffort, maxTokens: cfg.maxTokens },
    );
    if (!result.ok) throw new Error(`模型未返回可解析的 json（尝试 ${result.attempts} 次）`);
    const summary = {
      status: 'done',
      error: null,
      at: nowIso(),
      model: result.model,
      promptVersion: PROMPT_VERSION,
      usage: result.usage,
      result: normalizeSectionSummary(result.data),
    };
    const updated = await store.updateSection(params.deckId, section.id, { summary });
    sendJson(res, 200, { section: updated, deck: await store.getDeck(params.deckId) });
  } catch (err) {
    await store.updateSection(params.deckId, section.id, {
      summary: { ...(section.summary ?? {}), status: 'failed', error: err?.message ?? String(err), at: nowIso() },
    });
    throw err;
  }
});

function normalizeSectionSummary(data) {
  const list = (v) => asArray(v).map((x) => asString(x)).filter(Boolean);
  return {
    title: asString(data?.title),
    overview: asString(data?.overview),
    outline: asArray(data?.outline)
      .map((o) => ({ page: asString(o?.page), point: asString(o?.point) }))
      .filter((o) => o.point),
    concepts: asArray(data?.concepts)
      .map((c) => ({ name: asString(c?.name), def: asString(c?.def), pages: list(c?.pages) }))
      .filter((c) => c.name),
    relations: list(data?.relations),
    pitfalls: list(data?.pitfalls),
    examPoints: list(data?.examPoints),
    openQuestions: list(data?.openQuestions),
  };
}

// ════════════════════════════════════════════════════════════ 对话

on('GET', '/api/decks/:deckId/threads', async ({ res, params }) => {
  sendJson(res, 200, { threads: await store.listThreads(params.deckId) });
});

/**
 * 按 scope 解析线程。
 *
 * **默认只查不建**（`create` 缺省为 false），因为浏览页面也会调这个接口 ——
 * 若每次都建文件，光翻页就会留下大量空线程（实测某本 30 页课件留下 28 个）。
 * 找不到时返回 `null`，前端按"这一页还没提过问"处理；
 * 只有真正要写入消息时才传 `create: true`。
 */
on('POST', '/api/decks/:deckId/threads', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  const scope = body?.scope ?? {};
  if (!['page', 'section', 'deck'].includes(scope.type)) {
    throw new HttpError(400, 'scope.type 必须是 page / section / deck');
  }
  const thread = body?.create
    ? await store.findOrCreateThread(params.deckId, scope)
    : await store.findThread(params.deckId, scope);
  sendJson(res, 200, thread);
});

on('GET', '/api/decks/:deckId/threads/:threadId', async ({ res, params }) => {
  sendJson(res, 200, await store.getThread(params.deckId, params.threadId));
});

on('DELETE', '/api/decks/:deckId/threads/:threadId', async ({ res, params }) => {
  sendJson(res, 200, await store.deleteThread(params.deckId, params.threadId));
});

on('PATCH', '/api/decks/:deckId/threads/:threadId', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  const thread = await store.getThread(params.deckId, params.threadId);
  if (body.title !== undefined) thread.title = String(body.title).slice(0, 200);
  await store.saveThread(params.deckId, thread);
  sendJson(res, 200, thread);
});

/**
 * 对话整理：把一段追问归纳成可复习的卡片。
 *
 * 用 reasoningModel 并**开启思考** —— 这个任务的价值恰恰在于分辨
 * "哪些问题真的被解答了、哪些只是被绕过去了"，需要推理而不是摘抄。
 * 同步返回即可：requestTimeoutMs 是 5 分钟，一段对话的整理远用不到那个量级，
 * 所以不需要像批量分析那样的后台队列（那套还栽在"队列只在内存里"上）。
 */
on('POST', '/api/decks/:deckId/threads/:threadId/digest', async ({ res, params }) => {
  const cfg = await getConfig();
  const thread = await store.getThread(params.deckId, params.threadId);
  const messages = thread.messages ?? [];

  const rounds = messages.filter((m) => m.role === 'user').length;
  if (!rounds) throw new HttpError(400, '这段对话还没有提问，没有可整理的内容');
  if (!messages.some((m) => m.role === 'assistant')) {
    throw new HttpError(400, '这段对话还没有回答，没有可整理的内容');
  }

  const pages = await store.getPages(params.deckId);
  const pageLabels = Object.fromEntries(pages.map((p) => [p.id, p.label]));

  const out = await chatJson(digestMessages({ thread, pageLabels }), {
    model: cfg.reasoningModel,
    thinking: true,
    reasoningEffort: cfg.reasoningEffort,
    maxTokens: cfg.maxTokens,
  });

  if (!out.ok || !out.data) {
    throw new HttpError(
      502,
      `整理失败：模型没有返回可用的结果（原始输出 ${out.raw?.length ?? 0} 字，重试 ${out.attempts ?? '?'} 次）`,
    );
  }

  thread.digest = {
    status: 'done',
    result: normalizeDigest(out.data),
    model: out.model,
    promptVersion: PROMPT_VERSION,
    usage: out.usage,
    rounds,
    generatedAt: nowIso(),
  };
  await store.saveThread(params.deckId, thread);
  sendJson(res, 200, { digest: thread.digest });
});

/**
 * 提问，SSE 流式返回。
 *
 * 事件序列：
 *   user    → 刚落盘的用户消息（前端据此乐观渲染）
 *   delta   → 正文增量
 *   reason  → 思维链增量（思考模式开启时才有）
 *   done    → 完整助手消息 + usage
 *   error   → 失败原因
 */
on('POST', '/api/decks/:deckId/threads/:threadId/messages', async ({ req, res, params }) => {
  const body = await readJsonBody(req);
  const question = String(body?.question ?? '').trim();
  if (!question) throw new HttpError(400, '问题不能为空');

  const cfg = await getConfig();
  const deck = await store.getDeck(params.deckId);
  const course = await store.getCourse(deck.courseId);
  const thread = await store.getThread(params.deckId, params.threadId);

  // 前端传了范围就落盘。**落盘必须在解析页面之前** ——
  // 这样"存下来的"与"这一轮实际发给模型的"必然一致，不会出现刷新后范围变回去的情况。
  if (Array.isArray(body?.contextPageIds)) {
    const ids = body.contextPageIds.map(String).filter(Boolean);
    thread.contextPageIds = ids.length ? ids : null;
    await store.saveThread(params.deckId, thread);
  }

  const { pages, label } = await resolveScopePages(
    params.deckId,
    thread.scope,
    cfg,
    thread.contextPageIds,
  );

  // 历史要在追加本轮提问**之前**截取，否则问题会重复出现
  const history = trimHistory(
    (thread.messages ?? []).map((m) => ({ role: m.role, content: m.content })),
    cfg.qaHistoryBudgetTokens,
  );

  const userMessage = { id: uid('ms'), role: 'user', content: question, at: nowIso() };
  thread.messages = Array.isArray(thread.messages) ? thread.messages : [];
  thread.messages.push(userMessage);
  if (!thread.title) thread.title = question.slice(0, 60);
  await store.saveThread(params.deckId, thread);

  const sse = openSse(res);
  sse.send('user', userMessage);
  sse.comment(`scope=${thread.scope?.type} pages=${pages.length}`);

  // 心跳：长回答期间防止代理/浏览器因空闲断流
  const heartbeat = setInterval(() => sse.comment('ping'), 15000);

  try {
    const messages = qaMessages({
      course,
      deck,
      pages,
      history,
      question,
      targetLanguage: cfg.targetLanguage,
      sourceLanguage: cfg.sourceLanguage,
      scopeLabel: label,
    });

    const result = await chatStream(
      messages,
      {
        model: cfg.model,
        thinking: cfg.thinkingForQA,
        reasoningEffort: cfg.reasoningEffort,
        maxTokens: cfg.maxTokens,
      },
      {
        onDelta: (text) => sse.send('delta', { text }),
        onReasoning: (text) => sse.send('reason', { text }),
      },
    );

    const assistantMessage = {
      id: uid('ms'),
      role: 'assistant',
      content: result.content,
      at: nowIso(),
      model: result.model,
      usage: result.usage,
    };
    thread.messages.push(assistantMessage);
    await store.saveThread(params.deckId, thread);

    sse.send('done', { message: assistantMessage, usage: result.usage });
    log(`问答完成 deck=${params.deckId} pages=${pages.length} 输出 ${result.content.length} 字`);
  } catch (err) {
    logError('问答失败:', err?.stack ?? err);
    sse.send('error', {
      message: err?.message ?? String(err),
      code: err?.code ?? 'error',
      retryable: err?.retryable ?? false,
    });
  } finally {
    clearInterval(heartbeat);
    sse.end();
  }
});
