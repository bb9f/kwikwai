/**
 * src/ingest.js — 课件摄取流水线。
 *
 * 阶段：uploaded → converting → rendering → ready | failed
 *
 *   converting  把 PPTX 转成 PDF；PDF 直接复制过来。产物统一叫 source.pdf。
 *   rendering   用原生引擎把 PDF 逐页渲染成 PNG。
 *   ready       页面记录已建立，可以开始逐页分析。
 *
 * 为什么统一成 PDF：原本 PDF 与 PPTX 要走两条完全不同的路径，转换之后下游只需要认识
 * 一种格式。PPTX 的原生图表 / SmartArt 也因此获得像素级还原（这不是文本抽取能做到的）。
 *
 * 本模块只负责"把素材准备好"，不负责逐页分析 —— 那是 jobs.js（M3）的事。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfig } from './config.js';
import {
  getDeck,
  deckPaths,
  setIngestStage,
  createPageRecords,
  updateDeck,
} from './store.js';
import { convertToPdf, renderPageImages } from './render.js';
import { log, logError } from './util.js';

/** @type {Map<string, Promise<any>>} 正在跑的摄取任务，避免同一课件被重复触发。 */
const running = new Map();

export function isIngesting(deckId) {
  return running.has(deckId);
}

export function ingestingDeckIds() {
  return [...running.keys()];
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 触发摄取。同一课件的并发调用会复用同一个 Promise。
 * @param {string} deckId
 * @param {{ dpi?: number }} [options]
 */
export function runIngest(deckId, options = {}) {
  const existing = running.get(deckId);
  if (existing) return existing;
  const task = doIngest(deckId, options)
    .catch((err) => {
      logError(`摄取失败 ${deckId}:`, err?.stack ?? err);
      return { ok: false, code: 'unexpected', message: err?.message ?? String(err), hint: null };
    })
    .finally(() => {
      running.delete(deckId);
    });
  running.set(deckId, task);
  return task;
}

async function doIngest(deckId, { dpi } = {}) {
  const cfg = await getConfig();
  const paths = deckPaths(deckId);

  const deck = await getDeck(deckId);
  const originalExt = (deck.originalExt || deck.sourceType || 'pdf').toLowerCase();
  const originalPath = paths.original(originalExt);

  if (!(await fileExists(originalPath))) {
    const message = `原始文件不存在：${originalPath}`;
    await setIngestStage(deckId, 'failed', message);
    return { ok: false, code: 'missing-source', message, hint: '请重新上传该课件。' };
  }

  // ─────────────────────────────── 1) 统一成 PDF
  await setIngestStage(deckId, 'converting');
  const sourcePath = paths.source('pdf');

  if (deck.sourceType === 'pptx') {
    log(`摄取 ${deck.title}：正在把 PPTX 转换为 PDF…`);
    const conv = await convertToPdf({ inputPath: originalPath, outputPath: sourcePath });
    if (!conv.ok) {
      const message = `${conv.code}：${conv.message}`;
      await setIngestStage(deckId, 'failed', message);
      return { ok: false, ...conv };
    }
    if (conv.missingFonts?.length) {
      log(`转换时缺少字体（可能影响排版还原）：${conv.missingFonts.join('、')}`);
    }
  } else {
    await fs.copyFile(originalPath, sourcePath);
  }
  await updateDeck(deckId, { sourceFile: 'source.pdf' });

  // ─────────────────────────────── 2) 逐页渲染 PNG
  await setIngestStage(deckId, 'rendering');
  // 先清空旧图：重新渲染时页数可能变少，残留的旧图会张冠李戴
  await fs.rm(paths.imagesDir, { recursive: true, force: true });

  log(`摄取 ${deck.title}：正在渲染页面图…`);
  const result = await renderPageImages({
    inputPath: sourcePath,
    outDir: paths.imagesDir,
    workRoot: paths.workDir,
    dpi: dpi ?? cfg.dpi,
    onProgress: ({ done, total, phase }) => {
      if (phase === 'rendering') log(`  渲染进度 ${done}/${total}`);
    },
  });

  if (!result.ok) {
    const message = `${result.code}：${result.message}`;
    await setIngestStage(deckId, 'failed', message);
    return { ok: false, ...result };
  }

  // ─────────────────────────────── 3) 建立页面记录
  await createPageRecords(deckId, result.images);
  await setIngestStage(deckId, 'ready');
  log(`摄取完成 ${deck.title}：${result.images.length}/${result.pageCount} 页，backend=${result.backend}`);

  return {
    ok: true,
    pageCount: result.pageCount,
    rendered: result.images.length,
    backend: result.backend,
  };
}

/**
 * 读取当前摄取状态，供前端轮询。无需在内存里维护单独的状态。
 */
export async function ingestStatus(deckId) {
  const deck = await getDeck(deckId);
  const paths = deckPaths(deckId);
  let imageCount = 0;
  try {
    const files = await fs.readdir(paths.imagesDir);
    imageCount = files.filter((f) => f.toLowerCase().endsWith('.png')).length;
  } catch {
    /* 目录还不存在 */
  }
  return {
    deckId,
    stage: deck.ingest?.stage ?? 'unknown',
    error: deck.ingest?.error ?? null,
    updatedAt: deck.ingest?.updatedAt ?? null,
    pageCount: deck.pageCount ?? 0,
    imageCount,
    sourceReady: await fileExists(paths.source('pdf')),
    running: isIngesting(deckId),
    stats: deck.stats ?? null,
  };
}

/** 源 PDF 的绝对路径（供下载/预览路由使用）。 */
export function sourcePdfPath(deckId) {
  return deckPaths(deckId).source('pdf');
}

/** 原始上传文件的绝对路径。 */
export function originalFilePath(deck) {
  const ext = (deck.originalExt || deck.sourceType || 'pdf').toLowerCase();
  return path.join(deckPaths(deck.id).dir, `original.${ext}`);
}
