/**
 * src/store.js — 数据访问层。纯文件存储，不需要数据库。
 *
 * 磁盘布局：
 *   data/config.json
 *   data/courses/<courseId>.json              课程 + 课件摘要（列表只读这个文件）
 *   data/decks/<deckId>/deck.json             课件元信息 + sections
 *   data/decks/<deckId>/pages.json            逐页数据（含分析结果）
 *   data/decks/<deckId>/images/p0001.png      逐页渲染图
 *   data/decks/<deckId>/original.<ext>        用户上传的原始文件（保留，供重新转换）
 *   data/decks/<deckId>/source.pdf            统一后的源文件（PPTX 会被转成 PDF）
 *   data/decks/<deckId>/work/                 渲染临时目录
 *   data/decks/<deckId>/threads/<tid>.json    对话线程
 *
 * 进程内缓存：这是单进程应用，所有读写都经过本模块，不存在"外部改了文件我不知道"
 * 的问题，所以可以安全地把 JSON 缓存在内存里，避免每次请求都重读几 MB 的 pages.json。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { COURSES_DIR, DECKS_DIR } from './config.js';
import {
  uid,
  nowIso,
  readJson,
  writeJsonAtomic,
  ensureDir,
  safeJoin,
  HttpError,
  logError,
} from './util.js';

/** @type {Map<string, any>} 文件路径 → 已解析的数据 */
const cache = new Map();

async function load(file, fallback) {
  if (cache.has(file)) return cache.get(file);
  const data = await readJson(file, fallback);
  cache.set(file, data);
  return data;
}

async function save(file, data) {
  cache.set(file, data);
  await writeJsonAtomic(file, data);
}

/** 删除文件并让缓存失效。 */
async function drop(file) {
  cache.delete(file);
  await fs.rm(file, { force: true }).catch(() => {});
}

function invalidate(prefix) {
  for (const key of [...cache.keys()]) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

// ════════════════════════════════════════════════════════════ 课程

export function courseFile(courseId) {
  return safeJoin(COURSES_DIR, `${courseId}.json`);
}

export async function listCourses() {
  await ensureDir(COURSES_DIR);
  const names = await fs.readdir(COURSES_DIR).catch(() => []);
  const courses = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const course = await load(path.join(COURSES_DIR, name), null);
    if (course) courses.push(course);
  }
  courses.sort(
    (a, b) =>
      (a.order ?? 0) - (b.order ?? 0) ||
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
  );
  return courses;
}

export async function getCourse(courseId) {
  const course = await load(courseFile(courseId), null);
  if (!course) throw new HttpError(404, '课程不存在');
  return course;
}

export async function createCourse({ name, color } = {}) {
  const courses = await listCourses();
  const course = {
    id: uid('cs'),
    name: String(name || '未命名课程').slice(0, 120),
    color: color || '#4f8cff',
    order: courses.length,
    decks: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  await save(courseFile(course.id), course);
  return course;
}

export async function updateCourse(courseId, patch = {}) {
  const course = await getCourse(courseId);
  if (patch.name !== undefined) course.name = String(patch.name).slice(0, 120);
  if (patch.color !== undefined) course.color = String(patch.color);
  if (patch.order !== undefined) course.order = Number(patch.order) || 0;
  course.updatedAt = nowIso();
  await save(courseFile(courseId), course);
  return course;
}

/**
 * 删除课程。默认连带删除其下所有课件（因为课件离开课程就没有归属了）。
 */
export async function deleteCourse(courseId, { withDecks = true } = {}) {
  const course = await getCourse(courseId);
  if (withDecks) {
    for (const summary of course.decks ?? []) {
      await deleteDeck(summary.id, { courseId });
    }
  }
  await drop(courseFile(courseId));
  return { ok: true };
}

export async function reorderCourses(ids = []) {
  const courses = await listCourses();
  const byId = new Map(courses.map((c) => [c.id, c]));
  let order = 0;
  for (const id of ids) {
    const course = byId.get(id);
    if (!course) continue;
    course.order = order++;
    course.updatedAt = nowIso();
    await save(courseFile(course.id), course);
  }
  return listCourses();
}

/**
 * 合并“课件重排请求”与当前顺序，返回完整且不丢项的 id 顺序。
 *
 * 约定：
 *   - 只接受属于当前课程的 id；外来 id 忽略；
 *   - 重复 id 只认第一次；
 *   - 请求里没出现的现有课件按原顺序追加到末尾 —— 防止拖动期间另一处刚好新建了课件时，
 *     它从列表里“消失”（数据还在但看不到）。
 */
export function mergeDeckOrder(currentIds = [], requestedIds = []) {
  const existing = currentIds.map(String);
  const valid = new Set(existing);
  const seen = new Set();
  const ordered = [];
  for (const raw of Array.isArray(requestedIds) ? requestedIds : []) {
    const id = typeof raw === 'string' ? raw : String(raw ?? '');
    if (!valid.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of existing) {
    if (!seen.has(id)) ordered.push(id);
  }
  return ordered;
}

/** 只调整 course.decks 数组顺序，不触碰课件内容、归属、分析结果或对话。 */
export async function reorderDecks(courseId, ids = []) {
  if (!Array.isArray(ids)) throw new HttpError(400, 'ids 必须是课件 id 数组');
  const course = await getCourse(courseId);
  const decks = Array.isArray(course.decks) ? course.decks : [];
  const currentIds = decks.map((d) => d.id);
  const nextIds = mergeDeckOrder(currentIds, ids);
  if (nextIds.every((id, i) => id === currentIds[i])) return course;
  const byId = new Map(decks.map((d) => [d.id, d]));
  course.decks = nextIds.map((id) => byId.get(id)).filter(Boolean);
  course.updatedAt = nowIso();
  await save(courseFile(courseId), course);
  return course;
}

// ════════════════════════════════════════════════════════════ 课件

export function deckPaths(deckId) {
  const dir = safeJoin(DECKS_DIR, deckId);
  return {
    dir,
    deck: path.join(dir, 'deck.json'),
    pages: path.join(dir, 'pages.json'),
    threadsDir: path.join(dir, 'threads'),
    imagesDir: path.join(dir, 'images'),
    workDir: path.join(dir, 'work'),
    source: (ext) => path.join(dir, `source.${ext}`),
    original: (ext) => path.join(dir, `original.${ext}`),
  };
}

/** 课件在课程列表里的摘要形态 —— 列表页只读它，不必打开每个课件的 pages.json。 */
export function deckSummary(deck) {
  return {
    id: deck.id,
    title: deck.title,
    sourceType: deck.sourceType,
    pageCount: deck.pageCount ?? 0,
    ingestStage: deck.ingest?.stage ?? 'unknown',
    stats: deck.stats ?? { analysisDone: 0, analysisFailed: 0 },
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
  };
}

/** 把课件的最新状态同步回课程文件的摘要里。 */
async function syncDeckSummary(deck) {
  if (!deck?.courseId) return;
  const course = await load(courseFile(deck.courseId), null);
  if (!course) return;
  course.decks = Array.isArray(course.decks) ? course.decks : [];
  const idx = course.decks.findIndex((d) => d.id === deck.id);
  const summary = deckSummary(deck);
  if (idx >= 0) course.decks[idx] = summary;
  else course.decks.push(summary);
  course.updatedAt = nowIso();
  await save(courseFile(course.id), course);
}

export async function getDeck(deckId) {
  const deck = await load(deckPaths(deckId).deck, null);
  if (!deck) throw new HttpError(404, '课件不存在');
  return deck;
}

export async function createDeck({ courseId, title, originalName, sourceType, ext } = {}) {
  const course = await getCourse(courseId); // 顺带校验课程存在
  const deckId = uid('dk');
  const paths = deckPaths(deckId);
  const deck = {
    id: deckId,
    courseId: course.id,
    title: String(title || originalName || '未命名课件').slice(0, 200),
    sourceType: sourceType === 'pptx' ? 'pptx' : 'pdf',
    originalName: String(originalName || ''),
    originalExt: String(ext || sourceType || 'pdf').toLowerCase(),
    sourceFile: null,
    pageCount: 0,
    meta: {},
    sections: [],
    /** 摄取流水线状态：uploaded → converting → rendering → ready | failed */
    ingest: { stage: 'uploaded', error: null, updatedAt: nowIso() },
    stats: { analysisDone: 0, analysisFailed: 0 },
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  await ensureDir(paths.dir);
  await ensureDir(paths.threadsDir);
  await ensureDir(paths.imagesDir);
  await save(paths.deck, deck);
  await save(paths.pages, []);
  await syncDeckSummary(deck);
  return deck;
}

export async function updateDeck(deckId, patch = {}) {
  const deck = await getDeck(deckId);
  if (patch.title !== undefined) deck.title = String(patch.title).slice(0, 200);
  // 注意：originalExt / sourceType / originalName 必须在这个白名单里。漏掉的后果是
  // 上传 PPTX 时扩展名被静默丢弃，摄取阶段转而去读 original.pdf 然后失败 —— 这类
  // 静默失败最难排查，因为没有任何报错指向白名单。
  for (const key of [
    'originalExt',
    'sourceType',
    'originalName',
    'sourceFile',
    'pageCount',
    'meta',
    'ingest',
    'stats',
    'sections',
  ]) {
    if (patch[key] !== undefined) deck[key] = patch[key];
  }
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  await syncDeckSummary(deck);
  return deck;
}

/** 设置摄取阶段，便于前端显示进度。 */
export async function setIngestStage(deckId, stage, error = null) {
  const deck = await getDeck(deckId);
  deck.ingest = { stage, error, updatedAt: nowIso() };
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  await syncDeckSummary(deck);
  return deck;
}

export async function deleteDeck(deckId, { courseId = null } = {}) {
  const paths = deckPaths(deckId);
  let ownerId = courseId;
  if (!ownerId) {
    const deck = await load(paths.deck, null);
    ownerId = deck?.courseId ?? null;
  }
  await fs.rm(paths.dir, { recursive: true, force: true }).catch((err) => {
    logError(`删除课件目录失败 ${paths.dir}: ${err.message}`);
  });
  invalidate(paths.dir);
  if (ownerId) {
    const course = await load(courseFile(ownerId), null);
    if (course) {
      course.decks = (course.decks ?? []).filter((d) => d.id !== deckId);
      course.updatedAt = nowIso();
      await save(courseFile(ownerId), course);
    }
  }
  return { ok: true };
}

// ════════════════════════════════════════════════════════════ 页面

export async function getPages(deckId) {
  const pages = await load(deckPaths(deckId).pages, []);
  return Array.isArray(pages) ? pages : [];
}

export async function savePages(deckId, pages) {
  await save(deckPaths(deckId).pages, pages);
  return pages;
}

export async function getPage(deckId, pageId) {
  const pages = await getPages(deckId);
  const page = pages.find((p) => p.id === pageId);
  if (!page) throw new HttpError(404, '页面不存在');
  return page;
}

/**
 * 依据渲染结果建立初始页面记录（一页一条，index 从 0 开始）。
 * @param {string} deckId
 * @param {Array<{page:number, file:string, bytes:number, contentType:string}>} images
 */
export async function createPageRecords(deckId, images) {
  const pages = images
    .slice()
    .sort((a, b) => a.page - b.page)
    .map((img, i) => ({
      id: uid('pg'),
      deckId,
      index: i,
      label: `P${img.page}`,
      /** 引擎给的物理页号（1-based），用于和原始文档对齐 */
      sourcePage: img.page,
      text: '',
      textSource: null,
      notes: '',
      image: {
        file: `images/${img.file}`,
        bytes: img.bytes,
        contentType: img.contentType || 'image/png',
        width: null,
        height: null,
      },
      vision: { providerFileId: null, status: 'none', uploadedAt: null },
      quality: { charCount: 0, lowText: false, needsReview: false },
      analysis: {
        status: 'pending',
        attempts: 0,
        error: null,
        model: null,
        thinking: null,
        visionUsed: false,
        promptVersion: null,
        at: null,
        usage: null,
        result: null,
      },
    }));
  await savePages(deckId, pages);
  await updateDeck(deckId, { pageCount: pages.length });
  return pages;
}

/**
 * 用浏览器抽好的文本批量回填。按 index 匹配；只覆盖文本字段，不碰分析结果。
 * @param {string} deckId
 * @param {Array<{index:number, text?:string, width?:number, height?:number}>} items
 */
export async function applyPageTexts(deckId, items = []) {
  const pages = await getPages(deckId);
  const byIndex = new Map(pages.map((p) => [p.index, p]));
  let touched = 0;
  for (const item of items) {
    const page = byIndex.get(Number(item.index));
    if (!page) continue;
    if (typeof item.text === 'string') {
      page.text = item.text;
      page.textSource = item.textSource || 'pdfjs';
      page.quality = page.quality ?? {};
      page.quality.charCount = item.text.length;
      // 文字极少通常意味着这是扫描件或纯图片页 —— 标记出来，分析时以图为准
      page.quality.lowText = item.text.trim().length < 12;
    }
    if (Number.isFinite(item.width) && page.image) page.image.width = item.width;
    if (Number.isFinite(item.height) && page.image) page.image.height = item.height;
    touched += 1;
  }
  await savePages(deckId, pages);
  return { touched, total: pages.length };
}

export async function updatePage(deckId, pageId, patch = {}) {
  const pages = await getPages(deckId);
  const page = pages.find((p) => p.id === pageId);
  if (!page) throw new HttpError(404, '页面不存在');
  for (const key of ['text', 'notes', 'textSource', 'analysis', 'vision', 'quality', 'image']) {
    if (patch[key] !== undefined) page[key] = patch[key];
  }
  await savePages(deckId, pages);
  return page;
}

/** 重新统计已完成的页数，写回课件摘要，供列表页显示进度。 */
export async function refreshDeckStats(deckId) {
  const pages = await getPages(deckId);
  let done = 0;
  let failed = 0;
  let pending = 0;
  for (const p of pages) {
    const status = p.analysis?.status ?? 'pending';
    if (status === 'done') done += 1;
    else if (status === 'failed') failed += 1;
    else pending += 1;
  }
  const deck = await getDeck(deckId);
  deck.stats = { analysisDone: done, analysisFailed: failed, analysisPending: pending, total: pages.length };
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  await syncDeckSummary(deck);
  return deck.stats;
}

/**
 * 服务启动时恢复被上次进程中断的任务。
 *
 * 批量分析、自动分 part、整段总结与导入都只在内存里执行；进程退出后不会自动续跑，
 * 但磁盘上可能还留着 `running` 等中间状态，界面会一直转圈且禁用操作。
 * 启动时把这些残留状态统一改成失败（错误信息提示是服务重启导致），用户即可重试。
 *
 * @returns {Promise<{pagesFixed:number, tasksFixed:number}>}
 */
export async function recoverInterrupted() {
  let pagesFixed = 0;
  let tasksFixed = 0;
  let entries = [];
  try {
    entries = await fs.readdir(DECKS_DIR, { withFileTypes: true });
  } catch {
    return { pagesFixed, tasksFixed };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const deckId = entry.name;
    const paths = deckPaths(deckId);
    const deck = await load(paths.deck, null).catch(() => null);
    if (!deck) continue;

    let deckChanged = false;
    if (deck.partsMeta?.status === 'running') {
      deck.partsMeta = {
        ...deck.partsMeta,
        status: 'failed',
        error: '自动分 part 被中断（服务重启），请重试。',
        at: nowIso(),
      };
      deckChanged = true;
      tasksFixed += 1;
    }
    for (const section of deck.sections ?? []) {
      if (section.summary?.status !== 'running') continue;
      section.summary = {
        ...section.summary,
        status: 'failed',
        error: '整段总结被中断（服务重启），请重试。',
        at: nowIso(),
      };
      deckChanged = true;
      tasksFixed += 1;
    }
    const ingestStage = deck.ingest?.stage;
    if (ingestStage && ingestStage !== 'ready' && ingestStage !== 'failed') {
      deck.ingest = {
        ...deck.ingest,
        stage: 'failed',
        error: '导入被中断（服务重启），请重新导入。',
        updatedAt: nowIso(),
      };
      deckChanged = true;
      tasksFixed += 1;
    }
    if (deckChanged) {
      deck.updatedAt = nowIso();
      await save(paths.deck, deck);
    }

    const pages = await getPages(deckId).catch(() => []);
    let fixedHere = 0;
    for (const page of pages) {
      if (page.analysis?.status !== 'running') continue;
      page.analysis = {
        ...page.analysis,
        status: 'failed',
        error: '分析被中断（服务重启），请重试。',
        at: nowIso(),
      };
      fixedHere += 1;
    }
    if (fixedHere) {
      await savePages(deckId, pages);
      pagesFixed += fixedHere;
    }
    if (fixedHere || deckChanged) {
      await refreshDeckStats(deckId).catch((err) => logError(`恢复中断任务后刷新统计失败 ${deckId}: ${err?.message ?? err}`));
    }
  }
  return { pagesFixed, tasksFixed };
}

// ════════════════════════════════════════════════════════════ Section（联动组）

export async function createSection(deckId, { title, pageIds } = {}) {
  const deck = await getDeck(deckId);
  const pages = await getPages(deckId);
  const valid = new Set(pages.map((p) => p.id));
  const ids = (Array.isArray(pageIds) ? pageIds : []).filter((id) => valid.has(id));
  if (ids.length < 2) throw new HttpError(400, '联动组至少需要 2 页');
  // 按页面在课件中的实际顺序排列，避免用户点选顺序造成的错乱
  const order = new Map(pages.map((p) => [p.id, p.index]));
  ids.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  const section = {
    id: uid('sc'),
    title: String(title || `联动组 ${(deck.sections?.length ?? 0) + 1}`).slice(0, 120),
    pageIds: ids,
    summary: { status: 'pending', at: null, model: null, result: null },
    createdAt: nowIso(),
  };
  deck.sections = Array.isArray(deck.sections) ? deck.sections : [];
  deck.sections.push(section);
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  await syncDeckSummary(deck);
  return section;
}

export async function updateSection(deckId, sectionId, patch = {}) {
  const deck = await getDeck(deckId);
  const section = (deck.sections ?? []).find((s) => s.id === sectionId);
  if (!section) throw new HttpError(404, '联动组不存在');
  if (patch.title !== undefined) section.title = String(patch.title).slice(0, 120);
  if (patch.pageIds !== undefined) {
    const pages = await getPages(deckId);
    const order = new Map(pages.map((p) => [p.id, p.index]));
    const valid = new Set(pages.map((p) => p.id));
    const ids = patch.pageIds.filter((id) => valid.has(id));
    ids.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const minPages = section.source === 'auto' ? 1 : 2;
    if (ids.length < minPages) throw new HttpError(400, `联动组至少需要 ${minPages} 页`);
    section.pageIds = ids;
  }
  if (patch.summary !== undefined) section.summary = patch.summary;
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  return section;
}

export async function deleteSection(deckId, sectionId) {
  const deck = await getDeck(deckId);
  deck.sections = (deck.sections ?? []).filter((s) => s.id !== sectionId);
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  await syncDeckSummary(deck);
  return { ok: true };
}

// ════════════════════════════════════════════════════════════ 对话线程

// ════════════════════════════════════════════════════════════ 自动分 part
//
// part 就是 source: 'auto' 的联动组。和手动联动组共用 deck.sections 与同一套提问 / 总结逻辑，
// 区别只有两点：允许只有 1 页（例如单独的"导言"封面）；重新自动分时只替换 auto 组，手动组不动。

/** 按课件页序排好的 auto 组（part）。 */
export async function getParts(deckId) {
  const deck = await getDeck(deckId);
  const pages = await getPages(deckId);
  const order = new Map(pages.map((p) => [p.id, p.index]));
  return (deck.sections ?? [])
    .filter((s) => s.source === 'auto' && (s.pageIds ?? []).length)
    .sort((a, b) => (order.get(a.pageIds[0]) ?? 0) - (order.get(b.pageIds[0]) ?? 0));
}

/**
 * 用新的切分结果替换全部 auto 组。
 * @param {Array<{title:string, summaryLine:string, pageIds:string[]}>} parts
 * @param {object} meta 记录在 deck.partsMeta 上（状态、模型、时间、提示词版本）
 */
export async function replaceAutoSections(deckId, parts, meta = {}) {
  const deck = await getDeck(deckId);
  const manual = (deck.sections ?? []).filter((s) => s.source !== 'auto');
  const created = parts.map((p) => ({
    id: uid('pt'),
    source: 'auto',
    title: String(p.title || '未命名部分').slice(0, 120),
    summaryLine: String(p.summaryLine ?? '').slice(0, 400),
    pageIds: [...p.pageIds],
    concepts: Array.isArray(p.concepts) ? p.concepts : [],
    summary: { status: 'pending', at: null, model: null, result: null },
    createdAt: nowIso(),
  }));
  deck.sections = [...manual, ...created];
  deck.partsMeta = { ...(deck.partsMeta ?? {}), ...meta };
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  return created;
}

/** 只更新 deck.partsMeta（运行中 / 失败等状态），不动 sections。 */
export async function setPartsMeta(deckId, meta = {}) {
  const deck = await getDeck(deckId);
  deck.partsMeta = { ...(deck.partsMeta ?? {}), ...meta };
  await save(deckPaths(deckId).deck, deck);
  return deck.partsMeta;
}

/** 把一个 part 和紧随其后的 part 合并成一个。 */
export async function mergePartWithNext(deckId, sectionId) {
  const parts = await getParts(deckId);
  const i = parts.findIndex((p) => p.id === sectionId);
  if (i < 0) throw new HttpError(404, '这个部分不存在');
  if (i === parts.length - 1) throw new HttpError(400, '这已经是最后一个部分，后面没有可合并的');
  const deck = await getDeck(deckId);
  const cur = deck.sections.find((s) => s.id === parts[i].id);
  const next = parts[i + 1];
  cur.pageIds = [...cur.pageIds, ...next.pageIds];
  cur.concepts = [...(cur.concepts ?? []), ...(next.concepts ?? [])];
  cur.summary = { status: 'pending', at: null, model: null, result: null }; // 范围变了，旧总结作废
  cur.edited = true;
  deck.sections = deck.sections.filter((s) => s.id !== next.id);
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  return cur;
}

/** 从某一页开始，把一个 part 拆成前后两个。 */
export async function splitPartAt(deckId, sectionId, pageId) {
  const deck = await getDeck(deckId);
  const cur = (deck.sections ?? []).find((s) => s.id === sectionId && s.source === 'auto');
  if (!cur) throw new HttpError(404, '这个部分不存在');
  const at = cur.pageIds.indexOf(pageId);
  if (at <= 0) throw new HttpError(400, '请选这个部分里第二页及之后的某一页作为新部分的开头');
  const tail = cur.pageIds.slice(at);
  cur.pageIds = cur.pageIds.slice(0, at);
  const tailSet = new Set(tail);
  const movedConcepts = (cur.concepts ?? []).filter((c) => tailSet.has(c.pageId));
  cur.concepts = (cur.concepts ?? []).filter((c) => !tailSet.has(c.pageId));
  cur.summary = { status: 'pending', at: null, model: null, result: null };
  cur.edited = true;
  const created = {
    id: uid('pt'),
    source: 'auto',
    edited: true,
    title: `${cur.title}（续）`.slice(0, 120),
    summaryLine: '',
    pageIds: tail,
    concepts: movedConcepts,
    summary: { status: 'pending', at: null, model: null, result: null },
    createdAt: nowIso(),
  };
  const idx = deck.sections.indexOf(cur);
  deck.sections.splice(idx + 1, 0, created);
  deck.updatedAt = nowIso();
  await save(deckPaths(deckId).deck, deck);
  return created;
}

export function threadFile(deckId, threadId) {
  return safeJoin(deckPaths(deckId).threadsDir, `${threadId}.json`);
}

export async function listThreads(deckId) {
  const dir = deckPaths(deckId).threadsDir;
  await ensureDir(dir);
  const names = await fs.readdir(dir).catch(() => []);
  const threads = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const thread = await load(path.join(dir, name), null);
    if (thread) threads.push(thread);
  }
  threads.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  return threads;
}

export async function getThread(deckId, threadId) {
  const thread = await load(threadFile(deckId, threadId), null);
  if (!thread) throw new HttpError(404, '对话不存在');
  return thread;
}

/** 两个 scope 是否指向同一个讨论对象。 */
function sameScope(a = {}, b = {}) {
  if (a.type !== b.type) return false;
  if (b.type === 'page') return a.pageId === b.pageId;
  if (b.type === 'section') return a.sectionId === b.sectionId;
  return true;
}

/**
 * 按 scope 找已有线程。**找不到返回 null，不创建。**
 *
 * 浏览页面时走这个函数。创建必须延迟到用户真的提问 ——
 * 否则光翻页就会留下一堆空线程文件（实测：某本 30 页的课件留下了 28 个）。
 */
export async function findThread(deckId, scope = {}) {
  const threads = await listThreads(deckId);
  return threads.find((t) => sameScope(t.scope, scope)) ?? null;
}

/**
 * 按 scope 找到已有线程，没有就建一个。
 * scope 形态：{ type:'page', pageId } | { type:'section', sectionId } | { type:'deck' }
 *
 * 只在**确实要写入消息**时调用（见 api.js 的 create 开关）。
 */
export async function findOrCreateThread(deckId, scope = {}) {
  const match = await findThread(deckId, scope);
  if (match) return match;

  const thread = {
    id: uid('th'),
    deckId,
    scope: { ...scope },
    title: '',
    messages: [],
    digest: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  await save(threadFile(deckId, thread.id), thread);
  return thread;
}

export async function saveThread(deckId, thread) {
  thread.updatedAt = nowIso();
  await save(threadFile(deckId, thread.id), thread);
  return thread;
}

export async function deleteThread(deckId, threadId) {
  await drop(threadFile(deckId, threadId));
  return { ok: true };
}

export async function appendMessage(deckId, thread, message) {
  thread.messages = Array.isArray(thread.messages) ? thread.messages : [];
  thread.messages.push(message);
  return saveThread(deckId, thread);
}
